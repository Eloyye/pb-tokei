"""BlurBall and TrackNetV3 as Training Round candidates (#250). No test loads published weights:
networks are randomly initialised and run on tiny inputs."""

from __future__ import annotations

import hashlib
import io
import zipfile
from types import SimpleNamespace

import numpy as np
import pytest
import torch

from pb_tokei.ball_labels import (
    BallLabel,
    ImagePoint,
    LabelClip,
    LabelledClip,
    LabelSource,
    LabelState,
    Split,
)
from pb_tokei.cloud import ball_bases
from pb_tokei.cloud.ball_architectures import (
    ARCHITECTURES,
    BLURBALL,
    TRACKNETV3,
    WASB,
    BaseCheckpoint,
    background,
    read_base,
)
from pb_tokei.cloud.ball_bases import check_load, fetch_base, network_for, share_listing
from pb_tokei.cloud.ball_round import RoundOptions, ScoreboardBox, TrainingClip, check_budget
from pb_tokei.cloud.ball_scores import paired_difference
from pb_tokei.cloud.wasb_training import batch_windows, fill_gaps, warp, warped_windows, windows
from pb_tokei.rally_log import CameraView
from pb_tokei.vision_tasks.ball import BallPoint, warp_frame
from pb_tokei.vision_tasks.hrnet import WasbHRNet
from pb_tokei.vision_tasks.tracknet import InpaintNet, TrackNet, inpaint_mask, rectify


def _label(frame: int) -> BallLabel:
    return BallLabel(
        frame, LabelState.VISIBLE, ImagePoint(0.5, 0.5), LabelSource.CHANGED, None, None
    )


def test_blurball_is_wasb_with_a_squeeze_excite_gate_in_every_basic_block():
    wasb = WasbHRNet().state_dict()
    blur = WasbHRNet(squeeze_excite=True).state_dict()
    added = sorted(blur.keys() - wasb.keys())
    assert wasb.keys() <= blur.keys()
    # 2 basic blocks per branch over 2 + 3 + 4 branches, each with two gate layers.
    assert len(added) == 2 * 9 * 2
    assert all(k.endswith(("se.fc.0.weight", "se.fc.2.weight")) for k in added)
    assert blur["stage4.0.branches.3.1.se.fc.0.weight"].shape == (8, 128)
    assert blur["stage2.0.branches.0.0.se.fc.2.weight"].shape == (16, 1)
    net = WasbHRNet(squeeze_excite=True).eval()
    with torch.inference_mode():
        assert net(torch.randn(1, 9, 32, 64)).shape == (1, 3, 32, 64)


def test_tracknet_matches_the_published_layout_and_returns_logits():
    state = TrackNet().state_dict()
    assert state["down_block_1.conv_1.conv.weight"].shape == (64, 27, 3, 3)
    assert state["up_block_1.conv_1.conv.weight"].shape == (256, 768, 3, 3)
    assert state["predictor.weight"].shape == (8, 64, 1, 1)
    inpaint = InpaintNet().state_dict()
    assert inpaint["buttleneck.conv_1.conv.weight"].shape == (256, 128, 3)
    assert inpaint["predictor.weight"].shape == (2, 32, 3)
    net = TrackNet().eval()
    with torch.inference_mode():
        out = net(torch.rand(1, 27, 32, 64))
    assert out.shape == (1, 8, 32, 64)
    assert (out < 0).any() or (out > 1).any()  # logits, not probabilities


