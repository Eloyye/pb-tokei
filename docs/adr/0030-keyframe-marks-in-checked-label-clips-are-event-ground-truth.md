# Keyframe marks in checked Label Clips are event ground truth

_Extends [ADR 0023](0023-ball-labels-live-in-their-own-sqlite-file.md) and [ADR 0029](0029-record-the-first-bounce-frame-on-the-shot.md)._

Comparing ball models needs the frame of each paddle contact and first bounce, and the footage a person checked for them. A frame where nobody marked an event counts as event-free only if someone checked it. Shots in the Rally Log give the frames, but they need Games, Rallies and a hitter for every contact, which is match annotation, not ball labelling.

Label ball already records the frames: a `contact` or `bounce` mark on a Keyframe, where fill-in stops. Those marks are now the ground truth. A Label Clip whose **events are checked** says every contact and first bounce in it is marked, so `pb-tokei ball-events eval` scores the clip and counts every unmatched prediction inside it as a false positive, including in a clip with no marks.

- **Ball labelling owns *when*; annotation owns *who* and *where*.** Label ball records no hitter and no landing. Shots keep `hitter_id`, `landing` and `bounce_frame`, and `ball-events eval --source shots` still scores hitter agreement and landing error from them.
- **Certainty comes from the label state.** A mark on a `visible` Keyframe is Observed, and one on an `occluded` Keyframe is Inferred: the swing, sound or paths either side place it within about two frames. An event that can't be placed that closely gets no mark, so Unknown times never reach the scorer.
- **Schema v4.** `clips.events_checked` defaults to false. Opening a v3 file rebuilds `clips` in the open transaction with every clip unchecked, because its marks were only fill-in notes and nobody said they were complete. Adding, moving or removing a mark in a clip, or changing its frames or Camera View, clears the flag. Moving the ball without changing a mark keeps it.
- **The clip is the unit.** Intervals resample whole checked clips. Clips never overlap, so no frame or event counts twice. Only Main View clips are scored. Sideline View clips are reported as coverage until [#306](https://github.com/Eloyye/pb-tokei/issues/306).

## Considered Options

- **Reviewed ranges with their own event records** (#351, reverted in #352): rejected. They repeated what Keyframe marks already hold in a second editor and table, and made the operator keep two records of one bounce in step.
- **Every Label Clip counts:** rejected. Before this, marks were optional notes, so an unmarked frame in an old clip says nothing about events.
- **Shots only:** kept for hitters and landings but not the default. It ties ball model comparison to full match annotation.

## Consequences

- The labelling pass on the test video is one pass in Label ball: positions, marks, then the check.
- A clip's check is cheap to lose. Any later mark edit needs the operator to check the clip again before it scores.
