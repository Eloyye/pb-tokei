"""The Settings dialog's Cloud GPU API: Modal token, the worker's R2 key, deploy and version check.

Secrets are write-only. The Modal token goes to Modal's own config file, and the worker's R2 key
goes straight into a Modal Secret, so neither is stored by pb-tokei (ADR 0019).
"""

from __future__ import annotations

import re
import sys
import threading
from collections import deque
from collections.abc import Callable, Coroutine
from enum import StrEnum
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, StringConstraints

from pb_tokei.annotate.cloud_settings import secret_settings_route
from pb_tokei.cloud import modal_client
from pb_tokei.cloud.cost import (
    DEFAULT_GPU,
    GPU_PRICE_PER_SECOND_USD,
    MAX_MAX_BATCH_COST_USD,
    MIN_MAX_BATCH_COST_USD,
    MIN_RUNS_FOR_MEDIAN,
    CloudGuardrails,
    CloudGuardrailsError,
    CloudRunLog,
    format_usd,
    load_cloud_guardrails,
    matching_runs,
    save_cloud_guardrails,
)
from pb_tokei.cloud.r2 import (
    R2Config,
    R2ConfigError,
    R2ConnectionError,
    R2Key,
    R2ObjectStore,
    R2SettingsError,
    load_r2_config,
)
from pb_tokei.process import CommandCancelledError, StreamRunner, stream_subprocess
from pb_tokei.vision_tasks.request import TaskKind
from pb_tokei.vision_tasks.stored import WorkerVersion, worker_version

_LOG_LINES = 12
_TERMINAL_CODES = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[78]")
"""Colour, cursor movement and hyperlink sequences Modal's progress output writes."""
DEPLOY_COMMAND = (
    sys.executable,
    "-u",
    "-c",
    "import os; os.environ['NO_COLOR'] = '1'; from pb_tokei import main; "
    "raise SystemExit(main(['cloud', 'deploy']))",
)


class DeployState(StrEnum):
    IDLE = "idle"
    RUNNING = "running"
    SUCCEEDED = "succeeded"
    FAILED = "failed"


class DeployOut(BaseModel):
    state: DeployState
    log: list[str]
    """The last lines `pb-tokei cloud deploy` printed."""


class Deployer:
    """Runs `pb-tokei cloud deploy` in a child process, one at a time, keeping its last lines."""

    def __init__(self, run: StreamRunner = stream_subprocess) -> None:
        self._run = run
        self._lock = threading.Lock()
        self._state = DeployState.IDLE
        self._log: deque[str] = deque(maxlen=_LOG_LINES)
        self._cancel = threading.Event()

    def status(self) -> DeployOut:
        with self._lock:
            return DeployOut(state=self._state, log=list(self._log))

    def start(self) -> bool:
        """Starts a deploy, or returns False if one is running."""
        with self._lock:
            if self._state is DeployState.RUNNING:
                return False
            self._state = DeployState.RUNNING
            self._log.clear()
        threading.Thread(target=self._deploy, name="cloud-deploy", daemon=True).start()
        return True

    def close(self) -> None:
        self._cancel.set()

    def _deploy(self) -> None:
        try:
            result = self._run(
                DEPLOY_COMMAND,
                on_stdout_line=self._add_line,
                on_stderr_line=self._add_line,
                cancel=self._cancel,
            )
            state = DeployState.SUCCEEDED if result.returncode == 0 else DeployState.FAILED
        except CommandCancelledError:
            state = DeployState.FAILED
        except Exception as exc:
            self._add_line(f"error: {exc}")
            state = DeployState.FAILED
        with self._lock:
            self._state = state

    def _add_line(self, line: str) -> None:
        if text := _TERMINAL_CODES.sub("", line).strip():
            with self._lock:
                self._log.append(text)


class CloudGpuOut(BaseModel):
    """What the app knows without a network call."""

    modal_profile: str | None
    storage_ready: bool
    """Whether Cloud storage is set up, which the worker key and smoke test build on."""
    deploy: DeployOut
    gpu: str
    price_per_second_usd: float
    max_batch_cost_usd: float
    recorded_runs: int
    min_runs_for_median: int


class WorkerDeployment(StrEnum):
    CURRENT = "current"
    OUTDATED = "outdated"
    MISSING = "missing"


class CloudWorkerOut(BaseModel):
    """What Modal reports. Takes a few seconds when no container is warm."""

    worker_storage_saved: bool
    deployment: WorkerDeployment
    deployed_tag: str | None
    expected_tag: str


_Token = Annotated[str, StringConstraints(strip_whitespace=True, pattern=r"^[A-Za-z0-9_-]{8,128}$")]


class ModalTokenIn(BaseModel):
    model_config = ConfigDict(hide_input_in_errors=True, extra="forbid")

    token_id: _Token
    token_secret: _Token


class WorkerStorageIn(BaseModel):
    model_config = ConfigDict(hide_input_in_errors=True, extra="forbid")

    access_key_id: R2Key
    secret_access_key: R2Key


class CloudGpuErrorOut(BaseModel):
    detail: str


class _NoStoreRoute(APIRoute):
    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        handle_request = super().get_route_handler()

        async def handle_no_store(request: Request) -> Response:
            response = await handle_request(request)
            response.headers["Cache-Control"] = "no-store"
            return response

        return handle_no_store


