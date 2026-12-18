"""Ball labelling for `pb-tokei annotate`: Label Clips and frame labels on Main View and
Sideline View Play Segments, pre-filled with the cached `ball` Vision Task's points as proposals
where the ball is tracked.

Requests are parsed and checked here; `pb_tokei.ball_labels` stores what passes. A Match in the
Gold Set is never labelled: it measures the system and must not train it. Ball tracking is never
required: a label made where no ball points are cached records no proposal and no model, like
every label on the test video, which shows no proposals so the test set stays neutral between
ball models.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from enum import StrEnum
from functools import cached_property
from pathlib import Path

from fastapi import HTTPException
from pydantic import BaseModel, Field

from pb_tokei.annotate.games import CourtPointIO
from pb_tokei.ball_labels import (
    BallLabel,
    BallLabelStore,
    BallMark,
    ClipNotFoundError,
    ClipOverlapError,
    EventLabel,
    EventRange,
    EventRangeConflict,
    HardCase,
    ImagePoint,
    LabelClip,
    LabelledClip,
    LabelSource,
    LabelState,
    Proposal,
    Split,
    TestVideoHasProposalsError,
    TestVideoTakenError,
    keyframe_source,
    split_of,
)
from pb_tokei.ball_suspects import FrameSuspects, SuspectReason, tracker_suspects
from pb_tokei.ball_tracking import BALL_TRACKABLE_VIEWS, BallTrackingCache
from pb_tokei.rally_log import (
    CameraView,
    Certainty,
    CourtPoint,
    MatchSummary,
    PlayerId,
    PlaySegment,
)
from pb_tokei.vision_tasks.ball import BALL_WEIGHTS, BallPoint, SegmentBall

MAX_LABEL_CLIP_FRAMES = 3_600
"""The longest Label Clip, and the most proposals one request returns: a minute of video."""

GOLD_SET_REFUSAL = (
    "This Match is in the Gold Set: it only measures the system, so its ball is never labelled"
)
GOLD_SET_VIDEO_REFUSAL = (
    "This Match's video belongs to a Match in the Gold Set, so its ball is never labelled"
)


class EventLabelIO(BaseModel):
    kind: BallMark
    frame: int | None = Field(strict=True)
    certainty: Certainty
    hitter_id: PlayerId | None
    landing: CourtPointIO | None
    landing_certainty: Certainty

    def to_domain(self) -> EventLabel:
        point = None if self.landing is None else CourtPoint(self.landing.x, self.landing.y)
        return EventLabel(
            self.kind, self.frame, self.certainty, self.hitter_id, point, self.landing_certainty
        )


class EventRangeIO(BaseModel):
    start_frame: int = Field(ge=0, strict=True)
    end_frame: int = Field(ge=0, strict=True)
    camera_view: CameraView
    reviewed: bool = Field(strict=True)
    events: list[EventLabelIO]

    def to_domain(self) -> EventRange:
        return EventRange(
            self.start_frame,
            self.end_frame,
            self.camera_view,
            self.reviewed,
            tuple(event.to_domain() for event in self.events),
        )


class EventRangesIn(BaseModel):
    before: list[EventRangeIO]
    after: list[EventRangeIO]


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


class LabelKind(StrEnum):
    """How the operator set the label: by hand, by fill-in, or by accepting the proposal in bulk."""

    KEYFRAME = "keyframe"
    INTERPOLATED = "interpolated"
    BULK_ACCEPTED = "bulk_accepted"


class BallLabelIn(BaseModel):
    """`visible` needs a point, `occluded` may have an estimated one, `absent` has none. Only a
    Keyframe that isn't absent may carry a `mark`; a filled-in label has a point."""

    state: LabelState
    point: LabelPointIO | None = None
    kind: LabelKind = LabelKind.KEYFRAME
    mark: BallMark | None = None
    consulted: bool = Field(
        default=True,
        description="Whether the operator labelled against the ball model's proposals. False "
        "records no proposal or model even where the ball is tracked, so a label made blind never "
        "counts as `confirmed`. Ignored on the test video.",
    )
    proposal_model: str | None = Field(
        default=None,
        description="The ball model ID whose proposals the operator saw. When set on a "
        "consulted or bulk-accepted label, the server checks suspects and records proposals "
        "against that model's cache rather than whichever model is active when the request "
        "arrives.",
    )


