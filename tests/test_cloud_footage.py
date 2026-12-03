import io
import shutil
import subprocess
import threading
from pathlib import Path

import boto3
import cv2
import numpy as np
import pytest
from botocore.stub import Stubber
from fake_cloud import FakeObjectStore

from pb_tokei.cloud.clips import (
    FootageClip,
    UploadCancelledError,
    cut_play_segment,
    upload_clip,
    upload_play_segment,
)
from pb_tokei.cloud.r2 import R2ConfigError, R2ObjectStore
from pb_tokei.convert import convert_footage

HAS_FFMPEG = shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None
PART = 5


@pytest.fixture(scope="module")
def converted_video(tmp_path_factory: pytest.TempPathFactory) -> Path:
    source = tmp_path_factory.mktemp("video") / "match.mp4"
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
            "testsrc2=size=160x120:rate=60:duration=6",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=6",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            str(source),
        ],
        check=True,
    )
    return convert_footage(source).output_path


def _frames(path: Path) -> list[np.ndarray]:
    capture = cv2.VideoCapture(str(path))
    frames = []
    while True:
        ok, frame = capture.read()
        if not ok:
            break
        frames.append(frame)
    capture.release()
    return frames


@pytest.mark.ffmpeg
@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg and ffprobe are required")
@pytest.mark.parametrize(("start", "end"), [(0, 45), (60, 60), (75, 140), (101, 101), (330, 359)])
def test_cut_clip_matches_the_video_frame_for_frame_after_the_offset(
    converted_video: Path, tmp_path: Path, start: int, end: int
) -> None:
    video_frames = _frames(converted_video)
    assert len(video_frames) == 360

    clip = cut_play_segment(converted_video, start, end, tmp_path)

    clip_frames = _frames(clip.path)
    assert clip.frame_offset <= start
    for f in range(start, end + 1):
        assert np.array_equal(clip_frames[f - clip.frame_offset], video_frames[f]), f


@pytest.mark.ffmpeg
@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg and ffprobe are required")
def test_upload_play_segment_uploads_the_clip_once(converted_video: Path, tmp_path: Path) -> None:
    store = FakeObjectStore()

    clip = upload_play_segment(store, converted_video, 75, 140, tmp_path)
    again = upload_play_segment(store, converted_video, 75, 140, tmp_path)

    assert again == clip
    assert store.get(clip.key) == clip.path.read_bytes()
    assert clip.key.startswith("footage/")
    assert store.uploads == {}


@pytest.mark.ffmpeg
@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg and ffprobe are required")
@pytest.mark.parametrize(("start", "end"), [(300, 360), (5, 359), (0, 359)])
def test_cut_rejects_ranges_past_the_video_or_covering_all_of_it(
    converted_video: Path, tmp_path: Path, start: int, end: int
) -> None:
    with pytest.raises(ValueError):
        cut_play_segment(converted_video, start, end, tmp_path)
    assert not any(tmp_path.rglob("*.mp4"))


def _clip(tmp_path: Path, data: bytes) -> FootageClip:
    path = tmp_path / "footage" / "abc" / "0-10.mp4"
    path.parent.mkdir(parents=True)
    path.write_bytes(data)
    return FootageClip(path, "footage/abc/0-10.mp4", 0)


class CountingStore(FakeObjectStore):
    def __init__(self, fail_on_part: int | None = None) -> None:
        super().__init__()
        self.parts_put: list[int] = []
        self.fail_on_part = fail_on_part

    def put_part(self, key: str, upload_id: str, part_number: int, data: bytes) -> str:
        if part_number == self.fail_on_part:
            self.fail_on_part = None
            raise ConnectionError("network dropped")
        self.parts_put.append(part_number)
        return super().put_part(key, upload_id, part_number, data)


def test_upload_skips_a_key_already_in_the_store(tmp_path: Path) -> None:
    clip = _clip(tmp_path, b"new bytes")
    store = CountingStore()
    store.put(clip.key, b"already there")

    assert upload_clip(store, clip, part_size=PART) is False
    assert store.parts_put == []
    assert store.get(clip.key) == b"already there"