def test_tracknet_windows_hold_eight_frames_after_the_background():
    arch = ARCHITECTURES[TRACKNETV3]
    frames = [np.full((18, 32, 3), 10 * i, np.uint8) for i in range(10)]
    warped = list(warp(enumerate(frames)))
    backdrop = background([image for _, _, image in warped])
    result = list(warped_windows("clip", warped, [_label(i) for i in range(10)], arch, backdrop))
    assert [w.images.shape for w in result] == [(27, 288, 512)] * 2
    # The tail window is the last eight frames, supervising only the two new ones.
    assert [label.frame if label else None for label in result[1].labels] == [None] * 6 + [8, 9]
    np.testing.assert_allclose(result[0].images[:3], backdrop.transpose(2, 0, 1) / 255)
    last = warp_frame(frames[9], 32, 18).transpose(2, 0, 1) / 255
    np.testing.assert_allclose(result[1].images[-3:], last, atol=1e-6)
    with pytest.raises(ValueError, match="background"):
        list(warped_windows("clip", warped, [_label(i) for i in range(10)], arch))


def test_blurball_windows_are_wasb_windows():
    frames = [np.full((18, 32, 3), 10 * i, np.uint8) for i in range(4)]
    labels = [_label(i) for i in range(4)]
    for ours, theirs in zip(
        windows("c", enumerate(frames), labels, ARCHITECTURES[BLURBALL]),
        windows("c", enumerate(frames), labels),
        strict=True,
    ):
        np.testing.assert_array_equal(ours.images, theirs.images)


def test_background_is_the_per_pixel_median():
    frames = [np.full((2, 2, 3), level, np.uint8) for level in (0, 200, 10, 10, 250)]
    assert (background(frames) == 10).all()
    # The first and the last frame: levels 0 and 250.
    assert (background(frames, samples=2) == 125).all()


def test_background_samples_reach_the_end_of_the_segment():
    # 127 frames used to sample only the first 64; the dark tail must now count.
    frames = [np.full((1, 1, 3), 200 if i < 60 else 0, np.uint8) for i in range(127)]
    assert (background(frames) == 0).all()


@pytest.mark.parametrize(
    ("ys", "mask"),
    [
        # A leading gap fills when the ball appears below the top edge.
        ([None, None, 0.5, 0.5], [True, True, False, False]),
        ([None, None, 0.01, 0.5], [False] * 4),
        # A gap between two low points fills; one beside a point at the top stays.
        ([0.5, 0.5, None, None, 0.5], [False, False, True, True, False]),
        ([0.5, 0.01, None, None, 0.5], [False] * 5),
        # Upstream never fills a gap that starts on the second frame or runs to the end.
        ([0.5, None, 0.5], [False] * 3),
        ([0.5, 0.5, None, None], [False] * 4),
    ],
)
def test_inpaint_mask_follows_upstream(ys, mask):
    assert inpaint_mask([None if y is None else (0.5, y) for y in ys]) == mask


class _Constant(torch.nn.Module):
    def forward(self, x, m):  # ty: ignore[invalid-mutable-override]
        return torch.full_like(x, 0.3)


def test_rectify_fills_only_masked_frames_across_windows():
    points = [(0.5, 0.5), (0.5, 0.5), None, None, (0.6, 0.5), None, (0.01, 0.01)]
    fixed = rectify(_Constant(), points, 4, "cpu")
    assert fixed[:2] == [(0.5, 0.5)] * 2
    assert fixed[2:4] == [pytest.approx((0.3, 0.3))] * 2
    assert fixed[4] == pytest.approx((0.6, 0.5))
    # A gap next to a point at the top stays empty, and a point at the corner means no ball.
    assert fixed[5:] == [None, None]


def test_paired_difference_is_zero_against_itself_and_positive_when_better():
    def item(name: str) -> TrainingClip:
        labels = tuple(_label(i) for i in range(4))
        clip = LabelledClip(LabelClip(0, 3, CameraView.MAIN), labels)
        return TrainingClip(name, "key", 0, clip, Split.TEST)

    clips = [item("a"), item("b"), item("c")]
    hit = BallPoint(0.5, 0.5, 0.9)
    good = {c.id: [hit] * 4 for c in clips}
    poor = {"a": [hit] * 4, "b": [None] * 4, "c": [hit, None, None, None]}
    same = paired_difference(clips, good, good)
    assert same["all"]["raw"] == {
        "f1_difference": 0,
        "f1_difference_clip_bootstrap_95": [0, 0],
    }
    better = paired_difference(clips, good, poor)["main"]["raw"]
    assert better["f1_difference"] == pytest.approx(1 - 2 * 5 / (5 + 12))
    low, high = better["f1_difference_clip_bootstrap_95"]
    assert 0 <= low < high <= 1


