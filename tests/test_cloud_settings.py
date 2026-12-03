from __future__ import annotations

import os
import stat
from pathlib import Path

import boto3
import pytest
from botocore.config import Config
from botocore.exceptions import ClientError, EndpointConnectionError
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
        self.head_error: ClientError | EndpointConnectionError | None = None

    def head_bucket(self, *, Bucket: str) -> None:
        self.head_requests.append(Bucket)
        if self.head_error is not None:
            raise self.head_error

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


@pytest.fixture
def r2_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    for field, value in ENV_CREDENTIALS.items():
        monkeypatch.setenv(f"PB_TOKEI_R2_{field.upper()}", value)


def test_saved_r2_credentials_survive_restart_and_take_precedence(
    isolate_state_dir: Path, r2_environment: None, s3: FakeS3
) -> None:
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

        s3.head_error = ClientError(
            {"Error": {"Code": "403", "Message": "raw SDK detail"}}, "HeadBucket"
        )
        unavailable = client.put(
            SETTINGS,
            json={**SAVED_CREDENTIALS, "bucket": "unreachable-footage"},
            headers=headers,
        )
        assert unavailable.status_code == 502
        assert "raw SDK detail" not in unavailable.text
        assert s3.head_requests == ["saved-footage", "unreachable-footage"]
        assert (isolate_state_dir / "r2.json").read_bytes() == original


def test_invalid_r2_environment_is_reported_without_values(
    monkeypatch: pytest.MonkeyPatch, r2_environment: None
) -> None:
    monkeypatch.setenv("PB_TOKEI_R2_ACCOUNT_ID", "invalid-account")
    with TestClient(create_app(None), base_url=ORIGIN) as client:
        response = client.get(SETTINGS)
        assert response.status_code == 200
        assert response.json() == {"source": "invalid_environment", "bucket": None}


def test_corrupt_saved_credentials_can_be_removed_to_restore_environment(
    isolate_state_dir: Path, r2_environment: None
) -> None:
    isolate_state_dir.mkdir()
    config_file = isolate_state_dir / "r2.json"
    config_file.write_text('{"secret_access_key":"saved-secret-key"', encoding="utf-8")
    with TestClient(create_app(None), base_url=ORIGIN) as client:
        response = client.get(SETTINGS)
        assert response.status_code == 200
        assert response.json() == {"source": "invalid_saved", "bucket": None}
        removed = client.delete(SETTINGS, headers={"Origin": ORIGIN})
        assert removed.status_code == 200
        assert removed.json() == {"source": "environment", "bucket": "env-footage"}
    assert not config_file.exists()


def test_unreadable_saved_credentials_report_removal_failure(isolate_state_dir: Path) -> None:
    config_file = isolate_state_dir / "r2.json"
    config_file.mkdir(parents=True)
    with TestClient(create_app(None), base_url=ORIGIN) as client:
        assert client.get(SETTINGS).json() == {"source": "invalid_saved", "bucket": None}
        removed = client.delete(SETTINGS, headers={"Origin": ORIGIN})
        assert removed.status_code == 500
        assert removed.json() == {"detail": "Could not remove the saved R2 credentials."}
    assert config_file.is_dir()


def test_failed_config_replacement_preserves_previous_credentials(
    isolate_state_dir: Path, monkeypatch: pytest.MonkeyPatch, s3: FakeS3
) -> None:
    def fail_replace(_source: Path, _destination: Path) -> None:
        raise PermissionError("raw filesystem detail")

    headers = {"Origin": ORIGIN}
    config_file = isolate_state_dir / "r2.json"
    with TestClient(create_app(None), base_url=ORIGIN) as client:
        assert client.put(SETTINGS, json=SAVED_CREDENTIALS, headers=headers).status_code == 200
        original = config_file.read_bytes()

        with monkeypatch.context() as patch:
            patch.setattr(os, "replace", fail_replace)
            unavailable = client.put(
                SETTINGS,
                json={**SAVED_CREDENTIALS, "bucket": "replacement-footage"},
                headers=headers,
            )

        assert unavailable.status_code == 500
        assert unavailable.json() == {
            "detail": "Could not save the R2 credentials on this computer."
        }
        assert s3.head_requests == ["saved-footage", "replacement-footage"]
    assert config_file.read_bytes() == original
    assert set(isolate_state_dir.iterdir()) == {config_file}


def test_bucket_check_bounds_network_wait_and_reports_connection_failure(
    isolate_state_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = FakeS3()
    endpoint = f"https://{SAVED_CREDENTIALS['account_id']}.r2.cloudflarestorage.com"
    fake.head_error = EndpointConnectionError(endpoint_url=endpoint)

    def client_for_check(
        service: str, *, endpoint_url: str, config: Config, **_kwargs: str
    ) -> FakeS3:
        assert service == "s3"
        assert endpoint_url == endpoint
        options = vars(config)
        assert options["connect_timeout"] == 3
        assert options["read_timeout"] == 5
        assert options["retries"] == {"total_max_attempts": 1}
        return fake

    monkeypatch.setattr(boto3, "client", client_for_check)
    with TestClient(create_app(None), base_url=ORIGIN) as client:
        response = client.put(SETTINGS, json=SAVED_CREDENTIALS, headers={"Origin": ORIGIN})
        assert response.status_code == 502
        assert endpoint not in response.text
        assert fake.head_requests == ["saved-footage"]
    assert not (isolate_state_dir / "r2.json").exists()