def test_interrupted_upload_resumes_with_only_the_missing_parts(tmp_path: Path) -> None:
    data = bytes(range(23))
    clip = _clip(tmp_path, data)
    store = CountingStore(fail_on_part=3)

    with pytest.raises(ConnectionError):
        upload_clip(store, clip, part_size=PART)
    assert not store.exists(clip.key)

    assert upload_clip(store, clip, part_size=PART) is True
    assert store.parts_put == [1, 2, 3, 4, 5]
    assert store.get(clip.key) == data
    assert store.uploads == {}
    assert list(clip.path.parent.iterdir()) == [clip.path]


def test_upload_restarts_when_the_store_forgot_the_upload(tmp_path: Path) -> None:
    data = bytes(range(12))
    clip = _clip(tmp_path, data)
    store = CountingStore(fail_on_part=2)
    with pytest.raises(ConnectionError):
        upload_clip(store, clip, part_size=PART)
    store.uploads.clear()

    assert upload_clip(store, clip, part_size=PART) is True
    assert store.get(clip.key) == data


def test_cancelled_upload_leaves_no_object_and_no_pending_upload(tmp_path: Path) -> None:
    clip = _clip(tmp_path, bytes(range(23)))
    cancel = threading.Event()

    class CancelAfterFirstPart(CountingStore):
        def put_part(self, key: str, upload_id: str, part_number: int, data: bytes) -> str:
            cancel.set()
            return super().put_part(key, upload_id, part_number, data)

    store = CancelAfterFirstPart()
    with pytest.raises(UploadCancelledError):
        upload_clip(store, clip, cancel=cancel, part_size=PART)

    assert store.parts_put == [1]
    assert not store.exists(clip.key)
    assert store.uploads == {}
    assert list(clip.path.parent.iterdir()) == [clip.path]


