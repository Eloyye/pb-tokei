"""Ball labelling for `pb-tokei annotate`: Label Clips and frame labels on Main View Play
Segments, pre-filled with the cached `ball` Vision Task's points as proposals.

Requests are parsed and checked here; `pb_tokei.ball_labels` stores what passes. A Match in the
Gold Set is never labelled: it measures the system and must not train it.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

from fastapi import HTTPException
from pydantic import BaseModel, Field

from pb_tokei.ball_labels import (
    BallLabel,
    BallLabelStore,
    ClipOverlapError,
    ImagePoint,
    LabelClip,
    LabelledClip,
    LabelOutsideClipError,
    LabelSource,
    LabelState,
    Proposal,
    keyframe_source,
)
from pb_tokei.ball_tracking import BallTrackingCache
from pb_tokei.rally_log import CameraView, MatchSummary, PlaySegment
from pb_tokei.vision_tasks.ball import BALL, BallPoint

MAX_LABEL_CLIP_FRAMES = 3_600
"""The longest Label Clip, and the most proposals one request returns: a minute of video."""

GOLD_SET_REFUSAL = (
    "This Match is in the Gold Set: it only measures the system, so its ball is never labelled"
)
GOLD_SET_VIDEO_REFUSAL = (
    "This Match's video belongs to a Match in the Gold Set, so its ball is never labelled"
)


class LabelPointIO(BaseModel):
    """A point in normalised image coordinates of the original frame, `(0, 0)` top-left."""

    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)

    def to_domain(self) -> ImagePoint:
        return ImagePoint(self.x, self.y)


class BallProposalOut(BaseModel):
    """The ball model's detection on a frame."""

    point: LabelPointIO
    confidence: float

    @classmethod
    def from_domain(cls, proposal: Proposal) -> BallProposalOut:
        return cls(
            point=LabelPointIO(x=proposal.point.x, y=proposal.point.y),
            confidence=proposal.confidence,
        )


class BallLabelIn(BaseModel):
    """`visible` needs a point, `occluded` may have an estimated one, `absent` has none."""

    state: LabelState
    point: LabelPointIO | None = None


class FrameLabelIn(BaseModel):
    """Sets a frame's label, or clears it with a null `label`."""

    frame: int = Field(ge=0)
    label: BallLabelIn | None


class BallLabelOut(BaseModel):
    frame: int
    state: LabelState
    point: LabelPointIO | None
    source: LabelSource = Field(
        description="`confirmed` if the label is the proposal unchanged, else `changed`."
    )
    proposal: BallProposalOut | None = Field(description="The proposal when it was labelled.")

    @classmethod
    def from_domain(cls, label: BallLabel) -> BallLabelOut:
        point = label.point
        return cls(
            frame=label.frame,
            state=label.state,
            point=None if point is None else LabelPointIO(x=point.x, y=point.y),
            source=label.source,
            proposal=None
            if label.proposal is None
            else BallProposalOut.from_domain(label.proposal),
        )


class LabelClipIn(BaseModel):
    """A Label Clip's frames, inclusive."""

    start_frame: int = Field(ge=0)
    end_frame: int = Field(ge=0)


class LabelClipOut(BaseModel):
    start_frame: int
    end_frame: int
    finished: bool = Field(description="Whether every frame in the clip has a label.")
    labels: list[BallLabelOut]

    @classmethod
    def from_domain(cls, labelled: LabelledClip) -> LabelClipOut:
        return cls(
            start_frame=labelled.clip.start_frame,
            end_frame=labelled.clip.end_frame,
            finished=labelled.finished,
            labels=[BallLabelOut.from_domain(label) for label in labelled.labels],
        )


class BallLabelSegmentOut(BaseModel):
    """A Main View Play Segment, which Label Clips lie in."""

    start_frame: int
    end_frame: int
    ball_tracked: bool = Field(description="Whether its ball points are cached as proposals.")


class BallLabelsOut(BaseModel):
    segments: list[BallLabelSegmentOut]
    clips: list[LabelClipOut]


