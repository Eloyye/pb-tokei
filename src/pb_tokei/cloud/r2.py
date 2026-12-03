"""Cloudflare R2 as the `cloud` Compute Backend's object store, over its S3 API (ADR 0019).

Credentials come only from `PB_TOKEI_R2_*` environment variables. Nothing here lists the bucket.
"""

from __future__ import annotations

import os
from typing import Any

import boto3
from botocore.exceptions import ClientError

ENV_VARS = (
    "PB_TOKEI_R2_ACCOUNT_ID",
    "PB_TOKEI_R2_ACCESS_KEY_ID",
    "PB_TOKEI_R2_SECRET_ACCESS_KEY",
    "PB_TOKEI_R2_BUCKET",
)


class R2ConfigError(RuntimeError):
    """Raised when R2 credentials are missing from the environment."""


class R2ObjectStore:
    def __init__(self, client: Any, bucket: str) -> None:
        self._client = client
        self._bucket = bucket

    @classmethod
    def from_env(cls) -> R2ObjectStore:
        missing = [name for name in ENV_VARS if not os.environ.get(name)]
        if missing:
            raise R2ConfigError(f"Set these environment variables for R2: {', '.join(missing)}")
        account_id, access_key_id, secret_access_key, bucket = (os.environ[n] for n in ENV_VARS)
        client = boto3.client(
            "s3",
            endpoint_url=f"https://{account_id}.r2.cloudflarestorage.com",
            aws_access_key_id=access_key_id,
            aws_secret_access_key=secret_access_key,
            region_name="auto",
        )
        return cls(client, bucket)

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