class FrameLabelIn(BaseModel):
    """Sets a frame's label, or clears it with a null `label`."""

    frame: int = Field(ge=0)
    label: BallLabelIn | None


class BallLabelOut(BaseModel):
    frame: int
    state: LabelState
    point: LabelPointIO | None
    source: LabelSource = Field(
        description="A Keyframe is `confirmed` if it is the proposal unchanged, else `changed`; "
        "`interpolated` labels are filled in between Keyframes, and `bulk_accepted` labels take "
        "the proposal unchanged after a watch pass."
    )
    proposal: BallProposalOut | None = Field(description="The proposal when it was labelled.")
    proposal_model: str | None = Field(
        description="The ball model the label was made against; null on the test video and "
        "where the ball wasn't tracked when it was labelled."
    )
    mark: BallMark | None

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
            proposal_model=label.proposal_model,
            mark=label.mark,
        )


class LabelClipIn(BaseModel):
    """A Label Clip's frames, inclusive."""

    start_frame: int = Field(ge=0)
    end_frame: int = Field(ge=0)


class LabelClipOut(BaseModel):
    start_frame: int
    end_frame: int
    camera_view: CameraView
    finished: bool = Field(description="Whether every frame in the clip has a label.")
    labels: list[BallLabelOut]
    tags: list[HardCase] = Field(description="The clip's hard-case tags, sorted.")
    split: Split = Field(description="`test` on the test video, else `val` or `train` by hash.")

    @classmethod
    def from_domain(cls, labelled: LabelledClip, split: Split) -> LabelClipOut:
        return cls(
            start_frame=labelled.clip.start_frame,
            end_frame=labelled.clip.end_frame,
            camera_view=labelled.clip.camera_view,
            finished=labelled.finished,
            labels=[BallLabelOut.from_domain(label) for label in labelled.labels],
            tags=sorted(labelled.tags),
            split=split,
        )


class LabelClipTagsIn(BaseModel):
    """A Label Clip's hard-case tags, replacing the ones it has."""

    tags: list[HardCase]


class TestVideoIn(BaseModel):
    """Whether this Match's video is the test video."""

    test: bool


class BallLabelSegmentOut(BaseModel):
    """A Main View or Sideline View Play Segment, which Label Clips lie in."""

    start_frame: int
    end_frame: int
    camera_view: CameraView
    ball_tracked: bool = Field(description="Whether its ball points are cached as proposals.")


class TestVideoState(StrEnum):
    """Whether this Match's video is the test video, another video is, or none is."""

    NONE = "none"
    THIS = "this"
    OTHER = "other"


class BallLabelsOut(BaseModel):
    segments: list[BallLabelSegmentOut]
    clips: list[LabelClipOut]
    test_video: TestVideoState
    test_video_match: str | None = Field(
        description="A Match using the test video when it is another video's, else null."
    )


class BallProposalsOut(BaseModel):
    start_frame: int
    end_frame: int
    proposals: list[BallProposalOut | None] = Field(
        description="One per frame from `start_frame`; null where the model found no ball or "
        "the Play Segment has no cached ball points."
    )
    suspects: list[list[SuspectReason]] = Field(
        description="One per frame from `start_frame`: why ball tracking doubts the proposal "
        "there, sorted. A frame with a reason is a Suspect Frame and is never bulk-accepted."
    )
    model: str | None = Field(
        description="The ball model ID that produced these proposals, or null on the test video "
        "or when the Play Segment has no cached ball points.",
    )


@dataclass(frozen=True)
class BallLabelTarget:
    """A Match's converted video and labellable Play Segments, cleared for labelling."""

    video_sha256: str
    segments: tuple[PlaySegment, ...]

    def segment_of(self, start_frame: int, end_frame: int) -> PlaySegment | None:
        """The Play Segment holding all of `start_frame..end_frame`."""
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
    trackable = tuple(s for s in summary.play_segments if s.camera_view in BALL_TRACKABLE_VIEWS)
    return BallLabelTarget(video_sha256, trackable)