def test_round_options_check_the_architecture():
    with pytest.raises(ValueError, match="Unknown architecture"):
        RoundOptions(architecture="yolo")
    with pytest.raises(ValueError, match="WASB-SBDT windows only"):
        RoundOptions(architecture=BLURBALL, decoys=True)
    with pytest.raises(ValueError, match="TrackNetV3"):
        RoundOptions(architecture=TRACKNETV3, scoreboards={"a": ScoreboardBox(0, 0, 0.1, 0.1)})
    RoundOptions(architecture=BLURBALL, scoreboards={"a": ScoreboardBox(0, 0, 0.1, 0.1)})


def test_budget_scales_with_the_architecture_and_pays_for_the_reference():
    wasb = check_budget(1000, 100, 100, 5)
    assert check_budget(1000, 100, 100, 5, cost_factor=2.5) > wasb
    assert check_budget(1000, 100, 100, 5, reference=100) > wasb


def _checkpoint(net: torch.nn.Module, key: str) -> bytes:
    out = io.BytesIO()
    torch.save({key: net.state_dict(), "param_dict": {"seq_len": 16, "bg_mode": ""}}, out)
    return out.getvalue()


def test_base_checkpoints_load_by_their_key_after_a_hash_check():
    data = _checkpoint(InpaintNet(), "model")
    base = BaseCheckpoint(
        "https://x.invalid",
        "https://x.invalid",
        "w.pt",
        "model",
        InpaintNet,
        hashlib.sha256(data).hexdigest(),
    )

    class Store:
        def __init__(self, data):
            self.data = data

        def get(self, key):
            assert key == base.key
            return self.data

    InpaintNet().load_state_dict(read_base(base, Store(data)), strict=True)  # ty: ignore[invalid-argument-type]
    with pytest.raises(ValueError, match="sha256"):
        read_base(base, Store(data + b"x"))  # ty: ignore[invalid-argument-type]
    with pytest.raises(ValueError, match="fetch-base"):
        read_base(ARCHITECTURES[BLURBALL].base, Store(data))  # ty: ignore[invalid-argument-type]


def test_fetch_copies_each_tracknet_file_to_r2_and_checks_it_loads():
    inpaint = _checkpoint(InpaintNet(), "model")
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as z:
        z.writestr("ckpts/InpaintNet_best.pt", inpaint)
        z.writestr("ckpts/TrackNet_best.pt", b"not a checkpoint")
        z.writestr("README.txt", b"ignored")
    put: dict[str, bytes] = {}
    results = fetch_base(TRACKNETV3, put.__setitem__, lambda _: archive.getvalue())
    by_name = {r["name"]: r for r in results}
    digest = hashlib.sha256(inpaint).hexdigest()
    assert put[f"ball-bases/{digest}/InpaintNet_best.pt"] == inpaint
    assert by_name["InpaintNet_best.pt"]["loads_strictly"]
    assert by_name["InpaintNet_best.pt"]["param_dict"] == {"seq_len": "16", "bg_mode": "''"}
    assert "weights_only_error" in by_name["TrackNet_best.pt"]


def test_check_load_names_what_does_not_match():
    state = WasbHRNet().state_dict()
    out = io.BytesIO()
    torch.save({"model_state_dict": {f"module.{k}": v for k, v in state.items()}}, out)
    report = check_load(out.getvalue(), network_for(BLURBALL, "blurball.pth.tar"))
    assert report["network"] == "WasbHRNet"
    assert not report["loads_strictly"]
    assert len(report["missing"]) == 36 and not report["unexpected"]


