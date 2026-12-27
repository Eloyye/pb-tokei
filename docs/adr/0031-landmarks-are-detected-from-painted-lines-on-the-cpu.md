# Landmarks are detected from painted lines on the CPU

_Amends [ADR 0019 (Vision Tasks may run on a serverless GPU)](0019-vision-tasks-may-run-on-a-serverless-gpu.md), which planned a `landmarks` Task Kind. Builds on [ADR 0010](0010-painted-lines-outrank-clicks-in-camera-motion.md) and [ADR 0011](0011-camera-motion-carries-the-lens.md)._

_Partly superseded by [ADR 0032](0032-landmarks-are-found-by-a-network-and-refitted-to-the-tape.md): a network finds the court, not a search over lines._

Calibrating a Camera View means clicking up to 12 Landmarks, and the operator does it again for every new camera angle. Most Landmarks sit where painted court lines cross, and Camera Motion already registers frames to those lines. It needs a starting guess, though, and a Calibration is that guess.

**Auto-detect** finds the court on one frame with no guess and fills the remaining Landmarks of the Calibration in effect. The operator then drags any that look off (`pb_tokei.landmark_detection`, `POST …/calibrations/{view}/detect-landmarks`).

## Decisions

- **A line fit, not a neural Vision Task.** White ridges are traced into straight lines. Every homography putting two of them across the court and two along it is scored by how much ridge it explains on all eight court lines, less the court line it puts on bare court. The best few go through Camera Motion's line registration, and the winner gets a lens. There is no labelled Landmark data to train on, the line registration already exists, and the fit runs in about 0.4 s for a 1080p frame on the CPU. Nothing is uploaded and nothing waits for a GPU, so no `landmarks` Task Kind exists.
- **Each Landmark is where its own two lines cross.** A placed Landmark is the crossing of straight lines fitted to its two court lines' ridges near it, not where the court fit puts it. A Calibration's leave-one-out error then still measures each Landmark against the others, as it does for clicks. A Landmark whose lines aren't seen near it (a Player standing on it) is not placed. If the fit puts it inside the frame, the panel says "click on video" and rings where it is expected. If the fit puts it outside the frame, it is marked not visible.
- **Turned or not, never mirrored.** The court looks the same turned 180°, and a camera never mirrors it, so the fit and its turn are the only orientations. Clicks on the frame decide first, then the nearest other Calibration of the view. Without either, the Main View has the near baseline lower in the image and the Sideline View camera stands on the left sideline.
- **A court fills the frame.** A fit covering under a tenth of the frame is no court. A scorebug's white border passed for one on replay frames.
- **Fill only empty Landmarks, and place them directly.** Clicks and not-visible marks stay as the operator left them, and hints from this frame seed the search. Detected points are saved as placed on the current frame, like clicks, with no accept step. One undo icon puts the Calibration back. With no Calibration of the view, one is made as `N` makes it.

## Considered Options

- **A court keypoint model as a cloud Vision Task:** rejected for now. It needs labelled frames and a GPU round trip for a job the painted lines already answer.
- **Placing Landmarks where the court fit puts them:** rejected. Every Landmark would agree with the fit by construction, so leave-one-out errors would say nothing.
- **Showing proposals to accept one by one:** rejected. Most proposals are right, so accepting each costs more clicks than dragging the few that are off.

## Consequences

- On synthetic broadcasts the worst placed Landmark is within 0.08 ft for the Main View and Sideline View, with lens distortion, a kitchen logo and lookalike lines.
- Clutter lying almost on a court line at a shallow angle can pull a Landmark 0.5 to 1.3 ft. The leave-one-out error flags it, and the operator drags it.
- Nothing is learned from the operator's corrections. A keypoint model trained on saved Calibrations would supersede this ADR.
