# Score reviewed event ranges in Label ball

Extends [ADR 0023](0023-ball-labels-live-in-their-own-sqlite-file.md) and amends [ADR 0029](0029-record-the-first-bounce-frame-on-the-shot.md).

A contact label tells us when an event happened. It cannot tell us whether the operator checked the surrounding footage. Without that distinction, a detection on an unlabelled frame could be either a false positive or an event nobody checked.

## Decision

In **Label ball**, the operator chooses an inclusive range of absolute frames within one Play Segment. A range can cover part of a Rally, several Rallies or no Rally. The operator checks both contacts and first bounces and explicitly confirms the range. An empty reviewed range is evidence that neither event occurred.

Store ranges and their events in `ball_labels.sqlite` under the converted video's SHA-256. A range records the Camera View, bounds and review state. Ranges for one video cannot overlap. An edit to the bounds or events requires a fresh confirmation. Rebuilding tracks or switching models leaves the review intact.

Record the event kind and timing Certainty even when the time is Unknown. Keep the hitter on the contact and the landing on the bounce. A landing has its own Certainty. A missing bounce label can mean the next player volleyed. An Unknown-time bounce explicitly records that the ball bounced.

## Consequences

- A test video needs no Games, Rallies, Shots or Label Clips. The Rally Log still supplies the video, roster, Play Segments and Calibration.
- Position labels, Keyframe marks and the proposal watch pass cannot establish event coverage. The migration preserves them and starts with no reviewed ranges.
- The default evaluator matches within each reviewed range and resamples whole ranges for its intervals. A detection outside reviewed coverage cannot match a label or count as a false positive.
- Structured Shot Facts remain available in Annotate and through `ball-events eval --source shots`. The two evaluations never combine their ground truth.