class _GuardrailsRoute(APIRoute):
    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        handle_request = super().get_route_handler()
        limit_message = (
            f"Enter a per-batch spending limit between {format_usd(MIN_MAX_BATCH_COST_USD)} "
            f"and {format_usd(MAX_MAX_BATCH_COST_USD)}."
        )

        async def handle_guardrails(request: Request) -> Response:
            try:
                response = await handle_request(request)
            except RequestValidationError:
                raise HTTPException(
                    status_code=422,
                    detail=limit_message,
                    headers={"Cache-Control": "no-store"},
                ) from None
            response.headers["Cache-Control"] = "no-store"
            return response

        return handle_guardrails


router = APIRouter(
    prefix="/api/cloud-gpu",
    route_class=_NoStoreRoute,
    responses={500: {"model": CloudGpuErrorOut}, 502: {"model": CloudGpuErrorOut}},
)

_secret_router = APIRouter(
    route_class=secret_settings_route("Paste the whole token ID and secret, or both R2 keys."),
    responses={
        422: {"model": CloudGpuErrorOut},
        500: {"model": CloudGpuErrorOut},
        502: {"model": CloudGpuErrorOut},
    },
)

_guardrails_router = APIRouter(
    route_class=_GuardrailsRoute,
    responses={422: {"model": CloudGpuErrorOut}, 500: {"model": CloudGpuErrorOut}},
)


def _deployer(request: Request) -> Deployer:
    return request.app.state.cloud_deployer


def _storage_config() -> R2Config | None:
    try:
        return load_r2_config()[1]
    except R2ConfigError, R2SettingsError:
        return None


@router.get("", operation_id="getCloudGpu")
def get_cloud_gpu(deployer: Annotated[Deployer, Depends(_deployer)]) -> CloudGpuOut:
    try:
        guardrails = load_cloud_guardrails()
    except CloudGuardrailsError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from None
    expected = worker_version().kinds[TaskKind.PLAYER_LAYER1]
    recorded = matching_runs(
        CloudRunLog().load(),
        task_kind=TaskKind.PLAYER_LAYER1,
        gpu=DEFAULT_GPU,
        models=expected.models,
        method_version=expected.method_version,
    )
    return CloudGpuOut(
        modal_profile=modal_client.modal_profile(),
        storage_ready=_storage_config() is not None,
        deploy=deployer.status(),
        gpu=DEFAULT_GPU,
        price_per_second_usd=GPU_PRICE_PER_SECOND_USD[DEFAULT_GPU],
        max_batch_cost_usd=guardrails.max_batch_cost_usd,
        recorded_runs=len(recorded),
        min_runs_for_median=MIN_RUNS_FOR_MEDIAN,
    )


@router.get("/worker", operation_id="getCloudWorker")
def get_cloud_worker() -> CloudWorkerOut:
    try:
        saved = modal_client.worker_storage_saved()
        deployed = modal_client.deployed_version()
    except modal_client.ModalError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from None
    expected = worker_version()
    return CloudWorkerOut(
        worker_storage_saved=saved,
        deployment=_deployment(deployed, expected),
        deployed_tag=None if deployed is None else modal_client.version_tag(deployed),
        expected_tag=modal_client.version_tag(expected),
    )


def _deployment(deployed: WorkerVersion | None, expected: WorkerVersion) -> WorkerDeployment:
    if deployed is None:
        return WorkerDeployment.MISSING
    return WorkerDeployment.CURRENT if deployed == expected else WorkerDeployment.OUTDATED


@_secret_router.put(
    "/modal-token",
    operation_id="saveModalToken",
)
def save_modal_token(
    token: ModalTokenIn, deployer: Annotated[Deployer, Depends(_deployer)]
) -> CloudGpuOut:
    try:
        modal_client.save_modal_token(token.token_id, token.token_secret)
    except modal_client.ModalError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from None
    return get_cloud_gpu(deployer)


@_secret_router.put(
    "/worker-storage",
    operation_id="saveWorkerStorage",
    responses={409: {"model": CloudGpuErrorOut}},
)
def save_worker_storage(keys: WorkerStorageIn) -> CloudWorkerOut:
    storage = _storage_config()
    if storage is None:
        raise HTTPException(status_code=409, detail="Set up Cloud storage first.")
    config = storage.model_copy(
        update={"access_key_id": keys.access_key_id, "secret_access_key": keys.secret_access_key}
    )
    try:
        R2ObjectStore.check_bucket(config)
        modal_client.save_worker_storage(config)
    except (R2ConnectionError, modal_client.ModalError) as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from None
    return get_cloud_worker()


@_guardrails_router.put(
    "/guardrails",
    operation_id="saveCloudGuardrails",
)
def save_cloud_gpu_guardrails(
    body: CloudGuardrails, deployer: Annotated[Deployer, Depends(_deployer)]
) -> CloudGpuOut:
    try:
        save_cloud_guardrails(body)
    except CloudGuardrailsError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from None
    return get_cloud_gpu(deployer)


@router.post(
    "/deploy",
    operation_id="deployCloudWorker",
    responses={409: {"model": CloudGpuErrorOut}},
)
def deploy_cloud_worker(deployer: Annotated[Deployer, Depends(_deployer)]) -> DeployOut:
    if not deployer.start():
        raise HTTPException(status_code=409, detail="A deploy is already running.")
    return deployer.status()


router.include_router(_secret_router)
router.include_router(_guardrails_router)