def test_blurball_fetch_reads_the_share_listing_and_takes_its_blurball_files(monkeypatch):
    xml = b"""<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
 <d:response><d:href>/public.php/webdav/</d:href><d:propstat><d:prop/></d:propstat></d:response>
 <d:response><d:href>/public.php/webdav/BlurBall/best%20model.pth.tar</d:href>
  <d:propstat><d:prop><d:getcontentlength>3</d:getcontentlength></d:prop></d:propstat></d:response>
 <d:response><d:href>/public.php/webdav/wasb.pth.tar</d:href>
  <d:propstat><d:prop><d:getcontentlength>4</d:getcontentlength></d:prop></d:propstat></d:response>
</d:multistatus>"""
    assert share_listing(xml) == [("/BlurBall/best model.pth.tar", 3), ("/wasb.pth.tar", 4)]
    requested: list[str] = []

    def fetch(request):
        requested.append(f"{request.get_method()} {request.full_url}")
        return xml if request.get_method() == "PROPFIND" else b"abc"

    monkeypatch.setattr(ball_bases, "check_load", lambda *_: {})
    (result,) = fetch_base(BLURBALL, lambda *_: None, fetch)
    assert result["name"] == "best model.pth.tar"
    assert requested[1] == (
        "GET https://cloud.cs.uni-tuebingen.de/public.php/webdav/BlurBall/best%20model.pth.tar"
    )
    assert result["sha256"] == hashlib.sha256(b"abc").hexdigest()


def test_every_architecture_shares_the_input_size():
    assert ARCHITECTURES[WASB].window_bytes() == 9 * 288 * 512 * 4
    assert ARCHITECTURES[TRACKNETV3].window_bytes() == 27 * 288 * 512 * 4


def test_fetch_takes_hand_downloaded_copies_without_the_publishers_host():
    data = _checkpoint(WasbHRNet(squeeze_excite=True), "model_state_dict")
    put: dict[str, bytes] = {}
    (result,) = fetch_base(
        BLURBALL,
        put.__setitem__,
        lambda _: pytest.fail("host contacted"),
        files=[("blurball.pth.tar", data, {"origin": "downloaded by hand"})],
    )
    assert result["loads_strictly"]
    assert put == {result["key"]: data}


def test_each_published_file_is_checked_against_its_own_network():
    assert isinstance(network_for(TRACKNETV3, "TrackNet_best.pt")(), TrackNet)
    assert isinstance(network_for(TRACKNETV3, "InpaintNet_best.pt")(), InpaintNet)
    blurball = network_for(BLURBALL, "best model.pth.tar")()
    assert "stage2.0.branches.0.0.se.fc.0.weight" in blurball.state_dict()


def test_tracknet_fetch_refuses_a_member_too_large_once_unzipped(monkeypatch):
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("ckpts/TrackNet_best.pt", bytes(4096))
    monkeypatch.setattr(ball_bases, "_MAX_BYTES", 1024)
    with pytest.raises(ValueError, match="uncompressed"):
        fetch_base(TRACKNETV3, lambda *_: None, lambda _: archive.getvalue())


def test_the_reported_batch_size_is_the_one_training_uses():
    for arch in ARCHITECTURES.values():
        window = SimpleNamespace(labels=[None] * arch.frames)
        assert batch_windows([window]) == arch.batch_windows  # ty: ignore[invalid-argument-type]
    assert [ARCHITECTURES[a].batch_windows for a in (WASB, TRACKNETV3)] == [8, 3]


def test_the_rectifier_only_fills_gaps():
    found = BallPoint(10.0, 20.0, 0.4)
    points = [found, None, None, found]
    filled = fill_gaps(points, [(99.0, 99.0), (30.0, 40.0), None, (99.0, 99.0)])
    assert filled == [found, BallPoint(30.0, 40.0, 1.0), None, found]