class BallLabelService:
    """Ball labels for the open Rally Log's Matches, with proposals from its ball cache."""

    def __init__(
        self,
        labels_path: Path,
        ball_cache: Callable[[str | None], BallTrackingCache],
        match_name_of: Callable[[str], str | None] = lambda _video_sha256: None,
    ) -> None:
        """`match_name_of` names a Match using a video, to say which Match the test video is."""
        self._path = labels_path
        self._ball_cache = ball_cache
        self._match_name_of = match_name_of

    def event_ranges(self, target: BallLabelTarget) -> list[EventRangeIO]:
        with BallLabelStore.open(self._path) as store:
            ranges = store.event_ranges(target.video_sha256)
        return [EventRangeIO.model_validate(r, from_attributes=True) for r in ranges]

    def replace_event_ranges(
        self, target: BallLabelTarget, body: EventRangesIn, roster: frozenset[PlayerId]
    ) -> list[EventRangeIO]:
        try:
            before = [r.to_domain() for r in body.before]
            after = [r.to_domain() for r in body.after]
            for r in after:
                segment = self._segment(target, r.start_frame, r.end_frame)
                if segment.camera_view != r.camera_view:
                    raise ValueError("Event range view must match the Play Segment")
                if any(e.hitter_id is not None and e.hitter_id not in roster for e in r.events):
                    raise ValueError("Hitter must be on the Match roster")
            with BallLabelStore.open(self._path) as store:
                saved = store.replace_event_ranges(target.video_sha256, before, after)
        except EventRangeConflict as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return [EventRangeIO.model_validate(r, from_attributes=True) for r in saved]

    def overview(self, target: BallLabelTarget) -> BallLabelsOut:
        cache = self._ball_cache(None)
        with BallLabelStore.open(self._path) as store:
            clips = store.clips(target.video_sha256)
            test_video = store.test_video()
        if test_video is None:
            state, other = TestVideoState.NONE, None
        elif test_video == target.video_sha256:
            state, other = TestVideoState.THIS, None
        else:
            state, other = TestVideoState.OTHER, self._match_name_of(test_video)
        return BallLabelsOut(
            segments=[
                BallLabelSegmentOut(
                    start_frame=s.start_frame,
                    end_frame=s.end_frame,
                    camera_view=s.camera_view,
                    ball_tracked=cache.has(target.video_sha256, s),
                )
                for s in target.segments
            ],
            clips=[
                LabelClipOut.from_domain(c, split_of(target.video_sha256, c.clip, test_video))
                for c in clips
            ],
            test_video=state,
            test_video_match=other,
        )

    def set_test_video(self, target: BallLabelTarget, test: bool) -> BallLabelsOut:
        """Flags or unflags this Match's video as the test video. 409 when another video is
        flagged or this one has labels made against the model's proposals."""
        with BallLabelStore.open(self._path) as store:
            try:
                store.set_test_video(target.video_sha256, test)
            except TestVideoTakenError as exc:
                name = self._match_name_of(exc.video_sha256)
                holder = "another video" if name is None else f"the video of {name}"
                raise HTTPException(
                    status_code=409,
                    detail=f"The test video is already {holder}: clear its Test video flag first",
                ) from None
            except TestVideoHasProposalsError as exc:
                raise HTTPException(status_code=409, detail=str(exc)) from None
        return self.overview(target)

    def set_clip_tags(
        self, target: BallLabelTarget, start_frame: int, body: LabelClipTagsIn
    ) -> LabelClipOut:
        """Replaces the hard-case tags of the Label Clip starting at `start_frame` (404 if none)."""
        with BallLabelStore.open(self._path) as store:
            try:
                store.set_clip_tags(target.video_sha256, start_frame, body.tags)
            except ClipNotFoundError as exc:
                raise HTTPException(status_code=404, detail=str(exc)) from None
            labelled = store.clip(target.video_sha256, start_frame)
            test_video = store.test_video()
        if labelled is None:
            raise HTTPException(status_code=404, detail=f"No Label Clip starts at {start_frame}")
        return LabelClipOut.from_domain(
            labelled, split_of(target.video_sha256, labelled.clip, test_video)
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
        segment = self._segment(target, start_frame, end_frame)
        cache = self._ball_cache(None)
        with BallLabelStore.open(self._path) as store:
            hidden = store.is_test_video(target.video_sha256)
        count = end_frame - start_frame + 1
        tracked = None if hidden else self._proposals(cache, target.video_sha256, segment)
        if tracked is None:
            return BallProposalsOut(
                start_frame=start_frame,
                end_frame=end_frame,
                proposals=[None] * count,
                suspects=[[] for _ in range(count)],
                model=None,
            )
        window = slice(start_frame - segment.start_frame, end_frame - segment.start_frame + 1)
        return BallProposalsOut(
            start_frame=start_frame,
            end_frame=end_frame,
            proposals=[
                None if p is None else BallProposalOut.from_domain(p)
                for p in tracked.proposals[window]
            ],
            suspects=[sorted(reasons) for reasons in tracked.suspects[window]],
            model=tracked.ball.model,
        )

    def add_clip(self, target: BallLabelTarget, body: LabelClipIn) -> LabelClipOut:
        return self._write_clip(target, body, BallLabelStore.add_clip)

    def resize_clip(
        self, target: BallLabelTarget, start_frame: int, body: LabelClipIn
    ) -> LabelClipOut:
        """Moves the edges of the Label Clip starting at `start_frame`, deleting its labels
        outside the new range (404 if no clip starts there)."""

        def resize(store: BallLabelStore, video_sha256: str, clip: LabelClip) -> None:
            try:
                store.resize_clip(video_sha256, start_frame, clip)
            except ClipNotFoundError as exc:
                raise HTTPException(status_code=404, detail=str(exc)) from None

        return self._write_clip(target, body, resize)

    def _write_clip(
        self,
        target: BallLabelTarget,
        body: LabelClipIn,
        write: Callable[[BallLabelStore, str, LabelClip], None],
    ) -> LabelClipOut:
        """Checks a Label Clip lies in one labellable Play Segment and is at most
        `MAX_LABEL_CLIP_FRAMES` long, then writes it (409 when it overlaps another)."""
        if body.end_frame < body.start_frame:
            raise HTTPException(status_code=422, detail="A Label Clip can't end before it starts")
        if body.end_frame - body.start_frame + 1 > MAX_LABEL_CLIP_FRAMES:
            raise HTTPException(
                status_code=422,
                detail=f"A Label Clip is at most {MAX_LABEL_CLIP_FRAMES} frames long",
            )
        segment = self._segment(target, body.start_frame, body.end_frame)
        clip = LabelClip(body.start_frame, body.end_frame, segment.camera_view)
        with BallLabelStore.open(self._path) as store:
            try:
                write(store, target.video_sha256, clip)
            except ClipOverlapError as exc:
                raise HTTPException(status_code=409, detail=str(exc)) from None
            labelled = store.clip(target.video_sha256, clip.start_frame)
            test_video = store.test_video()
        assert labelled is not None  # Just written in this request.
        return LabelClipOut.from_domain(labelled, split_of(target.video_sha256, clip, test_video))

    def delete_clip(self, target: BallLabelTarget, start_frame: int) -> None:
        with BallLabelStore.open(self._path) as store:
            store.delete_clip(target.video_sha256, start_frame)

    def put_frames(self, target: BallLabelTarget, body: Sequence[FrameLabelIn]) -> None:
        """Sets and clears frame labels in one write, recording each new label's proposal and
        model. A label made without consulting the model (`consulted` false), and every label on
        the test video, records neither, so its Keyframes are `changed`. A consulted label where
        the ball's points aren't cached is refused (409): the operator saw proposals the server
        can no longer record."""
        frames = [item.frame for item in body]
        if len(set(frames)) != len(frames):
            raise HTTPException(status_code=422, detail="A frame is listed more than once")
        if len(frames) > MAX_LABEL_CLIP_FRAMES:
            raise HTTPException(
                status_code=422, detail=f"Send at most {MAX_LABEL_CLIP_FRAMES} frames at once"
            )
        active_cache = self._ball_cache(None)
        cached: dict[tuple[PlaySegment, str], _Tracked | None] = {}

        def segment_at(frame: int) -> PlaySegment:
            segment = target.segment_of(frame, frame)
            if segment is None:
                raise HTTPException(
                    status_code=409,
                    detail=f"Frame {frame} is no longer in a Main View or Sideline View Play "
                    "Segment, so it can't be labelled",
                )
            return segment

        def tracked_for(segment: PlaySegment, model_id: str | None) -> _Tracked | None:
            if model_id is not None:
                if model_id not in BALL_WEIGHTS:
                    raise HTTPException(
                        status_code=409,
                        detail=f"Ball model {model_id!r} is not known to this version of pb-tokei",
                    )
                cache = self._ball_cache(model_id)
            else:
                cache = active_cache
            key = (segment, cache.model)
            if key not in cached:
                cached[key] = self._proposals(cache, target.video_sha256, segment)
            return cached[key]

        with BallLabelStore.open(self._path) as store:
            hidden = store.is_test_video(target.video_sha256)

            def label_of(frame: int, body: BallLabelIn) -> BallLabel:
                point = None if body.point is None else body.point.to_domain()
                bulk = body.kind is LabelKind.BULK_ACCEPTED
                if hidden:
                    if bulk:
                        raise HTTPException(
                            status_code=409, detail="Bulk accept is unavailable on the test video"
                        )
                    tracked = None
                    proposal = None
                    model = None
                    index = 0
                else:
                    segment = segment_at(frame)
                    index = frame - segment.start_frame
                    if body.consulted or bulk:
                        tracked = tracked_for(segment, body.proposal_model)
                        if tracked is None:
                            raise HTTPException(
                                status_code=409,
                                detail=f"Track the ball on Play Segment {segment.start_frame}-"
                                f"{segment.end_frame} first: frame {frame} was labelled against "
                                "its proposals",
                            )
                        proposal = tracked.proposals[index]
                        model = tracked.ball.model
                    else:
                        tracked = None
                        proposal = None
                        model = None
                if bulk:
                    assert tracked is not None  # A bulk label without cached points is refused.
                    if suspects := tracked.suspects[index]:
                        raise HTTPException(
                            status_code=422,
                            detail=f"Frame {frame} is a Suspect Frame "
                            f"({', '.join(sorted(suspects))}): label it by hand",
                        )
                    source = LabelSource.BULK_ACCEPTED
                elif body.kind is LabelKind.INTERPOLATED:
                    source = LabelSource.INTERPOLATED
                else:
                    source = keyframe_source(body.state, point, proposal, model)
                return BallLabel(frame, body.state, point, source, proposal, model, body.mark)

            try:
                changes = {
                    item.frame: None if item.label is None else label_of(item.frame, item.label)
                    for item in body
                }
                store.put_labels(target.video_sha256, changes)
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from None

    def _segment(self, target: BallLabelTarget, start_frame: int, end_frame: int) -> PlaySegment:
        segment = target.segment_of(start_frame, end_frame)
        if segment is None:
            raise HTTPException(
                status_code=422,
                detail=f"Frames {start_frame}-{end_frame} are not inside one Main View or "
                "Sideline View Play Segment: ball labelling uses Main View and Sideline View "
                "Play Segments only",
            )
        return segment

    def _proposals(
        self, cache: BallTrackingCache, video_sha256: str, segment: PlaySegment
    ) -> _Tracked | None:
        """The segment's proposals and Suspect Frame reasons, None when its ball points aren't
        cached."""
        ball = cache.get(video_sha256, segment)
        if ball is None:
            return None
        return _Tracked(ball, segment.camera_view)


@dataclass
class _Tracked:
    """A Play Segment's proposals and, solved on first use, the reasons ball tracking doubts
    each: placing a Keyframe never pays for the Layer 2 solve."""

    ball: SegmentBall
    camera_view: CameraView

    @cached_property
    def proposals(self) -> tuple[Proposal | None, ...]:
        return _to_proposals(self.ball.points)

    @cached_property
    def suspects(self) -> FrameSuspects:
        return tracker_suspects(self.ball, self.camera_view)


def _to_proposals(points: Sequence[BallPoint | None]) -> tuple[Proposal | None, ...]:
    return tuple(
        None if p is None else Proposal(ImagePoint(p.x, p.y), p.confidence) for p in points
    )