class BallProposalsOut(BaseModel):
    start_frame: int
    end_frame: int
    proposals: list[BallProposalOut | None] = Field(
        description="One per frame from `start_frame`; null where the model found no ball or "
        "the Play Segment has no cached ball points."
    )


@dataclass(frozen=True)
class BallLabelTarget:
    """A Match's converted video and Main View Play Segments, cleared for labelling."""

    video_sha256: str
    segments: tuple[PlaySegment, ...]

    def segment_of(self, start_frame: int, end_frame: int) -> PlaySegment | None:
        """The Main View Play Segment holding all of `start_frame..end_frame`."""
        return next(
            (s for s in self.segments if s.start_frame <= start_frame and end_frame <= s.end_frame),
            None,
        )


def ball_label_target(
    summary: MatchSummary,
    video_ready: bool,
    video_sha256: str | None,
    gold_set_videos: frozenset[str],
) -> BallLabelTarget:
    """Refuses a Gold Set Match or its video (409) and a Match without converted video (422).
    Labels are keyed by video, so a Match sharing its video with a Gold Set Match is refused too."""
    if summary.gold_set:
        raise HTTPException(status_code=409, detail=GOLD_SET_REFUSAL)
    if not video_ready:
        raise HTTPException(status_code=422, detail="Download and convert footage first")
    if video_sha256 is None:
        raise HTTPException(
            status_code=503, detail="The video is still being hashed; try again in a moment"
        )
    if video_sha256 in gold_set_videos:
        raise HTTPException(status_code=409, detail=GOLD_SET_VIDEO_REFUSAL)
    main_view = tuple(s for s in summary.play_segments if s.camera_view is CameraView.MAIN)
    return BallLabelTarget(video_sha256, main_view)


