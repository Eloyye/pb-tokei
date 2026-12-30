# The ball's Flight is fitted between events, from one camera

_Extends [ADR 0012](0012-player-tracking-anchors-cache-and-settled.md) and [ADR 0033](0033-a-calibration-fits-a-lens-to-its-clicks.md)._

The Court shows where the ball is: the court point directly below it, its height, and each contact and bounce. The Calibration alone can't place a ball in the air, because its homography assumes every point is on the ground. The Main View camera on Greater Zion is 11 ft high, 13 ft behind the baseline. From there, a ball 5 ft above the net maps to a point 30 ft past the net.

`ball_flight.py` fits the ball's 3D path in each Play Segment from the 2D track:

- **The Calibration gives the camera.** A homography of a plane, with square pixels and a centred principal point, fixes the focal length and the camera's position. That position and each frame's homography project any 3D point into that frame. The operator clicks nothing new.
- **A Flight runs from one event to the next.** Gravity and a fixed drag bend it. Given its two end points the path is linear, apart from a drag term that is zero at both ends, so the solver can test thousands of candidate Flights in a second.
- **Spin is a small steady push.** Each Flight may bend by a steady acceleration that gravity and drag don't explain, and a large one costs more. Without it, true serves and drives missed their own detections by 6 to 10 px, and the search preferred wrong events.
- **The fit finds the contacts and bounces itself.** A shortest-path search picks the sequence of contacts and bounces, each on the near or far side, whose Flights explain the detections best. It can also leave a stretch unexplained. A contact costs more the further the ball is from a Player's reach.
- **The learned events are evidence, not orders.** Where the event networks have run ([ADR 0035](0035-contacts-and-bounces-are-learned-and-run-on-cloud.md)), an event they saw costs less, one they didn't see costs more, and their doubtful ones count a little. The ball's path can still overrule them. Where they haven't run, the fit works as before.
- **Each picture counts once.** Some 60 fps footage shows 30 pictures a second, each for two frames. A copy says the ball stopped, which was up to 20 px wrong, so detections on repeated frames are left out.
- **An event has a moment, not only a frame.** It is timed to a quarter of a frame, by fitting the Flights on both sides of it together. An event one frame off puts the next Flight several feet off, and the likely error didn't show it.
- **From beside the court, the picture names the hitter.** Partners stand one behind the other in the Sideline View, so the fit confuses them. There, the Player whose box the ball is at makes the contact.
- **Events stay on their own side of the net.** A bounce can't cross the net, and a contact can't be more than 4 ft nearer the net than the feet of the Player nearest it. That reach limit applies only when both of the side's Players are seen, because the one missing may be the one who hit the ball. This is a hard limit, not a cost. When a Player at the Kitchen hides the ball they volley, the ball is often detected on their head. Those detections put the contact on the other Team's side, and there are enough of them to outweigh any cost.
- **Recorded Shots are anchors.** An Observed contact frame, bounce frame or landing on a Shot fixes that event, as a Player anchor fixes a Player. Flights get more accurate as the operator annotates. A recorded hitter also fixes which side the contact is on, and whose reach limits it, when that Player is tracked on the contact's frame.
- **Every frame has a likely error.** It combines the fit's own uncertainty with the share of detections the Flight explains. The Court fades a doubtful ball, draws the error as a circle, and hides the ball when the fit can't support it.

Flights belong to Tracking. They are cached beside the ball tracks and can be rebuilt from them with no model run. Event Processing never reads them, and nothing here writes to the Rally Log ([ADR 0001](0001-rally-log-is-the-seam.md)).

## Measurements

The settings were chosen on synthetic rallies and two Rallies of the demo Match, then frozen. Greater Zion, the held-out test video, was scored after that. It has 63 checked Main View Label Clips, with 211 contacts and 115 bounces.

| Within ±2 frames | Contact precision | Contact recall | Bounce precision | Bounce recall |
| --- | ---: | ---: | ---: | ---: |
| `wasb-sbdt/pickleball-v1`, 2D event rules | 30% | 14% | 100% (3 of 3) | 3% |
| `wasb-sbdt/pickleball-v1`, Flights | 40% | 36% | 59% | 42% |
| `tracknetv3/pickleball-v1`, 2D event rules | 23% | 25% | 80% (8 of 10) | 7% |
| `tracknetv3/pickleball-v1`, Flights | 33% | 39% | 53% | 53% |

At a labelled bounce the ball is on the ground, so the label gives its true court point. Flights show the ball at 56 of 106 labelled bounces with WASB-SBDT, 0.9 ft off at the median and 6.2 ft at the 90th percentile. With TrackNetV3 it is 71 of 106, 1.3 ft and 6.3 ft. The ball is shown on 61% of frames with WASB-SBDT and 74% with TrackNetV3.

There is no ground truth for a ball in the air. On 40 synthetic rallies seen through a real camera, with noise, gaps and decoys, the ground position was 1.2 ft off at the median and 6 ft at the 90th percentile.

