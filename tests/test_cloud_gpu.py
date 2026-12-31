"""The cloud GPU worker's client side, Settings API, CLI and smoke check (ADR 0019). No test
reaches Modal: `modal_client`'s network calls are replaced, and jobs run on the fakes."""

from __future__ import annotations

import re
import subprocess
import threading
from collections.abc import Callable, Sequence
from pathlib import Path

import numpy as np
import pytest
from fake_cloud import FakeComputePlatform, FakeObjectStore
from fastapi.testclient import TestClient
from modal import Function as ModalFunction
from modal import exception
from modal.exception import (
    FunctionTimeoutError,
    NotFoundError,
    OutputExpiredError,
    RemoteError,
)

from pb_tokei.annotate.app import create_app
from pb_tokei.annotate.cloud_gpu_settings import Deployer
from pb_tokei.cli import main
from pb_tokei.cloud import modal_client, modal_worker
from pb_tokei.cloud.cost import (
    DEFAULT_GPU,
    DEFAULT_MAX_BATCH_COST_USD,
    GPU_PRICE_PER_SECOND_USD,
    GUARDRAILS_FILE,
    MIN_RUNS_FOR_MEDIAN,
    CloudGuardrailsError,
    CloudRunLog,
    CloudRunRecord,
)
from pb_tokei.cloud.r2 import ENV_VARS, R2Config, R2ConnectionError, R2ObjectStore
from pb_tokei.cloud.smoke import compare_detections, run_smoke
from pb_tokei.convert import convert_footage
from pb_tokei.player_vision import (
    DEFAULT_DETECTOR_MODEL_ID,
    DEFAULT_POSE_MODEL_ID,
    DeviceKind,
    RawDetection,
)
from pb_tokei.state import state_dir
from pb_tokei.vision_tasks.ball import (
    DEFAULT_BALL_MODEL_ID,
    ball_request,
)
from pb_tokei.vision_tasks.platform import JobRefusedError, JobRunMetrics, JobState
from pb_tokei.vision_tasks.player_layer1 import SegmentDetections, player_layer1_request
from pb_tokei.vision_tasks.request import TaskKind
from pb_tokei.vision_tasks.stored import WorkerVersion, worker_version
from pb_tokei.vision_tasks.worker import TASK_KINDS

ORIGIN = "http://127.0.0.1"
STORAGE = R2Config(
    account_id="a" * 32, access_key_id="app-key", secret_access_key="app-secret", bucket="footage"
)


@pytest.fixture(autouse=True)
def no_r2_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ENV_VARS:
        monkeypatch.delenv(name, raising=False)


class FakeModal:
    """Stands in for every `modal_client` call that reaches Modal."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.profile: str | None = "team"
        self.secret: R2Config | None = None
        self.deployed: WorkerVersion | None = None
        self.error: modal_client.ModalError | None = None
        self.tokens: list[tuple[str, str]] = []
        monkeypatch.setattr(modal_client, "modal_profile", lambda: self.profile)
        monkeypatch.setattr(modal_client, "save_modal_token", self._save_token)
        monkeypatch.setattr(modal_client, "worker_storage_saved", self._secret_saved)
        monkeypatch.setattr(modal_client, "save_worker_storage", self._save_secret)
        monkeypatch.setattr(modal_client, "deployed_version", self._deployed)

    def _raise(self) -> None:
        if self.error is not None:
            raise self.error

    def _save_token(self, token_id: str, token_secret: str) -> str:
        self._raise()
        self.tokens.append((token_id, token_secret))
        self.profile = "new-team"
        return self.profile

    def _secret_saved(self) -> bool:
        self._raise()
        return self.secret is not None

    def _save_secret(self, config: R2Config) -> None:
        self._raise()
        self.secret = config

    def _deployed(self) -> WorkerVersion | None:
        self._raise()
        return self.deployed


@pytest.fixture
def modal(monkeypatch: pytest.MonkeyPatch) -> FakeModal:
    return FakeModal(monkeypatch)


@pytest.fixture
def storage(monkeypatch: pytest.MonkeyPatch) -> list[R2Config]:
    """Saves the app's R2 config and records each bucket check."""
    checked: list[R2Config] = []
    monkeypatch.setattr(
        "pb_tokei.annotate.cloud_gpu_settings.load_r2_config", lambda: ("saved", STORAGE)
    )
    monkeypatch.setattr(
        R2ObjectStore, "check_bucket", classmethod(lambda _cls, c: checked.append(c))
    )
    return checked