@pytest.mark.parametrize("size", [3, 23])
def test_cancel_during_the_last_part_publishes_nothing(tmp_path: Path, size: int) -> None:
    clip = _clip(tmp_path, bytes(range(size)))
    cancel = threading.Event()
    last_part = -(-size // PART)

    class CancelDuringLastPart(CountingStore):
        def put_part(self, key: str, upload_id: str, part_number: int, data: bytes) -> str:
            if part_number == last_part:
                cancel.set()
            return super().put_part(key, upload_id, part_number, data)

    store = CancelDuringLastPart()
    with pytest.raises(UploadCancelledError):
        upload_clip(store, clip, cancel=cancel, part_size=PART)

    assert not store.exists(clip.key)
    assert store.uploads == {}
    assert list(clip.path.parent.iterdir()) == [clip.path]


def test_cancel_after_every_part_was_staged_publishes_nothing(tmp_path: Path) -> None:
    clip = _clip(tmp_path, bytes(range(23)))

    class DropsOnComplete(CountingStore):
        def complete_multipart(self, key: str, upload_id: str, parts: dict[int, str]) -> None:
            raise ConnectionError("network dropped")

    store = DropsOnComplete()
    with pytest.raises(ConnectionError):
        upload_clip(store, clip, part_size=PART)
    cancel = threading.Event()
    cancel.set()

    with pytest.raises(UploadCancelledError):
        upload_clip(store, clip, cancel=cancel, part_size=PART)
    assert not store.exists(clip.key)
    assert store.uploads == {}


def test_retry_with_another_part_size_uploads_the_whole_clip(tmp_path: Path) -> None:
    data = bytes(range(23))
    clip = _clip(tmp_path, data)
    store = CountingStore(fail_on_part=2)
    with pytest.raises(ConnectionError):
        upload_clip(store, clip, part_size=PART)

    assert upload_clip(store, clip, part_size=PART + 3) is True
    assert store.get(clip.key) == data
    assert store.uploads == {}


def test_upload_finished_elsewhere_first_is_kept(tmp_path: Path) -> None:
    clip = _clip(tmp_path, bytes(range(23)))

    class OtherUploaderWins(CountingStore):
        def complete_multipart(self, key: str, upload_id: str, parts: dict[int, str]) -> None:
            self.put(key, b"from another cache")
            super().complete_multipart(key, upload_id, parts)

    store = OtherUploaderWins()
    assert upload_clip(store, clip, part_size=PART) is False
    assert store.get(clip.key) == b"from another cache"
    assert store.uploads == {}
    assert list(clip.path.parent.iterdir()) == [clip.path]


def test_concurrent_uploads_of_one_clip_upload_it_once(tmp_path: Path) -> None:
    data = bytes(range(23))
    clip = _clip(tmp_path, data)
    entered = threading.Event()
    release = threading.Event()

    class SlowStore(CountingStore):
        def put_part(self, key: str, upload_id: str, part_number: int, data: bytes) -> str:
            entered.set()
            release.wait(5)
            return super().put_part(key, upload_id, part_number, data)

    store = SlowStore()
    results: list[bool] = []
    threads = [
        threading.Thread(target=lambda: results.append(upload_clip(store, clip, part_size=PART)))
        for _ in range(2)
    ]
    threads[0].start()
    entered.wait(5)
    threads[1].start()
    release.set()
    for thread in threads:
        thread.join(5)

    assert sorted(results) == [False, True]
    assert store.parts_put == [1, 2, 3, 4, 5]
    assert store.get(clip.key) == data


def _stubbed_r2() -> tuple[R2ObjectStore, Stubber]:
    client = boto3.client(
        "s3",
        endpoint_url="https://account.r2.cloudflarestorage.com",
        aws_access_key_id="test",
        aws_secret_access_key="test",
        region_name="auto",
    )
    return R2ObjectStore(client, "bucket"), Stubber(client)


def test_r2_maps_missing_objects_and_uploads_to_the_store_contract() -> None:
    store, stub = _stubbed_r2()
    key = {"Bucket": "bucket", "Key": "footage/a/0-1.mp4"}
    stub.add_client_error("head_object", "404", http_status_code=404, expected_params=key)
    stub.add_response("head_object", {}, expected_params=key)
    stub.add_client_error("get_object", "NoSuchKey", http_status_code=404, expected_params=key)
    stub.add_client_error(
        "list_parts", "NoSuchUpload", http_status_code=404, expected_params={**key, "UploadId": "u"}
    )
    stub.add_response(
        "list_parts",
        {"Parts": [{"PartNumber": 1, "ETag": '"e1"'}, {"PartNumber": 2, "ETag": '"e2"'}]},
        expected_params={**key, "UploadId": "v"},
    )
    stub.add_response("get_object", {"Body": io.BytesIO(b"clip")}, expected_params=key)
    stub.add_client_error(
        "complete_multipart_upload",
        "PreconditionFailed",
        http_status_code=412,
        expected_params={
            **key,
            "UploadId": "v",
            "IfNoneMatch": "*",
            "MultipartUpload": {"Parts": [{"PartNumber": 1, "ETag": '"e1"'}]},
        },
    )

    with stub:
        assert store.exists(key["Key"]) is False
        assert store.exists(key["Key"]) is True
        with pytest.raises(KeyError):
            store.get(key["Key"])
        with pytest.raises(KeyError):
            store.uploaded_parts(key["Key"], "u")
        assert store.uploaded_parts(key["Key"], "v") == {1: '"e1"', 2: '"e2"'}
        assert store.get(key["Key"]) == b"clip"
        with pytest.raises(FileExistsError):
            store.complete_multipart(key["Key"], "v", {1: '"e1"'})
        stub.assert_no_pending_responses()


def test_r2_from_env_names_the_missing_variables_without_their_values(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("PB_TOKEI_R2_ACCOUNT_ID", "acct-secret-ish")
    monkeypatch.setenv("PB_TOKEI_R2_ACCESS_KEY_ID", "key-secret-ish")
    monkeypatch.delenv("PB_TOKEI_R2_SECRET_ACCESS_KEY", raising=False)
    monkeypatch.delenv("PB_TOKEI_R2_BUCKET", raising=False)

    with pytest.raises(R2ConfigError) as error:
        R2ObjectStore.from_env()

    message = str(error.value)
    assert "PB_TOKEI_R2_SECRET_ACCESS_KEY" in message
    assert "PB_TOKEI_R2_BUCKET" in message
    assert "PB_TOKEI_R2_ACCOUNT_ID" not in message
    assert "secret-ish" not in message