The side limit was added later, on 2026-12-29, and measured with `tracknetv3/pickleball-v2`. In the demo Match, contacts with a recorded hitter on the wrong side of the net went from 3 of 20 to none. On Greater Zion, with no recorded Shots, contacts within 2 ft of the net went from 15 to 1. Contact F1 within ±2 frames went from 37.0% to 36.2%, and bounce F1 from 49.2% to 50.7%. The 90th percentile error at a labelled bounce went from 6.9 ft to 5.8 ft.

Later on 2026-12-29 the fit was improved for both views: repeated frames, learned events, spin, part-frame event times and Sideline View hitters. The settings were chosen on the demo Match and the Brisbane and Arizona videos, with event scores from networks that never saw each one's tournament. Greater Zion was used for none of that. It was scored a few times as the work went on, but no setting was chosen on it. Both columns use the same ball tracks and no recorded Shots.

| Greater Zion | Main View, before | Main View, after | Sideline View, before | Sideline View, after |
| --- | ---: | ---: | ---: | ---: |
| In-play frames on a Flight between the right two events (±3 frames) | 35% | 60% | 65% | 85% |
| In-play frames on a wrong Flight | 45% | 28% | 16% | 5% |
| In-play frames with no Flight | 20% | 12% | 19% | 10% |
| Contact F1, ±2 frames | 44% | 64% | 69% | 89% |
| Bounce F1, ±2 frames | 56% | 71% | 66% | 92% |
| Ball shown at a labelled bounce | 79 of 109 | 95 of 109 | 65 of 83 | 78 of 83 |
| Error there, median and 90th percentile | 0.9 ft, 4.4 ft | 0.8 ft, 2.2 ft | 0.5 ft, 1.5 ft | 0.4 ft, 0.9 ft |

Without the event networks, 54% of Main View and 80% of Sideline View in-play frames are on the right Flight.

On synthetic rallies of 30 pictures a second, the ground position is 0.2 ft off at the median and 0.9 ft at the 90th percentile from the Main View, and 0.1 ft and 0.5 ft from the Sideline View. The likely error covers the real one on 98% of frames, up from about 60%. Real footage is worse: its Calibration, detections and Player positions all have errors these rallies don't.

The Sideline View was added on 2026-12-29 with the same solver and settings. Both views were scored on the demo Match, with `tracknetv3/pickleball-v2-overlap` and no recorded Shots. It has 12 checked Sideline View Label Clips and 36 Main View ones. The demo Match helped choose the settings, so read these as a comparison of the two views, not as held-out scores. They are from before the improvements above.

| Demo Match, events within ±2 frames | Main View | Sideline View |
| --- | ---: | ---: |
| Contact precision | 33% (50 of 150) | 59% (23 of 39) |
| Contact recall | 56% (50 of 89) | 50% (23 of 46) |
| Bounce precision | 38% (29 of 77) | 36% (14 of 39) |
| Bounce recall | 57% (29 of 51) | 52% (14 of 27) |
| Ball shown on the labelled bounce's frame | 29 of 51 | 14 of 27 |
| Error there, median and 90th percentile | 1.5 ft, 3.0 ft | 0.75 ft, 1.0 ft |
| Frames with the ball shown | 60% | 49% |

Bounces found and bounces with the ball shown have equal counts by coincidence. In each view, 3 bounces were found without the ball shown on the labelled frame, and at 3 others the ball was shown but no bounce was found within ±2 frames.

From beside the court, depth runs across it, so the error is mostly in `x`. From the Main View it is mostly in `y`.

This accuracy suits Zones and following a Rally. It does not suit line calls.

## Considered Options

- **Project the 2D track to the ground.** Rejected: it is right only at a bounce.
- **Fit Flights between the events the 2D rules find.** Rejected: those rules find 3% of bounces with the default model, and one missed event spoils two Flights.
- **Replace the 2D event rules.** Deferred. Flights score better, but the Timeline, the Monitor and `pb-tokei ball-events eval` still use the 2D rules, so their published baseline stays comparable.
- **Leave spin out.** This was the first choice, because one camera can't separate spin from depth. It cost more than it saved: true Flights fitted badly enough to lose to wrong ones. A larger allowance scored slightly better on the tuning videos, but made the solver lose clear volleys on synthetic rallies.
- **Take the learned events as given.** Rejected: they are sometimes missing, doubled or several frames off, and one wrong event spoils two Flights.
- **Learn 3D positions with a network.** Rejected: there is no 3D ground truth to train on.

## Consequences

- Contact height, ball speed and Volley landings ([#254](https://github.com/Eloyye/pb-tokei/issues/254)) can come from the same Flights. Whether they become Facts on a Shot is still open.
- Don't score Flights against Shots that anchor them. The scores above used no recorded Shots.
- The Sideline View has Flights, but the 2D event rules still skip it until [#306](https://github.com/Eloyye/pb-tokei/issues/306).
- Where a hit is hidden or its spin is strong, its depth can still be a few feet off, and the likely error doesn't always say so.
- Finding contacts and bounces for a Play Segment changes its Flights, so the app asks for them again.
- The likely error can be too low. A false target far from the ball can bend a Flight that still claims to be within 2 ft.
- A poor Calibration moves the camera, and so every Flight. A camera position that can't be real gives no Flights.
