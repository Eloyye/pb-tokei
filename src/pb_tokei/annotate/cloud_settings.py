"""The Settings dialog's write-only R2 credentials API."""

from collections.abc import Callable, Coroutine
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.routing import APIRoute
from pydantic import BaseModel

from pb_tokei.cloud.r2 import (
    R2Config,
    R2ConfigError,
    R2ConfigSource,
    R2ConnectionError,
    R2InvalidEnvironmentError,
    R2ObjectStore,
    R2SettingsError,
    load_r2_config,
    remove_r2_config,
    save_r2_config,
)


def secret_settings_route(invalid_input: str) -> type[APIRoute]:
    """A route class for write-only secrets: never cached, and a bad request body gets
    `invalid_input` as its message without echoing what was sent."""

    class SecretSettingsRoute(APIRoute):
        def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
            handle_request = super().get_route_handler()

            async def handle_secret_settings(request: Request) -> Response:
                try:
                    response = await handle_request(request)
                except RequestValidationError:
                    raise HTTPException(
                        status_code=422,
                        detail=invalid_input,
                        headers={"Cache-Control": "no-store"},
                    ) from None
                response.headers["Cache-Control"] = "no-store"
                return response

            return handle_secret_settings

    return SecretSettingsRoute


class CloudStorageOut(BaseModel):
    source: R2ConfigSource | Literal["unconfigured", "invalid_environment", "invalid_saved"]
    bucket: str | None


class CloudStorageErrorOut(BaseModel):
    detail: str


router = APIRouter(
    prefix="/api/cloud-storage",
    route_class=secret_settings_route(
        "Enter the 32-character account ID, bucket name, and both R2 keys."
    ),
    responses={500: {"model": CloudStorageErrorOut}},
)


@router.get("", operation_id="getCloudStorage")
def get_cloud_storage() -> CloudStorageOut:
    try:
        source, config = load_r2_config()
    except R2InvalidEnvironmentError:
        return CloudStorageOut(source="invalid_environment", bucket=None)
    except R2ConfigError:
        return CloudStorageOut(source="unconfigured", bucket=None)
    except R2SettingsError:
        return CloudStorageOut(source="invalid_saved", bucket=None)
    return CloudStorageOut(source=source, bucket=config.bucket)


@router.put(
    "",
    operation_id="saveCloudStorage",
    responses={422: {"model": CloudStorageErrorOut}, 502: {"model": CloudStorageErrorOut}},
)
def save_cloud_storage(config: R2Config) -> CloudStorageOut:
    try:
        R2ObjectStore.check_bucket(config)
        save_r2_config(config)
    except R2ConnectionError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from None
    except R2SettingsError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from None
    return CloudStorageOut(source="saved", bucket=config.bucket)


@router.delete("", operation_id="removeCloudStorage")
def remove_cloud_storage() -> CloudStorageOut:
    try:
        remove_r2_config()
    except R2SettingsError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from None
    return get_cloud_storage()
