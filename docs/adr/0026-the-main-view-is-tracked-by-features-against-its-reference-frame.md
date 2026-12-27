# The Main View is tracked by features against its reference frame

_Extends [ADR 0006](0006-calibration-anchors-a-moving-camera.md). It narrows [ADR 0010](0010-painted-lines-outrank-clicks-in-camera-motion.md) and [ADR 0011](0011-camera-motion-carries-the-lens.md) to views other than the Main View. Extended by [ADR 0033](0033-a-calibration-fits-a-lens-to-its-clicks.md): the clicked fit that stands here has a lens._

The Main View camera keeps its position and lens all Match. On the `dveb3qqsnHM` Match, the operator clicked seven Main View Calibrations between frames 0 and 4517. Every Landmark landed within 0.002 of the frame width of the same spot.

Camera Motion still put most Main View frames feet off the court. With one Calibration on frame 60, frames from 76 onwards were up to 270 px off at 1080p (median 39 px), and 318 frames were unmapped. Court-line registration caused it. From the exact clicked fit it moved the court 26 to 2100 px. The net tape passed for the far kitchen line and the foot of the back wall for the far baseline. Even at the right answer only two of the four lines across the court verified, so a wrong fit could win.

The Main View is therefore tracked as a fixed camera (`_track_fixed_span_open`):

- **Matched straight to the reference frame.** Each keyframe is matched by ORB features to the Calibration's reference frame, with no chain through earlier frames. Stands, banners and court paint give 600 to 1300 inliers on that Match. A direct match cannot drift, and it works the same from any Main View Play Segment, so one Calibration carries across all of them.
- **The clicked fit stands.** The reference frame maps to the identity and has no lens. Main View clicks are accurate, because the whole court is in shot.
- **Cuts are found to the frame.** Frames between two mapped keyframes are interpolated. Frames beside an unmapped keyframe are matched one by one. A cut away from the court has almost no matches, so it maps to nothing.

With one Calibration on that Match, every Main View frame from 0 to 4600 lands within 3.2 px of the operator's clicks (median 1.4 px). That is the spread of the clicks themselves. Only the 9 frames where a Play Segment runs into a crowd shot are unmapped. Tracking the Match took 24 s instead of 58 s.

## Considered Options

- **Keep line registration and reject fits that move far from the feature estimate.** Rejected. Line verification fails at the right answer, so good frames would still drop out, and the feature estimate alone is already within a pixel.
- **Skip Camera Motion for the Main View and use the clicked fit everywhere.** Rejected. A Main View that drifts or zooms a little would go unnoticed, and cuts inside a Play Segment would get a court mapping.

## Consequences

- A Main View cut shorter than the keyframe stride (15 frames), with live play on both sides, is interpolated through rather than unmapped.
- Main View spans store no line error (`SpanMotion.line_error_ft` is NaN) and no lens.
- A Main View that zooms enough to lose the reference frame's features is unmapped there and needs a re-anchor (a new Calibration), as a lost Sideline View track does.
- `METHOD_VERSION` is 4, so cached Camera Motion rebuilds.
