# Contacts and bounces are learned, and found on the cloud

_Extends [ADR 0019](0019-vision-tasks-may-run-on-a-serverless-gpu.md)._

The Timeline marks each contact and bounce. The event rules in `ball_events.py` find them from bends in the ball's track. They run on calibrated Main View Play Segments only, and they miss many hits.

Six networks trained on checked Label Clips now score every frame instead. Three read the ball's path and the people near it. Three also see a small picture around the ball, which shows the paddle or the court under it. The app averages their scores and marks the peaks above a fixed threshold.

- **A new Task Kind, `ball_events`.** It needs more than footage: the ball track and the people, which the app works out from the `ball` and `player_layer1` payloads. The app uploads these to R2 as the task's inputs. The request names what they came from, so a new ball track or a new solver never matches old scores.
- **Cloud only.** The networks run on every frame, and heavy model work on this computer freezes it. The operator starts each run and sees its cost first.
- **The payload is scores, not events.** Thresholds are applied when the Timeline asks.
- **The rules stay.** They still find net crossings, and they still find contacts and bounces on Main View Play Segments the networks haven't scored. The Timeline says how many Play Segments are learned.
- **No Calibration needed.** Everything is in image coordinates, so Sideline View gets events too. A bounce there has no court point.
- **A contact that hides the ball is placed by estimate.** The path before the gap is carried forward, the path after it is carried back, and the contact goes where they agree best (`ball_hidden_path.py`). The Monitor draws that path dashed. It is only for showing: the networks and the Flights still read the track, so it changes no score.
- **Long Play Segments are scored in stretches of 600 frames** with 64 frames of context on either side. The networks normalise over all they are given, and their accuracy was measured on clips of about that length.

## Measurements

Each tournament was scored by networks that never trained on it. An event counts within 5 frames. There are 264 Label Clips from nine tournaments.

| F1 | Learned | Event rules |
| --- | ---: | ---: |
| Contacts, where the rules run | 85.1% | 53.9% |
| Bounces, where the rules run | 76.4% | 66.3% |
| Contacts, all clips | 88.2% | |
| Bounces, all clips | 88.5% | |

The thresholds, 0.45 for contacts and 0.50 for bounces, were chosen on these same scores, so the figures are slightly high. The ball models also learned from some of these videos. Greater Zion, the held-out test video, has not been scored.

### Contacts that hide the ball

We drew the estimated contact and the old one, on the straight line across the gap, on 33 held-out frames where they differed by 18 pixels or more, and picked the one nearer the paddle without knowing which was which. The estimate won 21, the line 7, and 5 were unclear. Four of the line's wins were frames that the estimate now leaves alone. With the ball hidden on purpose for 10 frames around visible hits near the camera, the median error fell from 61 to 15 pixels of a 1920-pixel frame.

Marks on occluded contacts can't judge this. Many were drafted from the old line, and against all marks the two are about even. Gaps of more than 20 frames are not estimated.

## Considered Options

- **Run it with ball tracking, as one task.** Rejected: it also needs the people, and a better event model shouldn't mean tracking the ball again.
- **Solve the ball track on the worker.** Rejected: the solver changes often, and each change would need a deploy.
- **Run the path networks on this computer's CPU.** Rejected for now: the averaged scores need the pictures too, and two kinds of result would be hard to explain.
- **Drop the rules.** Rejected: most Play Segments have no scores yet.

## Consequences

- Until the worker is deployed again, the app refuses every cloud job, as after any change to a Task Kind.
- `ball-events eval` still scores the rules, so its published baseline stays comparable.
- Ball Flights ([ADR 0034](0034-the-ball-flight-is-fitted-between-events-from-one-camera.md)) weigh every contact and bounce the networks may have seen, the doubtful ones too, and can overrule them.
- An event model scores only the tracks of the ball models it suits. `event_model_for` pairs them, so a new event model leaves results on other tracks alone. [Choosing the ball model](../ball-model-choice.md#event-model-retrained-on-the-chosen-paths) has the scores of `pickleball-v3`.