class BallLabelService:
    """Ball labels for the open Rally Log's Matches, with proposals from its ball cache."""

    def __init__(self, labels_path: Path, cache: BallTrackingCache) -> None:
        self._path = labels_path
        self._cache = cache

    def overview(self, target: BallLabelTarget) -> BallLabelsOut:
        with BallLabelStore.open(self._path) as store:
            clips = store.clips(target.video_sha256)
        return BallLabelsOut(
            segments=[
                BallLabelSegmentOut(
                    start_frame=s.start_frame,
                    end_frame=s.end_frame,
                    ball_tracked=self._cache.has(target.video_sha256, s),
                )
                for s in target.segments
            ],
            clips=[LabelClipOut.from_domain(clip) for clip in clips],
        )

    def proposals(
        self, target: BallLabelTarget, start_frame: int, end_frame: int
    ) -> BallProposalsOut:
        if end_frame < start_frame:
            raise HTTPException(status_code=422, detail="end_frame is before start_frame")
        if end_frame - start_frame + 1 > MAX_LABEL_CLIP_FRAMES:
            raise HTTPException(
                status_code=422,
                detail=f"Ask for at most {MAX_LABEL_CLIP_FRAMES} frames of proposals at once",
            )
        segment = self._main_view_segment(target, start_frame, end_frame)
        proposals = self._proposals(target.video_sha256, segment)
        return BallProposalsOut(
            start_frame=start_frame,
            end_frame=end_frame,
            proposals=[
                None if p is None else BallProposalOut.from_domain(p)
                for p in proposals[
                    start_frame - segment.start_frame : end_frame - segment.start_frame + 1
                ]
            ],
        )

    def add_clip(self, target: BallLabelTarget, body: LabelClipIn) -> LabelClipOut:
        if body.end_frame < body.start_frame:
            raise HTTPException(status_code=422, detail="A Label Clip can't end before it starts")
        clip = LabelClip(body.start_frame, body.end_frame)
        if clip.frame_count > MAX_LABEL_CLIP_FRAMES:
            raise HTTPException(
                status_code=422,
                detail=f"A Label Clip is at most {MAX_LABEL_CLIP_FRAMES} frames long",
            )
        segment = self._main_view_segment(target, clip.start_frame, clip.end_frame)
        self._tracked_proposals(target.video_sha256, segment)
        with BallLabelStore.open(self._path) as store:
            try:
                store.add_clip(target.video_sha256, clip)
            except ClipOverlapError as exc:
                raise HTTPException(status_code=409, detail=str(exc)) from None
            labelled = next(c for c in store.clips(target.video_sha256) if c.clip == clip)
        return LabelClipOut.from_domain(labelled)

    def delete_clip(self, target: BallLabelTarget, start_frame: int) -> None:
        with BallLabelStore.open(self._path) as store:
            store.delete_clip(target.video_sha256, start_frame)

    def put_frames(self, target: BallLabelTarget, body: Sequence[FrameLabelIn]) -> None:
        """Sets and clears frame labels in one write, recording each new label's proposal."""
        frames = [item.frame for item in body]
        if len(set(frames)) != len(frames):
            raise HTTPException(status_code=422, detail="A frame is listed more than once")
        if len(frames) > MAX_LABEL_CLIP_FRAMES:
            raise HTTPException(
                status_code=422, detail=f"Send at most {MAX_LABEL_CLIP_FRAMES} frames at once"
            )
        cached: dict[PlaySegment, tuple[Proposal | None, ...]] = {}

        def proposal_at(frame: int) -> Proposal | None:
            segment = target.segment_of(frame, frame)
            if segment is None:
                raise HTTPException(
                    status_code=409,
                    detail=f"Frame {frame} is no longer in a Main View Play Segment, so it has no "
                    "proposal to label against",
                )
            if segment not in cached:
                cached[segment] = self._tracked_proposals(target.video_sha256, segment)
            return cached[segment][frame - segment.start_frame]

        model = self._cache.models[BALL]

        def label_of(frame: int, body: BallLabelIn) -> BallLabel:
            point = None if body.point is None else body.point.to_domain()
            proposal = proposal_at(frame)
            source = keyframe_source(body.state, point, proposal, model)
            return BallLabel(frame, body.state, point, source, proposal, model)

        try:
            changes = {
                item.frame: None if item.label is None else label_of(item.frame, item.label)
                for item in body
            }
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from None
        with BallLabelStore.open(self._path) as store:
            try:
                store.put_labels(target.video_sha256, changes)
            except LabelOutsideClipError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from None

    def _main_view_segment(
        self, target: BallLabelTarget, start_frame: int, end_frame: int
    ) -> PlaySegment:
        segment = target.segment_of(start_frame, end_frame)
        if segment is None:
            raise HTTPException(
                status_code=422,
                detail=f"Frames {start_frame}-{end_frame} are not inside one Main View Play "
                "Segment: ball labelling uses Main View Play Segments only",
            )
        return segment

    def _tracked_proposals(
        self, video_sha256: str, segment: PlaySegment
    ) -> tuple[Proposal | None, ...]:
        """The segment's proposals, refusing (409) when its ball points aren't cached: a label
        there would record no proposal, so an `absent` label would count as `confirmed`."""
        ball = self._cache.get(video_sha256, segment)
        if ball is None:
            raise HTTPException(
                status_code=409,
                detail=f"Track the ball on the Main View Play Segment {segment.start_frame}-"
                f"{segment.end_frame} first: labels correct the ball model's proposals",
            )
        return _to_proposals(ball.points)

    def _proposals(self, video_sha256: str, segment: PlaySegment) -> tuple[Proposal | None, ...]:
        """One proposal per frame of `segment`, all None when its ball points aren't cached."""
        ball = self._cache.get(video_sha256, segment)
        if ball is None:
            return (None,) * (segment.end_frame - segment.start_frame + 1)
        return _to_proposals(ball.points)


def _to_proposals(points: Sequence[BallPoint | None]) -> tuple[Proposal | None, ...]:
    return tuple(
        None if p is None else Proposal(ImagePoint(p.x, p.y), p.confidence) for p in points
    )