def _client(deployer: Deployer | None = None) -> TestClient:
    app = create_app(None)
    if deployer is not None:
        app.state.cloud_deployer = deployer
    return TestClient(app, base_url=ORIGIN, headers={"Origin": ORIGIN})


class FakeDeployRun:
    """Runs `pb-tokei cloud deploy` as a child process would, once the test releases it."""

    def __init__(self, returncode: int = 0) -> None:
        self.returncode = returncode
        self.release = threading.Event()
        self.finished = threading.Event()
        self.args: Sequence[str] = ()

    def __call__(
        self,
        args: Sequence[str],
        *,
        on_stdout_line: Callable[[str], None] | None = None,
        on_stderr_line: Callable[[str], None] | None = None,
        cancel: threading.Event | None = None,
    ) -> subprocess.CompletedProcess[str]:
        self.args = args
        assert on_stdout_line is not None
        on_stdout_line("\x1b[?25h\x1b[1A\x1b[2KBuilding image")
        self.release.wait(5)
        on_stdout_line(
            "\x1b]8;id=1;https://modal.com\x1b\\\x1b[4mhttps://modal.com\x1b[0m\x1b]8;;\x1b\\"
        )
        on_stdout_line("Deployed pb-tokei-vision.\n")
        self.finished.set()
        return subprocess.CompletedProcess(args, self.returncode, "", "")


def test_settings_show_the_modal_profile_and_storage_without_calling_modal(
    modal: FakeModal,
) -> None:
    modal.profile = None
    response = _client().get("/api/cloud-gpu")

    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"
    assert response.json() == {
        "modal_profile": None,
        "storage_ready": False,
        "deploy": {"state": "idle", "log": []},
        "gpu": DEFAULT_GPU,
        "price_per_second_usd": GPU_PRICE_PER_SECOND_USD[DEFAULT_GPU],
        "max_batch_cost_usd": DEFAULT_MAX_BATCH_COST_USD,
        "recorded_runs": 0,
        "min_runs_for_median": MIN_RUNS_FOR_MEDIAN,
    }


def test_settings_count_only_matching_recorded_runs(modal: FakeModal) -> None:
    expected = worker_version().kinds[TaskKind.PLAYER_LAYER1]
    log = CloudRunLog()
    log.record(
        CloudRunRecord(
            task_kind=TaskKind.PLAYER_LAYER1,
            device=DEFAULT_GPU,
            frames=100,
            gpu_seconds=7.0,
            models=dict(expected.models),
            method_version=expected.method_version,
        )
    )
    log.record(
        CloudRunRecord(
            task_kind=TaskKind.PLAYER_LAYER1,
            device="A10G",
            frames=100,
            gpu_seconds=5.0,
            models=dict(expected.models),
            method_version=expected.method_version,
        )
    )
    log.record(
        CloudRunRecord(
            task_kind=TaskKind.PLAYER_LAYER1,
            device=DEFAULT_GPU,
            frames=100,
            gpu_seconds=7.0,
            models=dict(expected.models),
            method_version=expected.method_version + 1,
        )
    )

    body = _client().get("/api/cloud-gpu").json()
    assert body["recorded_runs"] == 1


