from __future__ import annotations

import os
import stat
from pathlib import Path

import boto3
import pytest
from botocore.exceptions import ClientError
from fastapi.testclient import TestClient

from pb_tokei.annotate.app import create_app
from pb_tokei.cloud.r2 import ENV_VARS, R2ObjectStore

ORIGIN = "http://127.0.0.1"
SETTINGS = "/api/cloud-storage"
SAVED_CREDENTIALS = {
    "account_id": "a" * 32,
    "access_key_id": "saved-access-key",
    "secret_access_key": "saved-secret-key",
    "bucket": "saved-footage",
}
ENV_CREDENTIALS = {
    "account_id": "b" * 32,
    "access_key_id": "env-access-key",
    "secret_access_key": "env-secret-key",
    "bucket": "env-footage",
}


class FakeS3:
    def __init__(self) -> None:
        self.head_requests: list[str] = []
        self.denied = False

    def head_bucket(self, *, Bucket: str) -> None:
        self.head_requests.append(Bucket)
        if self.denied:
            raise ClientError({"Error": {"Code": "403", "Message": "raw SDK detail"}}, "HeadBucket")

    def head_object(self, *, Bucket: str, Key: str) -> None:
        self.head_requests.append(f"{Bucket}/{Key}")


@pytest.fixture(autouse=True)
def clear_r2_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ENV_VARS:
        monkeypatch.delenv(name, raising=False)


@pytest.fixture
def s3(monkeypatch: pytest.MonkeyPatch) -> FakeS3:
    fake = FakeS3()
    monkeypatch.setattr(boto3, "client", lambda *_args, **_kwargs: fake)
    return fake


def test_saved_r2_credentials_survive_restart_and_take_precedence(
    isolate_state_dir: Path, monkeypatch: pytest.MonkeyPatch, s3: FakeS3
) -> None:
    for field, value in ENV_CREDENTIALS.items():
        monkeypatch.setenv(f"PB_TOKEI_R2_{field.upper()}", value)

    with TestClient(create_app(None), base_url=ORIGIN) as client:
        assert client.get(SETTINGS).json() == {"source": "environment", "bucket": "env-footage"}
        saved = client.put(SETTINGS, json=SAVED_CREDENTIALS, headers={"Origin": ORIGIN})
        assert saved.status_code == 200
        assert saved.headers["Cache-Control"] == "no-store"
        assert saved.json() == {"source": "saved", "bucket": "saved-footage"}
        assert s3.head_requests == ["saved-footage"]

    config_file = isolate_state_dir / "r2.json"
    if os.name == "posix":
        assert stat.S_IMODE(config_file.stat().st_mode) == 0o600
    assert not (isolate_state_dir / "state.json").exists()

    with TestClient(create_app(None), base_url=ORIGIN) as restarted:
        assert restarted.get(SETTINGS).json() == saved.json()
        assert R2ObjectStore.from_settings().exists("footage/example.mp4")
        assert s3.head_requests[-1] == "saved-footage/footage/example.mp4"
        removed = restarted.delete(SETTINGS, headers={"Origin": ORIGIN})
        assert removed.json() == {"source": "environment", "bucket": "env-footage"}
        assert R2ObjectStore.from_settings().exists("footage/example.mp4")
        assert s3.head_requests[-1] == "env-footage/footage/example.mp4"
    assert not config_file.exists()


def test_bad_r2_request_is_private_and_cannot_replace_credentials(
    isolate_state_dir: Path, s3: FakeS3
) -> None:
    headers = {"Origin": ORIGIN}
    with TestClient(create_app(None), base_url=ORIGIN) as client:
        assert client.get(SETTINGS).json() == {"source": "unconfigured", "bucket": None}
        assert client.put(SETTINGS, json=SAVED_CREDENTIALS, headers=headers).status_code == 200
        original = (isolate_state_dir / "r2.json").read_bytes()

        invalid = client.put(
            SETTINGS,
            json={
                **SAVED_CREDENTIALS,
                "secret_access_key": [SAVED_CREDENTIALS["secret_access_key"]],
            },
            headers=headers,
        )
        assert invalid.status_code == 422
        assert SAVED_CREDENTIALS["secret_access_key"] not in invalid.text
        assert SAVED_CREDENTIALS["access_key_id"] not in invalid.text

        malformed = client.put(
            SETTINGS,
            content=f'{{"secret_access_key":"{SAVED_CREDENTIALS["secret_access_key"]}"',
            headers={**headers, "Content-Type": "application/json"},
        )
        assert malformed.status_code == 422
        assert SAVED_CREDENTIALS["secret_access_key"] not in malformed.text

        invalid_account = client.put(
            SETTINGS,
            json={**SAVED_CREDENTIALS, "account_id": "elsewhere.invalid/@"},
            headers=headers,
        )
        assert invalid_account.status_code == 422
        assert s3.head_requests == ["saved-footage"]

        cross_site = client.put(
            SETTINGS, json=SAVED_CREDENTIALS, headers={"Origin": "https://elsewhere.invalid"}
        )
        assert cross_site.status_code == 403
        assert s3.head_requests == ["saved-footage"]

        s3.denied = True
        unavailable = client.put(
            SETTINGS,
            json={**SAVED_CREDENTIALS, "bucket": "unreachable-footage"},
            headers=headers,
        )
        assert unavailable.status_code == 502
        assert "raw SDK detail" not in unavailable.text
        assert s3.head_requests == ["saved-footage", "unreachable-footage"]
        assert (isolate_state_dir / "r2.json").read_bytes() == original
