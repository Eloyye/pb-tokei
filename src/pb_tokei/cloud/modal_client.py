"""The app's side of Modal: account, worker secret, deploy, version check and jobs (ADR 0019).

With `modal_worker.py`, the only code that knows the GPU platform is Modal. `modal` is imported
inside each function, so the CLI and the annotation server start without loading it.
"""

from __future__ import annotations

import asyncio
import hashlib
import re
from collections.abc import Callable, Mapping
from typing import Any

from pydantic import ValidationError

from pb_tokei.cloud.r2 import R2Config
from pb_tokei.vision_tasks.platform import (
    JobNotSucceededError,
    JobRefusedError,
    JobRunMetrics,
    JobState,
    JobStatus,
    ObjectStore,
)
from pb_tokei.vision_tasks.request import VisionTaskRequest
from pb_tokei.vision_tasks.stored import StoredTaskResult, WorkerVersion, worker_version

APP_NAME = "pb-tokei-vision"
WORKER_SECRET = "pb-tokei-worker-r2"
"""Kept equal to the names in `modal_worker.py`, which this module must not import (it builds
the worker image at import time)."""


class ModalError(RuntimeError):
    """A Modal call failed. The message is safe to show the operator."""


def modal_profile() -> str | None:
    """The Modal profile whose token this machine uses, or None if no token is set. Offline."""
    from modal import config

    return config._profile if config.config.get("token_id") else None


def save_modal_token(token_id: str, token_secret: str) -> str:
    """Checks the token with Modal and writes it to Modal's own config file (`~/.modal.toml`) as
    the active profile, named after the workspace. Returns the profile name."""
    from modal.exception import AuthError
    from modal.token_flow import _set_token

    try:
        asyncio.run(_set_token(token_id, token_secret, activate=True, verify=True))
    except AuthError:
        raise ModalError("Modal rejected the token. Check the token ID and secret.") from None
    except (OSError, ConnectionError, TimeoutError) as exc:
        raise ModalError(f"Could not reach Modal: {exc}") from None
    _reload_modal_config()
    profile = modal_profile()
    if profile is None:
        raise ModalError("The token was checked but not saved.")
    return profile


def _reload_modal_config() -> None:
    """Points this process at the profile `_set_token` just activated."""
    from modal import config

    config._user_config = config._read_user_config()
    config._profile = config._config_active_profile()


def worker_storage_saved() -> bool:
    """Whether the worker's R2 Secret exists in the Modal workspace."""
    import modal
    from modal.exception import NotFoundError

    try:
        modal.Secret.from_name(WORKER_SECRET).hydrate()
    except NotFoundError:
        return False
    except Exception as exc:
        raise ModalError(_describe(exc)) from None
    return True


def save_worker_storage(config: R2Config) -> None:
    """Replaces the worker's R2 Secret. The key is sent to Modal and not kept on this machine."""
    import modal

    values = {
        "PB_TOKEI_R2_ACCOUNT_ID": config.account_id,
        "PB_TOKEI_R2_ACCESS_KEY_ID": config.access_key_id,
        "PB_TOKEI_R2_SECRET_ACCESS_KEY": config.secret_access_key,
        "PB_TOKEI_R2_BUCKET": config.bucket,
    }
    try:
        modal.Secret.objects.delete(WORKER_SECRET, allow_missing=True)
        modal.Secret.objects.create(WORKER_SECRET, values)
    except Exception as exc:
        raise ModalError(_describe(exc)) from None


def deploy() -> WorkerVersion:
    """Builds the worker image and deploys the App, printing Modal's progress to stdout. Tags
    the deployment with the version it runs, which it returns."""
    import modal

    from pb_tokei.cloud.modal_worker import app

    version = worker_version()
    try:
        with modal.enable_output():
            app.deploy(name=APP_NAME, tag=version_tag(version))
    except Exception as exc:
        raise ModalError(_describe(exc)) from None
    return version


_TAG_LENGTH = 50
"""Modal's limit. Tags may hold only letters, digits, `-`, `.` and `_`."""


UNKNOWN_TAG = "unknown"
"""The tag of a deployed worker too old to say what it computes."""


def version_tag(version: WorkerVersion) -> str:
    """A Modal deployment tag naming each Task Kind's method and payload versions, such as
    `ball.1.1-player_layer1.2.1-` followed by a hash of every model ID."""
    if not version.kinds:
        return UNKNOWN_TAG
    kinds = sorted(version.kinds.items())
    names = "-".join(f"{kind.value}.{v.method_version}.{v.payload_version}" for kind, v in kinds)
    models = "\n".join(
        f"{kind.value}/{role}={model}"
        for kind, v in kinds
        for role, model in sorted(v.models.items())
    )
    digest = hashlib.sha256(f"{names}\n{models}".encode()).hexdigest()
    prefix = re.sub(r"[^A-Za-z0-9._-]", "_", names) + "-"
    if len(prefix) > _TAG_LENGTH - 7:
        return digest[:_TAG_LENGTH]
    return prefix + digest[: _TAG_LENGTH - len(prefix)]


