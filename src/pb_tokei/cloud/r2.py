"""Cloudflare R2 as the `cloud` Compute Backend's object store, over its S3 API (ADR 0019)."""

from __future__ import annotations

import os
import tempfile
from contextlib import suppress
from pathlib import Path
from typing import Annotated, Any, Literal

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError

from pb_tokei.state import state_dir

ENV_VARS = (
    "PB_TOKEI_R2_ACCOUNT_ID",
    "PB_TOKEI_R2_ACCESS_KEY_ID",
    "PB_TOKEI_R2_SECRET_ACCESS_KEY",
    "PB_TOKEI_R2_BUCKET",
)
_BUCKET_CHECK_CONFIG = Config(connect_timeout=3, read_timeout=5, retries={"total_max_attempts": 1})
R2ConfigSource = Literal["saved", "environment"]
R2Key = Annotated[
    str,
    StringConstraints(strip_whitespace=True, max_length=256, pattern=r"^[!-~]+$"),
    Field(repr=False, json_schema_extra={"writeOnly": True, "format": "password"}),
]


class R2Config(BaseModel):
    model_config = ConfigDict(hide_input_in_errors=True, extra="forbid", frozen=True)

    account_id: Annotated[
        str, StringConstraints(strip_whitespace=True, pattern=r"^[a-fA-F0-9]{32}$")
    ]
    access_key_id: R2Key
    secret_access_key: R2Key
    bucket: Annotated[
        str,
        StringConstraints(strip_whitespace=True, pattern=r"^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$"),
    ]

    @classmethod
    def from_env(cls) -> R2Config:
        values = [os.environ.get(name, "").strip() for name in ENV_VARS]
        missing = [name for name, value in zip(ENV_VARS, values, strict=True) if not value]
        if missing:
            raise R2ConfigError(f"Set these environment variables for R2: {', '.join(missing)}")
        account_id, access_key_id, secret_access_key, bucket = values
        try:
            return cls(
                account_id=account_id,
                access_key_id=access_key_id,
                secret_access_key=secret_access_key,
                bucket=bucket,
            )
        except ValidationError:
            raise R2InvalidEnvironmentError(
                "Check the values of the PB_TOKEI_R2_* variables."
            ) from None


class R2ConfigError(RuntimeError):
    """Missing or invalid environment credentials."""


class R2InvalidEnvironmentError(R2ConfigError):
    """All R2 environment variables are set, but their values are invalid."""


class R2SettingsError(RuntimeError):
    """The local R2 credentials file could not be read or changed."""


class R2ConnectionError(RuntimeError):
    """The bucket access check failed."""


def _settings_file() -> Path:
    return state_dir() / "r2.json"


def load_r2_config() -> tuple[R2ConfigSource, R2Config]:
    try:
        saved = _settings_file().read_bytes()
    except FileNotFoundError:
        return "environment", R2Config.from_env()
    except OSError:
        raise R2SettingsError("Could not read the saved R2 credentials.") from None
    try:
        return "saved", R2Config.model_validate_json(saved)
    except ValidationError:
        raise R2SettingsError("Saved R2 credentials are invalid. Enter them again.") from None


def save_r2_config(config: R2Config) -> None:
    target = _settings_file()
    tmp_path: Path | None = None
    try:
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=target.parent, prefix=".r2.", delete=False
        ) as tmp:
            tmp_path = Path(tmp.name)
            tmp.write(config.model_dump_json())
        os.replace(tmp_path, target)
    except OSError:
        raise R2SettingsError("Could not save the R2 credentials on this computer.") from None
    finally:
        if tmp_path is not None:
            with suppress(OSError):
                tmp_path.unlink(missing_ok=True)


def remove_r2_config() -> None:
    try:
        _settings_file().unlink(missing_ok=True)
    except OSError:
        raise R2SettingsError("Could not remove the saved R2 credentials.") from None


class R2ObjectStore:
    def __init__(self, client: Any, bucket: str) -> None:
        self._client = client
        self._bucket = bucket

    @classmethod
    def from_settings(cls) -> R2ObjectStore:
        _, config = load_r2_config()
        return cls.from_config(config)

    @classmethod
    def from_config(cls, config: R2Config, *, client_config: Config | None = None) -> R2ObjectStore:
        client = boto3.client(
            "s3",
            endpoint_url=f"https://{config.account_id}.r2.cloudflarestorage.com",
            aws_access_key_id=config.access_key_id,
            aws_secret_access_key=config.secret_access_key,
            region_name="auto",
            config=client_config,
        )
        return cls(client, config.bucket)

    @classmethod
    def check_bucket(cls, config: R2Config) -> None:
        try:
            store = cls.from_config(config, client_config=_BUCKET_CHECK_CONFIG)
            store._client.head_bucket(Bucket=store._bucket)
        except BotoCoreError, ClientError:
            raise R2ConnectionError(
                "Could not verify access to the R2 bucket. "
                "Check the account ID, bucket name, credentials, and connection."
            ) from None

    def put(self, key: str, data: bytes) -> None:
        self._client.put_object(Bucket=self._bucket, Key=key, Body=data)

    def get(self, key: str) -> bytes:
        try:
            response = self._client.get_object(Bucket=self._bucket, Key=key)
        except ClientError as exc:
            if _error_code(exc) in ("NoSuchKey", "404"):
                raise KeyError(key) from exc
            raise
        return response["Body"].read()

    def exists(self, key: str) -> bool:
        try:
            self._client.head_object(Bucket=self._bucket, Key=key)
        except ClientError as exc:
            if _error_code(exc) in ("NoSuchKey", "404"):
                return False
            raise
        return True

    def delete(self, key: str) -> None:
        self._client.delete_object(Bucket=self._bucket, Key=key)

    def start_multipart(self, key: str) -> str:
        response = self._client.create_multipart_upload(Bucket=self._bucket, Key=key)
        return response["UploadId"]

    def uploaded_parts(self, key: str, upload_id: str) -> dict[int, str]:
        pages = self._client.get_paginator("list_parts").paginate(
            Bucket=self._bucket, Key=key, UploadId=upload_id
        )
        try:
            return {
                part["PartNumber"]: part["ETag"] for page in pages for part in page.get("Parts", [])
            }
        except ClientError as exc:
            if _error_code(exc) in ("NoSuchUpload", "404"):
                raise KeyError(upload_id) from exc
            raise

    def put_part(self, key: str, upload_id: str, part_number: int, data: bytes) -> str:
        response = self._client.upload_part(
            Bucket=self._bucket, Key=key, UploadId=upload_id, PartNumber=part_number, Body=data
        )
        return response["ETag"]

    def complete_multipart(self, key: str, upload_id: str, parts: dict[int, str]) -> None:
        try:
            self._client.complete_multipart_upload(
                Bucket=self._bucket,
                Key=key,
                UploadId=upload_id,
                IfNoneMatch="*",
                MultipartUpload={
                    "Parts": [{"PartNumber": n, "ETag": parts[n]} for n in sorted(parts)]
                },
            )
        except ClientError as exc:
            if _error_code(exc) in ("PreconditionFailed", "412"):
                raise FileExistsError(key) from exc
            raise

    def abort_multipart(self, key: str, upload_id: str) -> None:
        self._client.abort_multipart_upload(Bucket=self._bucket, Key=key, UploadId=upload_id)


def _error_code(exc: ClientError) -> str:
    return str(exc.response.get("Error", {}).get("Code", ""))
