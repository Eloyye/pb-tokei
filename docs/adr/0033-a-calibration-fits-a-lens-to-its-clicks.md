# A Calibration fits a lens to its clicks

_Extends [ADR 0011](0011-camera-motion-carries-the-lens.md), whose clicked fit had no lens, and [ADR 0026](0026-the-main-view-is-tracked-by-features-against-its-reference-frame.md)._

A Calibration's fit was a plain homography. Broadcast lenses bow the court lines, so correctly placed Landmarks showed errors: on some Sideline View cameras the worst leave-one-out error was 0.8 to 1.3 ft, and over half of the Sideline View frames were flagged at 0.5 ft.

What that error reached depends on the Camera View:

- **Sideline View: the displayed errors only.** Camera Motion registers the reference frame to the painted lines and estimates the lens there (ADR 0011). It ends in the same place whichever fit seeds it, so Player and ball court positions already had the lens. Only frames before tracking, or whose registration fails, used the plain fit.
- **Main View: court positions too.** The clicked fit stands on the reference frame (ADR 0026), with no lens. On a few cameras that put 5% of the area where Players stand 0.3 to 0.4 ft or more off, with every Landmark placed perfectly.

A Calibration therefore fits one radial coefficient (`k1`, the `Lens` of ADR 0011) together with its homography (`fit_landmarks_with_lens`):

- **The lens must earn its place.** `k1` minimises the clicks' squared distance from the fit, in units of a 1.5 px click error, plus `(k1 / 0.05)²`. Four Landmarks fit exactly with any lens, so they get none and the fit is the plain one. With five or six, ordinary click noise barely moves it. There is no switch at a Landmark count.
- **It is the court mapping.** `CourtMapping` uses it for Main View frames and for frames with no Camera Motion. The API sends the lens beside the matrices, and the overlay and Monitor clicks go through it.
- **Landmark errors are measured with it**, including the leave-one-out refits. The 0.5 ft warning stays.
- **Camera Motion still tracks from the plain fit** (`fit_landmarks`). A Sideline View span stores its matrices relative to that fit, and composing with the same fit cancels it out. Changing it would put every cached span off.

## Measurements

Before → after on 193 labelled frames of 39 broadcasts, up to three per video and Camera View. Each cell is the median frame, then the 90th percentile. "Tape" is the 95th percentile distance, in feet, from the painted tape found in the pixels to its court line. "Play area" is the 95th percentile error out to 3 ft beside and 6 ft behind the court, against a two-term lens fitted to that tape. Leave-one-out is the frame's worst Landmark.

| Landmarks | Tape | Play area | Leave-one-out | Frames flagged |
| --- | --- | --- | --- | --- |
| Main View, as labelled | 0.16 / 0.26 → 0.12 / 0.25 | 0.16 / 0.29 → 0.06 / 0.15 | 0.22 / 0.47 → 0.08 / 0.22 | 7% → 1% |
| Main View, 1.5 px clicks | 0.21 / 0.34 → 0.19 / 0.37 | 0.25 / 0.49 → 0.22 / 0.43 | 0.48 / 0.89 → 0.40 / 0.83 | 42% → 32% |
| Sideline View, as labelled | 0.19 / 0.31 → 0.12 / 0.23 | 0.30 / 0.47 → 0.15 / 0.26 | 0.52 / 1.05 → 0.24 / 0.44 | 54% → 5% |
| Sideline View, 1.5 px clicks | 0.24 / 0.35 → 0.19 / 0.30 | 0.39 / 0.52 → 0.25 / 0.45 | 0.62 / 1.06 → 0.44 / 0.69 | 65% → 39% |

The Sideline View rows describe the clicked fit, not tracked positions. The labels were placed with a lens model, so only the tape column is independent of one.

With few Landmarks and 1.5 px clicks, the median tape error is:

| Landmarks placed | 4 | 5 | 6 | 7 | 8 |
| --- | --- | --- | --- | --- | --- |
| Main View | 0.62 → 0.62 | 0.38 → 0.40 | 0.32 → 0.31 | 0.29 → 0.27 | 0.27 → 0.27 |
| Sideline View | 0.95 → 0.95 | 0.51 → 0.46 | 0.37 → 0.27 | 0.30 → 0.23 | 0.30 → 0.22 |

## Considered Options

- **Only measure the displayed errors with a lens.** Smaller, and enough for the Sideline View. Rejected: Main View positions would keep an error that the panel no longer showed.
- **Show the errors against Camera Motion's lens.** Rejected, as in ADR 0011: the errors must appear on every click, before any tracking.
- **A free `k1`.** Rejected. With five Landmarks it raises the median error above the plain fit's in the Main View, 0.37 to 0.44 ft.
- **Two radial terms, as the Landmark model's tape fit has.** Rejected for clicks. With perfect clicks it is a little better (Sideline View tape 0.13 → 0.09 ft). With 2 px clicks the gain is mostly gone, and the API, the overlay and Camera Motion would all need a second lens.

## Consequences

- Saved Calibrations need no change, and cached Camera Motion stays valid. Cached court positions of Player and ball tracking are solved again from their saved detections, with no model run, because Layer 2 keys include `calibration.FIT_VERSION`.
- Click noise now dominates. At 3 px or worse most Calibrations are still flagged, as before.
- A bad click is caught almost as often as before. Among 1 px clicks, one that is 15 px off is flagged 72% of the time in the Main View (was 74%) and 65% in the Sideline View (was 66%). One 30 px off: 94% (was 95%) and 90% (was 93%).
- On the four saved Calibrations of the demo and evaluation Rally Logs, 1 Landmark is flagged instead of 11.
- A tracked Main View frame applies the reference frame's lens to its own image. That is exact for a still camera. For a 5 px drift it is off by 0.4 px (median over the frame) and at most 1.2 px.
- The lens assumes 16:9 footage, as a Calibration doesn't record its video's shape.