def deployed_version() -> WorkerVersion | None:
    """The deployed worker's version, or None if the App is not deployed. Starts a CPU container
    when none is warm, which takes a few seconds."""
    import modal
    from modal.exception import NotFoundError

    try:
        raw = modal.Function.from_name(APP_NAME, "version").remote()
    except NotFoundError:
        return None
    except Exception as exc:
        raise ModalError(_describe(exc)) from None
    try:
        return WorkerVersion.model_validate(raw)
    except ValidationError:
        # Deployed before its version had this shape: out of date, never a crash.
        return WorkerVersion(kinds={})


class ModalComputePlatform:
    """`ComputePlatform` on the deployed Modal App. Payloads come back through `store`."""

    def __init__(self, store: ObjectStore) -> None:
        self._store = store

    def submit(self, request: VisionTaskRequest, video_key: str) -> str:
        import modal
        from modal import exception

        try:
            # Looking the function up first keeps being offline or not deployed, where nothing
            # started, apart from a lost reply to the call itself.
            function = modal.Function.from_name(APP_NAME, request.task_kind.value)
            function.hydrate()
        except Exception as exc:
            raise JobRefusedError(_describe(exc)) from exc
        try:
            return function.spawn(request.to_json(), video_key).object_id
        except (
            exception.AuthError,
            exception.InvalidError,
            exception.NotFoundError,
            exception.PermissionDeniedError,
            exception.RequestSizeError,
            exception.ResourceExhaustedError,
            exception.SerializationError,
        ) as exc:
            raise JobRefusedError(_describe(exc)) from exc

    def poll(self, job_id: str) -> JobStatus:
        return job_status(lambda: self._call(job_id).get(timeout=0))

    def fetch(self, job_id: str) -> bytes:
        status, key = _outcome(lambda: self._call(job_id).get(timeout=0))
        if status.state is not JobState.SUCCEEDED or key is None:
            raise JobNotSucceededError(f"{job_id} is {status.state.value}")
        return self._store.get(key)

    def cancel(self, job_id: str) -> None:
        self._call(job_id).cancel()

    @staticmethod
    def _call(job_id: str) -> Any:
        import modal

        return modal.FunctionCall.from_id(job_id)


def job_status(get_result: Callable[[], object]) -> JobStatus:
    """Maps a non-blocking `FunctionCall.get` to a `JobStatus`."""
    return _outcome(get_result)[0]


def _outcome(get_result: Callable[[], object]) -> tuple[JobStatus, str | None]:
    from modal.exception import FunctionTimeoutError, OutputExpiredError

    try:
        raw = get_result()
    except FunctionTimeoutError:
        return JobStatus(JobState.FAILED, "The job ran past its timeout."), None
    except OutputExpiredError:
        return JobStatus(JobState.FAILED, "Modal no longer has the job's result."), None
    except TimeoutError:
        return JobStatus(JobState.RUNNING), None
    except Exception as exc:
        if _is_cancellation(exc):
            return JobStatus(JobState.CANCELLED), None
        return JobStatus(JobState.FAILED, _describe(exc)), None
    if isinstance(raw, Mapping):
        try:
            result = StoredTaskResult.from_json(raw)
        except (KeyError, TypeError, ValueError) as exc:
            return JobStatus(JobState.FAILED, f"Invalid worker result: {exc}"), None
        metrics = (
            JobRunMetrics(gpu_seconds=result.gpu_seconds, device=result.device)
            if result.gpu_seconds is not None
            else None
        )
        return JobStatus(JobState.SUCCEEDED, metrics=metrics), result.result_key
    if isinstance(raw, str) and raw:
        return JobStatus(JobState.SUCCEEDED), raw
    return JobStatus(JobState.FAILED, f"Invalid worker result: {raw!r}"), None


def _is_cancellation(exc: Exception) -> bool:
    """Modal 1.7 reports a cancelled call as `RemoteError("Function call was cancelled by user or
    a failure.")`, checked against the real API."""
    from modal.exception import RemoteError

    return isinstance(exc, RemoteError) and "cancelled" in str(exc)


def _describe(exc: Exception) -> str:
    message = str(exc).strip().splitlines()
    return f"{type(exc).__name__}: {message[0]}" if message else type(exc).__name__