def test_settings_save_and_validate_cloud_guardrails(
    modal: FakeModal, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _client()
    saved = client.put("/api/cloud-gpu/guardrails", json={"max_batch_cost_usd": 5.5})
    assert saved.status_code == 200
    assert saved.headers["Cache-Control"] == "no-store"
    assert saved.json()["max_batch_cost_usd"] == 5.5
    assert client.get("/api/cloud-gpu").json()["max_batch_cost_usd"] == 5.5

    for invalid in (
        {"max_batch_cost_usd": 0},
        {"max_batch_cost_usd": -1.5},
        {"max_batch_cost_usd": 1000.01},
        {"max_batch_cost_usd": True},
        {"max_batch_cost_usd": "NaN"},
        {"max_batch_cost_usd": "not-a-number"},
        {"max_batch_cost_usd": 5.0, "override": True},
    ):
        response = client.put("/api/cloud-gpu/guardrails", json=invalid)
        assert response.status_code == 422
        assert response.headers["Cache-Control"] == "no-store"
        detail = response.json()["detail"]
        assert isinstance(detail, str)
        assert "spending limit" in detail.lower()
        assert "token ID" not in detail

    (state_dir() / GUARDRAILS_FILE).write_text("{corrupt", encoding="utf-8")
    corrupt_get = client.get("/api/cloud-gpu")
    assert corrupt_get.status_code == 500
    assert "detail" in corrupt_get.json()

    recovered = client.put("/api/cloud-gpu/guardrails", json={"max_batch_cost_usd": 3.0})
    assert recovered.status_code == 200
    assert recovered.json()["max_batch_cost_usd"] == 3.0

    def fail_save(_guardrails: object) -> None:
        raise CloudGuardrailsError("Disk full")

    monkeypatch.setattr("pb_tokei.annotate.cloud_gpu_settings.save_cloud_guardrails", fail_save)
    save_err = client.put("/api/cloud-gpu/guardrails", json={"max_batch_cost_usd": 4.0})
    assert save_err.status_code == 500
    assert save_err.json() == {"detail": "Disk full"}


def test_settings_save_a_modal_token_and_report_its_workspace(modal: FakeModal) -> None:
    modal.profile = None
    response = _client().put(
        "/api/cloud-gpu/modal-token", json={"token_id": "ak-12345678", "token_secret": "as-1234567"}
    )

    assert response.status_code == 200
    assert response.json()["modal_profile"] == "new-team"
    assert response.headers["Cache-Control"] == "no-store"
    assert modal.tokens == [("ak-12345678", "as-1234567")]


def test_settings_reject_a_malformed_token_without_echoing_it(modal: FakeModal) -> None:
    response = _client().put(
        "/api/cloud-gpu/modal-token", json={"token_id": "ak 1", "token_secret": "leaked secret"}
    )

    assert response.status_code == 422
    assert "leaked" not in response.text
    assert modal.tokens == []


def test_settings_pass_on_modal_errors(modal: FakeModal) -> None:
    modal.error = modal_client.ModalError("Modal rejected the token.")
    response = _client().put(
        "/api/cloud-gpu/modal-token", json={"token_id": "ak-12345678", "token_secret": "as-1234567"}
    )

    assert response.status_code == 502
    assert response.json() == {"detail": "Modal rejected the token."}


def test_worker_status_compares_the_deployed_version_with_this_app(modal: FakeModal) -> None:
    client = _client()
    expected = worker_version()

    assert client.get("/api/cloud-gpu/worker").json() == {
        "worker_storage_saved": False,
        "deployment": "missing",
        "deployed_tag": None,
        "expected_tag": modal_client.version_tag(expected),
    }
    player = expected.kinds[TaskKind.PLAYER_LAYER1]
    older = player.model_copy(update={"method_version": player.method_version - 1})
    modal.deployed = WorkerVersion(kinds=expected.kinds | {TaskKind.PLAYER_LAYER1: older})
    assert client.get("/api/cloud-gpu/worker").json()["deployment"] == "outdated"
    modal.deployed = WorkerVersion(kinds={})
    assert client.get("/api/cloud-gpu/worker").json()["deployed_tag"] == "unknown"
    modal.deployed = expected
    assert client.get("/api/cloud-gpu/worker").json()["deployment"] == "current"


def test_worker_key_needs_cloud_storage_first(modal: FakeModal) -> None:
    response = _client().put(
        "/api/cloud-gpu/worker-storage",
        json={"access_key_id": "worker-key", "secret_access_key": "worker-secret"},
    )

    assert response.status_code == 409
    assert modal.secret is None


def test_worker_key_is_checked_against_the_app_bucket_then_sent_to_modal(
    modal: FakeModal, storage: list[R2Config]
) -> None:
    response = _client().put(
        "/api/cloud-gpu/worker-storage",
        json={"access_key_id": "worker-key", "secret_access_key": "worker-secret"},
    )

    assert response.status_code == 200
    assert response.json()["worker_storage_saved"] is True
    expected = STORAGE.model_copy(
        update={"access_key_id": "worker-key", "secret_access_key": "worker-secret"}
    )
    assert storage == [expected]
    assert modal.secret == expected
    assert "worker-secret" not in response.text


def test_worker_key_that_cannot_reach_the_bucket_is_not_sent_to_modal(
    modal: FakeModal, monkeypatch: pytest.MonkeyPatch, storage: list[R2Config]
) -> None:
    def unreachable(_cls: type, _config: R2Config) -> None:
        raise R2ConnectionError("Could not verify access to the R2 bucket.")

    monkeypatch.setattr(R2ObjectStore, "check_bucket", classmethod(unreachable))
    response = _client().put(
        "/api/cloud-gpu/worker-storage",
        json={"access_key_id": "worker-key", "secret_access_key": "worker-secret"},
    )

    assert response.status_code == 502
    assert modal.secret is None


def test_deploy_runs_one_at_a_time_and_keeps_its_output(modal: FakeModal) -> None:
    run = FakeDeployRun()
    client = _client(Deployer(run=run))

    assert client.post("/api/cloud-gpu/deploy").json()["state"] == "running"
    assert client.post("/api/cloud-gpu/deploy").status_code == 409
    run.release.set()
    assert run.finished.wait(5)
    for _ in range(100):
        deploy = client.get("/api/cloud-gpu").json()["deploy"]
        if deploy["state"] != "running":
            break
        threading.Event().wait(0.01)

    assert deploy == {
        "state": "succeeded",
        "log": ["Building image", "https://modal.com", "Deployed pb-tokei-vision."],
    }
    assert "main(['cloud', 'deploy'])" in run.args[-1]


def test_a_failed_deploy_can_be_retried() -> None:
    run = FakeDeployRun(returncode=1)
    run.release.set()
    deployer = Deployer(run=run)

    assert deployer.start()
    assert run.finished.wait(5)
    for _ in range(100):
        if deployer.status().state != "running":
            break
        threading.Event().wait(0.01)
    assert deployer.status().state == "failed"
    assert deployer.start()


@pytest.mark.parametrize(
    ("outcome", "state"),
    [
        (TimeoutError(), JobState.RUNNING),
        (FunctionTimeoutError("timed out"), JobState.FAILED),
        (OutputExpiredError(), JobState.FAILED),
        (RemoteError("Function call was cancelled by user or a failure."), JobState.CANCELLED),
        (RemoteError("Container crashed"), JobState.FAILED),
        (ValueError("Video ended early"), JobState.FAILED),
        ("results/player_layer1/abc", JobState.SUCCEEDED),
        (
            {"result_key": "results/player_layer1/abc", "gpu_seconds": 12.5, "device": "L4"},
            JobState.SUCCEEDED,
        ),
        ({"gpu_seconds": 12.5}, JobState.FAILED),
    ],
)
def test_modal_call_results_map_to_job_states(outcome: object, state: JobState) -> None:
    def get() -> object:
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    assert modal_client.job_status(get).state is state


def test_modal_outcome_parses_structured_metrics_and_legacy_string_results() -> None:
    status, key = modal_client._outcome(
        lambda: {"result_key": "results/player_layer1/abc", "gpu_seconds": 12.5, "device": "L4"}
    )
    assert status.state is JobState.SUCCEEDED
    assert status.metrics == JobRunMetrics(gpu_seconds=12.5, device="L4")
    assert key == "results/player_layer1/abc"

    hit_status, hit_key = modal_client._outcome(
        lambda: {"result_key": "results/player_layer1/abc", "gpu_seconds": None, "device": None}
    )
    assert hit_status.state is JobState.SUCCEEDED
    assert hit_status.metrics is None
    assert hit_key == "results/player_layer1/abc"

    legacy_status, legacy_key = modal_client._outcome(lambda: "results/player_layer1/legacy")
    assert legacy_status.state is JobState.SUCCEEDED
    assert legacy_status.metrics is None
    assert legacy_key == "results/player_layer1/legacy"

    for bad_seconds in (0, -2.5, float("nan"), float("inf"), True, "fast"):
        bad_status, bad_key = modal_client._outcome(
            lambda bad=bad_seconds: {
                "result_key": "results/player_layer1/abc",
                "gpu_seconds": bad,
                "device": "L4",
            }
        )
        assert bad_status.state is JobState.SUCCEEDED
        assert bad_status.metrics is None
        assert bad_key == "results/player_layer1/abc"


def test_a_failed_job_reports_the_worker_error() -> None:
    def get() -> object:
        raise ValueError("Video ended early\nTraceback ...")

    assert modal_client.job_status(get).error == "ValueError: Video ended early"


def test_deployed_version_is_none_when_the_app_is_missing(monkeypatch: pytest.MonkeyPatch) -> None:
    class Missing:
        def remote(self) -> object:
            raise NotFoundError("App not found")

    monkeypatch.setattr("modal.Function.from_name", lambda *_args, **_kwargs: Missing())

    assert modal_client.deployed_version() is None


def test_deployed_version_from_an_older_worker_reads_as_out_of_date(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class OldWorker:
        def remote(self) -> object:
            return {"method_version": 2, "payload_version": 1, "models": {"detector": "d"}}

    monkeypatch.setattr("modal.Function.from_name", lambda *_args, **_kwargs: OldWorker())

    deployed = modal_client.deployed_version()
    assert deployed is not None
    assert deployed != worker_version()
    assert modal_client.version_tag(deployed) == "unknown"


def test_each_task_kind_is_submitted_to_its_own_worker_function(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    looked_up: list[tuple[str, str]] = []

    class Call:
        object_id = "fc-1"

    class Deployed:
        def hydrate(self) -> None:
            pass

        def spawn(self, request: object, video_key: str) -> Call:
            return Call()

    def from_name(app_name: str, name: str, **_kwargs: object) -> Deployed:
        looked_up.append((app_name, name))
        return Deployed()

    monkeypatch.setattr("modal.Function.from_name", from_name)
    platform = modal_client.ModalComputePlatform(FakeObjectStore())
    sha = "a" * 64
    ball = ball_request(sha, 0, 9, model=DEFAULT_BALL_MODEL_ID, method_version=1)
    player = player_layer1_request(
        sha,
        0,
        9,
        stride=3,
        detector_model=DEFAULT_DETECTOR_MODEL_ID,
        pose_model=DEFAULT_POSE_MODEL_ID,
        method_version=1,
    )

    assert platform.submit(ball, "clip") == platform.submit(player, "clip") == "fc-1"
    assert looked_up == [
        (modal_client.APP_NAME, "ball"),
        (modal_client.APP_NAME, "player_layer1"),
    ]
    # The worker defines a function under each name the client looks up, plus `version`.
    functions = {
        name for name, value in vars(modal_worker).items() if isinstance(value, ModalFunction)
    }
    assert functions == {kind.value for kind in TASK_KINDS} | {"version"}


def test_version_tag_names_each_kind_and_hashes_the_models() -> None:
    version = worker_version()
    tag = modal_client.version_tag(version)
    player = version.kinds[TaskKind.PLAYER_LAYER1]
    other_model = WorkerVersion(
        kinds=version.kinds
        | {TaskKind.PLAYER_LAYER1: player.model_copy(update={"models": {"detector": "x"}})}
    )

    assert len(tag) == 50
    assert re.fullmatch(r"[A-Za-z0-9._-]+", tag)
    for kind, kind_version in version.kinds.items():
        assert f"{kind.value}.{kind_version.method_version}.{kind_version.payload_version}" in tag
    assert modal_client.version_tag(other_model) != tag


def test_worker_bakes_the_models_this_app_uses() -> None:
    assert modal_worker._MODEL_IDS == (DEFAULT_DETECTOR_MODEL_ID, DEFAULT_POSE_MODEL_ID)
    assert (modal_worker.APP_NAME, modal_worker.WORKER_SECRET) == (
        modal_client.APP_NAME,
        modal_client.WORKER_SECRET,
    )


def test_cloud_status_says_what_to_do_next(
    modal: FakeModal, capsys: pytest.CaptureFixture[str]
) -> None:
    assert main(["cloud", "status"]) == 1
    out = capsys.readouterr().out
    assert "Worker R2 key:  missing" in out
    assert "Run `pb-tokei cloud deploy`." in out

    modal.secret = STORAGE
    modal.deployed = worker_version()
    assert main(["cloud", "status"]) == 0


def test_cloud_deploy_needs_the_worker_key_first(
    modal: FakeModal, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    deploys: list[bool] = []
    monkeypatch.setattr(modal_client, "deploy", lambda: deploys.append(True) or worker_version())

    assert main(["cloud", "deploy"]) == 1
    assert "Save it in Settings > Cloud GPU" in capsys.readouterr().err
    modal.secret = STORAGE
    assert main(["cloud", "deploy"]) == 0
    assert deploys == [True]


def test_cloud_smoke_refuses_an_outdated_worker(
    modal: FakeModal, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    modal.deployed = WorkerVersion(kinds={})

    assert main(["cloud", "smoke", str(tmp_path / "v.mp4"), "--start", "0", "--end", "9"]) == 1
    assert "out of date" in capsys.readouterr().err


def _detections(frames: dict[int, list[tuple[float, float]]]) -> SegmentDetections:
    return SegmentDetections(
        start_frame=0,
        end_frame=max(frames),
        stride=1,
        detector_model="d",
        pose_model="p",
        sample_frames=tuple(sorted(frames)),
        detections={
            f: tuple(RawDetection(x, y, x + 0.1, y + 0.3, 0.9) for x, y in boxes)
            for f, boxes in frames.items()
        },
        device=DeviceKind.CPU,
    )


def test_detections_match_per_frame_within_tolerance() -> None:
    local = _detections({0: [(0.1, 0.1), (0.5, 0.5)], 1: [(0.2, 0.2)]})
    shifted = _detections({0: [(0.501, 0.5), (0.1, 0.1)], 1: [(0.2, 0.2)]})
    comparison = compare_detections(local, shifted)

    assert (comparison.matched, comparison.match_rate, comparison.passed) == (3, 1.0, True)
    assert comparison.max_box_error == pytest.approx(0.001)


def test_detections_on_one_side_only_fail_the_comparison() -> None:
    local = _detections({0: [(0.1, 0.1), (0.5, 0.5)], 1: [(0.2, 0.2)]})
    remote = _detections({0: [(0.1, 0.1), (0.7, 0.5)], 1: [(0.2, 0.2)]})
    comparison = compare_detections(local, remote)

    assert comparison.matched == 2
    assert not comparison.passed


class _ConstantBackend:
    """Reports one detection per frame whose position depends only on the pixels."""

    device = DeviceKind.CPU
    detector_model = DEFAULT_DETECTOR_MODEL_ID
    pose_model = DEFAULT_POSE_MODEL_ID

    def detect_batch(self, frames_bgr: Sequence[np.ndarray]) -> list[tuple[RawDetection, ...]]:
        return [
            (RawDetection(float(f.mean()) / 512, 0.1, float(f.mean()) / 512 + 0.2, 0.9, 0.9),)
            for f in frames_bgr
        ]


@pytest.mark.ffmpeg
def test_smoke_runs_a_range_on_the_cloud_and_matches_a_local_run(tmp_path: Path) -> None:
    source = tmp_path / "match.mp4"
    subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-y",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=160x120:rate=60:duration=4",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            str(source),
        ],
        check=True,
    )
    video = convert_footage(source).output_path
    store = FakeObjectStore()
    platform = FakeComputePlatform(store, _ConstantBackend())

    result = run_smoke(
        video,
        70,
        130,
        store=store,
        platform=platform,
        clips_dir=tmp_path / "clips",
        local_backend=_ConstantBackend(),
        on_status=lambda _line: None,
        sleep=lambda _seconds: platform.advance(),
    )

    assert result.comparison.passed
    assert result.comparison.matched == result.comparison.local > 0


@pytest.mark.parametrize(
    ("fails", "error", "refused"),
    [
        ("hydrate", exception.ConnectionError("offline"), True),
        ("hydrate", exception.NotFoundError("not deployed"), True),
        ("spawn", exception.AuthError("bad token"), True),
        ("spawn", exception.ResourceExhaustedError("quota"), True),
        ("spawn", exception.ServiceError("deadline exceeded"), False),
        ("spawn", exception.ConnectionError("reset"), False),
        ("spawn", RuntimeError("surprise"), False),
    ],
)
def test_only_a_clear_refusal_counts_as_no_job_started(
    monkeypatch: pytest.MonkeyPatch, fails: str, error: Exception, refused: bool
) -> None:
    class Deployed:
        def hydrate(self) -> None:
            if fails == "hydrate":
                raise error

        def spawn(self, _request: object, _video_key: str) -> object:
            raise error

    monkeypatch.setattr("modal.Function.from_name", lambda *_args, **_kwargs: Deployed())
    platform = modal_client.ModalComputePlatform(FakeObjectStore())
    request = ball_request("a" * 64, 0, 9, model=DEFAULT_BALL_MODEL_ID, method_version=1)
    with pytest.raises(JobRefusedError if refused else type(error), match=str(error)):
        platform.submit(request, "clip")
