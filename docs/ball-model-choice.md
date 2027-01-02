# Choosing the pickleball ball model

`wasb-sbdt/pickleball-v1` replaces the tennis checkpoint as the default ball model. It is the tennis checkpoint fine-tuned on pickleball Label Clips. On the held-out PPA Greater Zion Cup 2026 broadcast at 60 fps, it plus tracking scores 80.9% F1 against 67.7% for the tennis checkpoint. Both run the same network, so the switch costs nothing extra.

#250 named two more candidates. TrackNetV3, fine-tuned from its badminton checkpoint, matches v1 plus tracking: 82.2% against 80.9% on the same test clips, within noise. Its detector alone is much better, and the model costs less than half as much GPU time per frame. It is registered as `tracknetv3/pickleball-v1`, and v1 stays the default for now ([TrackNetV3](#tracknetv3-against-v1)). BlurBall was not trained, because its weights could not be downloaded ([BlurBall](#blurball)).

## Test scores at 60 fps

Scores count a detection as a hit within four pixels at 512 × 288, scaled to the source frame. Occluded frames are skipped. The 95% intervals resample whole test clips 2,000 times. Each checkpoint runs at the threshold its validation picked. "Raw" is the detector alone. "Tracked" adds Layer 2, which is what the app shows.

| View | Frames | Tennis raw F1 | v1 raw F1 | Tennis tracked F1 | v1 tracked F1 | v1 tracked precision | v1 tracked recall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Main | 3,174 | 66.5% (61.2–71.6) | 54.5% (42.7–67.0) | 71.1% (64.7–77.3) | 76.0% (68.4–82.6) | 99.8% | 61.4% |
| Sideline | 1,948 | 60.2% (43.0–72.3) | 75.0% (63.5–82.8) | 62.5% (42.5–75.6) | 86.9% (74.2–93.9) | 91.5% | 82.8% |
| Both | 5,122 | 64.0% (57.3–69.8) | 62.6% (51.5–72.5) | 67.7% (60.0–74.3) | 80.9% (73.2–86.6) | 95.6% | 70.1% |

At WASB-SBDT's own threshold of 0.5, the tennis checkpoint scores 62.1% tracked F1 on both views.

The tracked gain is clear on Sideline and on both views together. On Main, the intervals overlap. The v1 detector alone does worse on Main. Its raw precision drops from 96.8% to 55.0%: 1,237 of its 2,751 Main detections miss the ball. Tracking removes nearly all of them. Where these false detections sit was not diagnosed. The scoreboard's serve dot caused a similar collapse on APP Arizona ([diagnosis](ball-arizona-diagnosis.md)), so check that first.

## Test scores at 30 fps

These scores use windows built from every second frame, as a 30 fps broadcast would deliver. Training used every frame. Layer 2's thresholds are tuned for 60 fps, so read the raw scores first.

| View | Tennis raw F1 | v1 raw F1 | Tennis tracked F1 | v1 tracked F1 |
| --- | ---: | ---: | ---: | ---: |
| Main | 68.3% | 50.4% | 70.9% | 73.6% |
| Sideline | 61.3% | 59.4% | 63.7% | 68.5% |
| Both | 65.5% (58.5–71.5) | 54.0% (43.4–63.8) | 68.2% (60.5–74.3) | 71.3% (62.4–79.0) |

At 30 fps, v1's tracked gain is within noise and its raw F1 is lower. Fine-tuning on 60 fps windows did not carry over to 30 fps.

## Cost

Both checkpoints run WASB-SBDT's HRNet on three 512 × 288 frames. The model alone took 0.0079 GPU-seconds per frame on an L4 in the training round. A full `ball` Vision Task, video decode included, measured 0.0141 s per frame in [the ball cost measurement](cloud-gpu.md#ball-cost). `FIXED_GPU_SECONDS_PER_FRAME` keeps 0.014 s for `ball`.

## How v1 was trained and picked

[The round command](cloud-gpu.md#train-the-ball-detector) read `ball_training.duckdb` and `evaluation_set_rally_log.duckdb`, which share `ball_labels.sqlite`.

| Split | Tournaments | Clips | Main frames | Sideline frames |
| --- | --- | ---: | ---: | ---: |
| Train | PPA Worlds, Hang Seng Bank Hong Kong Slam, APP Arizona Open, MLP Orlando Group Play | 194 | 7,034 | 5,535 |
| Validation | PPA Brisbane Australia 2026 | 10 | 1,720 | 2,031 |
| Test | PPA Greater Zion Cup 2026 | 20 | 3,174 | 1,948 |

The round started from the tennis checkpoint. It ran on one Modal NVIDIA L4 with AdamW at 0.0001, eight three-frame windows per batch, a Gaussian target with 1.5-pixel standard deviation, positive loss weight 2, and seed 294. After each of up to eight epochs, it scored Brisbane at thresholds from 0.30 to 0.70. It kept epoch 1 at threshold 0.30, with 86.2% raw F1 on Brisbane. The tennis checkpoint's best Brisbane threshold was also 0.30, at 78.1%. Greater Zion was scored once, after the pick. The round took 1,865 GPU-seconds, about $0.41.

An earlier round validated on a hash sample of clips from the training broadcasts. The fine-tuned checkpoint scored 99.6% on that sample, so the sample could not tell epochs apart on new footage. `--val-tournament` replaced it. We saw that round's test scores before rerunning, so we fixed the rule first: ship whatever the Brisbane-validated round picks. Its private report is under `ball-training/3437ca362aff8113bc150d6ce331fe1ce32aba52f5a60e3412444f65dc8e48c3/`.

## TrackNetV3 against v1

[The round command](cloud-gpu.md#train-the-ball-detector) with `--architecture tracknetv3` fine-tuned TrackNetV3's badminton checkpoint on v1's split: the same 194 training clips, Brisbane validation and Greater Zion test. In the same job, it scored the shipped `wasb-sbdt/pickleball-v1` at its registered 0.30 threshold on the same test clips. Those v1 scores match the tables above exactly. "Difference" is TrackNetV3 minus v1, with a 95% interval that resamples whole test clips 2,000 times, the same clips for both. An interval that includes 0 is within noise.

### 60 fps

| View | Frames | v1 raw F1 | TrackNetV3 raw F1 | v1 tracked F1 | TrackNetV3 tracked F1 | TrackNetV3 tracked precision | TrackNetV3 tracked recall | Tracked difference |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Main | 3,174 | 54.5% (42.7–67.0) | 78.1% (72.1–82.9) | 76.0% (68.4–82.6) | 79.5% (73.5–84.2) | 92.0% | 70.0% | +3.5 (−5.0 to +12.1) |
| Sideline | 1,948 | 75.0% (63.5–82.8) | 84.7% (75.7–90.7) | 86.9% (74.2–93.9) | 86.0% (77.6–91.9) | 93.1% | 79.9% | −0.9 (−4.7 to +4.6) |
| Both | 5,122 | 62.6% (51.5–72.5) | 80.9% (75.4–85.3) | 80.9% (73.2–86.6) | 82.2% (77.0–86.4) | 92.5% | 74.0% | +1.4 (−4.0 to +7.6) |

The tracked scores are the same within noise on every view. The detector alone is better beyond noise: +18.2 points raw F1 on both views (+8.5 to +28.6), +23.6 on Main and +9.8 on Sideline. TrackNetV3 does not have v1's Main collapse, so tracking has less to clean up. Tracked precision on Main falls from 99.8% to 92.0%, and recall rises from 61.4% to 70.0%.

The badminton checkpoint before fine-tuning scores 51.5% tracked F1 on both views at its validation threshold of 0.20, and 47.8% at upstream's 0.5.

### 30 fps

| View | v1 raw F1 | TrackNetV3 raw F1 | v1 tracked F1 | TrackNetV3 tracked F1 | Tracked difference |
| --- | ---: | ---: | ---: | ---: | ---: |
| Main | 50.4% | 74.3% | 73.6% | 76.7% | +3.1 (−7.0 to +14.7) |
| Sideline | 59.4% | 72.6% | 68.5% | 72.8% | +4.4 (−5.7 to +13.1) |
| Both | 54.0% (43.4–63.8) | 73.7% (66.9–79.2) | 71.3% (62.4–79.0) | 75.2% (68.4–80.5) | +3.8 (−3.8 to +11.5) |

At 30 fps, TrackNetV3's tracked gain is again within noise, and its raw gain of +19.6 points (+9.6 to +29.6) is beyond it.

### TrackNetV3's own rectifier

TrackNetV3 ships a second network, InpaintNet, that fills gaps in the detector's trajectory. The round ran the published badminton rectifier, unchanged, on the fine-tuned detector's points. It scored 76.4% F1 on both views at 60 fps (precision 76.8%, recall 76.0%), and 69.5% at 30 fps. That is below the detector alone, so the rectifier is not used. Layer 2 does the same job better here.

### Cost

On the round's L4, the fine-tuned TrackNetV3 took 0.0036 GPU-seconds per frame, from preprocessed windows to heatmap peaks. v1 took 0.0081 in the same job, close to the earlier 0.0079. TrackNetV3 has 1.5 times v1's arithmetic per frame (28.5 against 18.8 GFLOP at 512 × 288). It is likely faster because its wide convolutions use the GPU better than HRNet's narrow full-resolution branches. This was not profiled.

The full `ball` Vision Task has been measured once, with `pb-tokei cloud ball-check` on 17 December 2026. On one 665-frame Greater Zion Main View rally on an L4, TrackNetV3 took 9.0 GPU-seconds (0.0135 a frame) and v1 took 10.6 (0.0160 a frame). One range is not enough to change the cost estimate. The task decodes each Play Segment once, as v1 does. It also keeps each warped frame in a temporary file (0.44 MB a frame) and takes the segment's background from 64 of them. `FIXED_GPU_SECONDS_PER_FRAME` keeps v1's 0.014 s while v1 is the default.

### Decision

Our rule registers a candidate that beats v1's tracked F1 beyond the interval, or matches it at lower GPU cost. TrackNetV3 matches v1 and costs less per frame, so it is registered as `tracknetv3/pickleball-v1` at its validated threshold of 0.25. Run `pb-tokei ball-model use tracknetv3/pickleball-v1` to try it. Making it the default is a separate choice: its tracked score equals v1's, and its Main precision is lower.

### How it was trained

The round started from TrackNetV3's published `TrackNet_best.pt` (`seq_len` 8, `bg_mode='concat'`). Each window holds 8 frames, after a background that is the per-pixel median of up to 64 frames spread evenly from the Label Clip's first frame to its last, as the `ball` Task Kind takes a Play Segment's. Frames are scaled to 512 × 288 as for WASB-SBDT, as RGB in [0, 1]. Windows do not overlap. Upstream's default averages 8 overlapping windows per frame, which costs 8 times more.

The training settings matched v1's: AdamW at 0.0001, a Gaussian target with 1.5-pixel standard deviation, positive loss weight 2, seed 294, and up to eight epochs. A batch held 3 windows (24 frames) where v1's held 8 windows of 3. The loss is ours, not upstream's focal-style WBCE. Validation scored thresholds from 0.05 to 0.70.

Brisbane raw F1 rose unevenly, from 87.9% after epoch 1 to 89.3% after epoch 8. The round kept epoch 8, the last, at threshold 0.25. The badminton checkpoint scored 80.8% on Brisbane. Greater Zion was scored once, after the pick. The round took 1,181 GPU-seconds, about $0.26. Its private report is under `ball-training/09726938eac794f39eff5842f02033ad4809dbf9ff52ca344fffaa5b95c6a88a/`.

An earlier round (`ball-training/94eea4a0…/`) sampled the background from only the first 64 frames of any clip under 128 frames, because of a bug. It scored 81.0% tracked F1 on both views, kept threshold 0.35, and was never shipped. This round, with the fix and otherwise identical settings, replaced it before merge.

## TrackNetV3 v2

`tracknetv3/pickleball-v2` retrains v1's architecture on the same split with `--loss wbce --sigma 2.5 --augment --lr-schedule cosine --epochs 12`. The round kept epoch 6 at threshold 0.20 and took 1,842 GPU-seconds, about $0.41. Its private report is under `ball-training/ff76ca2c16a9d1b5408d57adce268d1d2b8966c669c12ea74d283da352a969e8/`.

Ball tracking now reads each frame's five highest heatmap peaks, not only the detection, and places each peak to a fraction of a pixel. Both changes apply to every model. Tracked F1 on Greater Zion at 60 fps:

| Model | View | Detections only | Five peaks | Five sub-pixel peaks |
| --- | --- | ---: | ---: | ---: |
| TrackNetV3 v1 | Main | 79.5% | 80.1% | 80.9% |
| TrackNetV3 v1 | Sideline | 86.0% | 86.7% | 87.3% |
| TrackNetV3 v1 | Both | 82.2% | 82.9% | 83.6% |
| TrackNetV3 v2 | Main | 80.6% | 81.7% | 82.6% |
| TrackNetV3 v2 | Sideline | 87.9% | 88.7% | 89.1% |
| TrackNetV3 v2 | Both | 83.7% | 84.6% | 85.3% |

### Sub-pixel peaks

A peak's position is the weighted mean of the pixels within 4 px that are at least half as high as the peak. Its confidence is still the highest pixel's, so detections and thresholds don't change. We compared centroids and quadratic fits on the 21 validation clips and then checked this one on Greater Zion. The better methods were within 0.01 px of each other, so we kept a simple one.

| Model | Clips | Mean error, whole pixels | Mean error, sub-pixel | Jitter, whole pixels | Jitter, sub-pixel |
| --- | --- | ---: | ---: | ---: | ---: |
| TrackNetV3 v1 | Validation | 0.74 px | 0.56 px | 1.41 px | 0.88 px |
| TrackNetV3 v1 | Greater Zion | 1.05 px | 0.94 px | 1.00 px | 0.56 px |
| TrackNetV3 v2 | Validation | 0.91 px | 0.71 px | 1.41 px | 0.89 px |
| TrackNetV3 v2 | Greater Zion | 1.14 px | 0.93 px | 1.41 px | 0.57 px |

Pixels are those of the 512 × 288 input. Errors cover detections within 4 px of a visible label. Jitter is the median second difference over three consecutive hits. The labels' own jitter is 0.2 px on Greater Zion.

### Effect on ball events

Event rules read sharp turns, so jitter becomes false contacts. These scores use the 12 Main View test clips with full ball labels (59 contacts and 30 first bounces), at ±5 frames. That is too few to rank the two models:

| Ball positions | Contact recall | Contact precision | Contact F1 | False contacts per minute | Bounce F1 |
| --- | ---: | ---: | ---: | ---: | ---: |
| TrackNetV3 v1, five peaks | 52.5% | 47.7% | 50.0% | 39 | 64.0% |
| TrackNetV3 v1, five sub-pixel peaks | 54.2% | 57.1% | 55.7% | 27 | 62.5% |
| TrackNetV3 v2, five peaks | 61.0% | 39.1% | 47.7% | 64 | 62.1% |
| TrackNetV3 v2, five sub-pixel peaks | 61.0% | 50.0% | 55.0% | 41 | 69.2% |
| Labels | 79.7% | 81.0% | 80.3% | 12 | 90.0% |
| Labels rounded to whole pixels | 81.4% | 66.7% | 73.3% | 27 | 88.5% |
| Labels with 0.5 px of noise | 83.1% | 48.5% | 61.3% | 59 | 79.4% |
| Labels with 1 px of noise | 83.1% | 33.3% | 47.6% | 111 | 54.3% |

Noise is the standard deviation on each axis. At ±2 frames the gain is smaller: contact F1 goes from 38.7% to 40.0% for v1 and from 35.8% to 36.6% for v2.

### Effect of repeated frames

Some converted footage holds fewer than 60 pictures a second and repeats frames to fill the gap. PPA Brisbane repeats one frame in six and Hong Kong more than half. Event rules read a repeat as the ball stopping, so they now leave repeats out and measure motion between real pictures. `repeated_frames.py` finds them from the pixels, because a 60 fps download can already contain them.

Greater Zion has none, so its scores don't change. To measure the effect, we held frames in the labels of the same 12 clips as 50 and 25 fps footage would, at ±5 frames:

| Labels held as | Repeats | Contact F1 | False contacts per minute | Bounce F1 |
| --- | --- | ---: | ---: | ---: |
| 60 fps | none | 80.3% | 12 | 90.0% |
| 50 fps | counted as motion | 36.1% | 154 | 70.2% |
| 50 fps | left out | 71.2% | 29 | 84.2% |
| 25 fps | counted as motion | 34.7% | 160 | 75.0% |
| 25 fps | left out | 78.9% | 8 | 83.0% |

This uses exact ball positions. Tracks from a ball model on padded footage haven't been scored. Ball tracking still reads every frame. Ball Flights skip the repeated ones.

### Volleys read as bounces

A near player at the kitchen line stands in front of the far court in the image, so their volley projects to a point on the far floor. The rules took five such volleys on PPA Brisbane for bounces. A ball that really lands on the far court is moving away from the camera, so it rises in the image faster than it fell. Where a ball overlaps a player, a far bounce now has to do that (`BOUNCE_FAR_OVERLAP_MIN_REBOUND_RATIO`).

The rule was set on Brisbane's 7 Main View clips (27 contacts and 18 first bounces), where any ratio from 1.0 to 1.5 scores the same. Greater Zion was scored once afterwards. F1 at ±5 frames:

| Ball positions | Contacts before | Contacts after | Bounces before | Bounces after |
| --- | ---: | ---: | ---: | ---: |
| Brisbane labels | 67.9% | 73.7% | 80.0% | 88.2% |
| Greater Zion labels, 12 clips | 80.3% | 81.4% | 90.0% | 88.1% |
| Greater Zion, `tracknetv3/pickleball-v1`, 63 clips | 48.2% | 49.1% | 59.3% | 57.8% |
| Greater Zion, `tracknetv3/pickleball-v2`, 63 clips | 44.6% | 45.7% | 59.5% | 58.6% |

Brisbane's gain is measured on the clips the rule was set on. On Greater Zion the changes are small and go both ways. The rule costs some real bounces that rise slowly beside a player. The other tables on this page were measured before it.

### Comparing v1 and v2

v2 is registered so it can be compared end to end. On all 63 checked Main View clips, it does not clearly beat v1: contact F1 is lower, bounce F1 is about the same, and the intervals overlap ([scores](#scores-after-re-tracking)). The default model, `wasb-sbdt/pickleball-v1`, does not change.

### Overlapping windows

v2 reads separate windows of 8 frames, so a window that loses the ball loses it for 8 frames at once. On a PPA Daytona Beach match, 12 of the 13 starts and ends of the lost stretches we checked fell on a window's edge. `tracknetv3/pickleball-v2-overlap` runs v2's weights on a window from every frame and takes the mean of each frame's heatmaps.

Ball tracking also changed for every model. When the ball is hidden, a model makes weak guesses at caps, shoes and hands. A track in which no detection reaches 0.5 (`MIN_TRACK_CONFIDENCE`) is now dropped, which leaves a gap.

Tracked F1 at 60 fps:

| Windows | Weak tracks | Brisbane, 10 clips | Daytona, 180 frames labelled by hand |
| --- | --- | ---: | ---: |
| Separate (v2) | kept | 92.0% | 86.4% |
| Overlapping | kept | 94.0% | |
| Overlapping | dropped | 94.1% | 93.9% |

On Brisbane the gain's 95% interval is about 1 to 3 points, and 9 of 10 clips improve. v2 wasn't trained on Brisbane, but its epoch and threshold were picked there. So were the plain mean, over TrackNetV3's own weighting, and the 0.5 cutoff. Greater Zion hasn't been scored.

The event model (`ball-events/pickleball-v1`) keeps its F1 on the new tracks: 96.1% before and 96.0% after for contacts and bounces together, at ±5 frames on 18 clips from both tournaments. It was trained on those clips with the old tracks, so read only the difference. Contacts drawn more than 40 px from their label, on the 512 × 288 input, fall from 5 to 1.

It takes about 3.5 times v2's GPU time ([ball cost](cloud-gpu.md#ball-cost)).

### Weak detections between tracks

Near a hit the model often sees the ball but is unsure of it, so tracks used to stop there. Ball tracking now fills a gap between two tracks with a stretch of weak detections, for every model, when the ball could have flown that way: no step along the stretch, or across the gaps on either side, is faster than `WEAK_STRETCH_MAX_STEP`, and it carries straight on from at least one of the two tracks (`WEAK_STRETCH_MAX_JOIN_STEP`). Guesses on shoes, caps and paddles usually need a much faster jump. A stretch with no track on one side is left out.

Tracked F1 for `tracknetv3/pickleball-v2-overlap` at 60 fps:

| Labels | Before | After | Right frames | Wrong frames |
| --- | ---: | ---: | ---: | ---: |
| Brisbane, Main View | 93.8% | 94.6% | +27 | +4 |
| Brisbane, Sideline View | 94.4% | 94.4% | 0 | 0 |
| 30 clips around near-court hits (drafted labels) | 80.9% | 82.5% | +39 | +6 |

The two limits were set on these labels, so read the gain as a best case. Values from 0.012 to 0.03 for the first and 0.005 to 0.02 for the second all gain. Greater Zion hasn't been scored.

The event rules find more real events on the longer tracks and also make more false ones. On the checked Main View clips tracked with this model, leaving out Greater Zion, contact F1 stays level (55.9% to 55.8%) and bounce F1 goes from 63.9% to 65.3%, at ±5 frames. The event model's scores are [below](#v3-more-near-court-hits).

### Choosing between the ball and a paddle

Near a hit the model often marks both the ball and the paddle or hand beside it, about equally sure of each. Ball tracking used to take the surest peak on each frame, so the track hopped to the paddle and back. It now weighs whole paths through all the peaks (`src/pb_tokei/ball_candidate_path.py`), for every model. A path gains by using sure peaks and pays for changing speed or direction, up to a fixed cost that one real turn can afford. A peak the track already uses gets a head start. Among peaks that lie along the chosen path, the surest wins, because footage with repeated frames leaves faint echoes ahead of and behind the ball.

Measured on 31 December 2026 with `tracknetv3/pickleball-v3-overlap` on 247 Play Segments from 9 tournaments. It counts only positions set by hand, within 25 px in a 1920 px frame. Positions drawn between keyframes are up to 40 px off on fast balls.

| Frames that show the ball | Right before | Right after | Wrong or lost |
| --- | ---: | ---: | ---: |
| Within 6 frames of a marked contact (2,244) | 91.3% | 93.0% | 195 to 158 |
| All others (8,404) | 96.1% | 96.7% | 329 to 279 |

Wrong or lost frames fell 17%, with a 90% interval of 11% to 23% from resampling Play Segments. The model trained on many of these clips, and the last adjustments were made on all of them, so read this as a best case. Settings picked on either half of the tournaments also improved the other half. The gain comes mainly from Hong Kong, Daytona Beach, Nationals and Worlds. MLP Austin lost 2 frames.

On 40 unlabelled frames where the old and new tracks disagree, compared without knowing which was which, the new spot was better on 20, the old on 8, and 12 were unclear. After that, a very sure peak the track already uses (`SURE_CONFIDENCE`) was given a bigger head start.

Of the 56 marked contacts where at least half the labelled frames around the hit were wrong, 13 got better, and 4 others became that bad. In most of the rest the model barely saw the ball, so choosing between its peaks can't help. The event model [gains when retrained on the new tracks](#event-model-retrained-on-the-chosen-paths). Greater Zion hasn't been scored.

### v3: more near-court hits

`tracknetv3/pickleball-v3-overlap` is v2's recipe trained again with 30 more Label Clips around near-court hits, from 7 tournaments. The labels are drafts, not checked frame by frame. Its round picked epoch 9 and threshold 0.25 on Brisbane.

Tracked F1 at 60 fps:

| Model | Ball tracking | Brisbane, 10 clips | The 30 clips |
| --- | --- | ---: | ---: |
| v2-overlap | before weak stretches | 94.1% | 80.9% |
| v3-overlap | before weak stretches | 94.1% | 89.4% |
| v2-overlap | now | 94.5% | 82.5% |
| v3-overlap | now | 94.9% | 90.4% |

v3 trained on the 30 clips, so its scores there are too high. On Brisbane the gain over the first row has a 95% interval of 0 to 1.6 points. Around Brisbane's 10 near-court hits it isn't better: 186 of 218 frames right against 179, but 35 wrong against 21. A second round that weighted the loss 3 times around marked hits and bounces did no better, so it isn't registered. Greater Zion hasn't been scored.

The event model (`ball-events/pickleball-v1`) on one PPA Daytona Beach match, 42 checked clips, at ±5 frames. False events count only from a rally's first marked event to its last:

| Tracks | Contact F1 | Bounce F1 | False bounces outside rallies |
| --- | ---: | ---: | ---: |
| v2-overlap, before weak stretches | 94.4% | 96.1% | 20 |
| v2-overlap, now | 93.7% | 95.4% | 22 |
| v3-overlap, now | 95.6% | 92.7% | 29 |

v3 finds 3 more of the 135 contacts and 3 fewer of the 78 bounces. The event model learned from older tracks, some of them of this match, and v3's ball model trained on clips of it too. So the event model was [retrained on v3's tracks](#event-model-retrained-on-v3s-tracks). Most false bounces outside rallies are where a player seems to bounce the ball before a serve.

#### Event model retrained on v3's tracks

Trained on 30 December 2026 on 332 checked clips from 9 tournaments (`ball-events/pickleball-v1` had 264). It is registered as `ball-events/pickleball-v2`, which [`pickleball-v3`](#event-model-retrained-on-the-chosen-paths) has since replaced in the app. Each tournament is scored by networks that never trained on its events, on the 242 clips both rounds share, at ±5 frames, counting false events everywhere in a clip:

| Event model and tracks | Contact F1 | Bounce F1 |
| --- | ---: | ---: |
| `pickleball-v1`, on v2 tracks | 86.2% (379 of 424, 76 false) | 87.2% (242 of 280, 33 false) |
| Retrained, on v3-overlap tracks | 89.0% (384 of 424, 55 false) | 89.5% (265 of 280, 47 false) |
| Change, 95% interval | +0.6 to +5.0 | -0.6 to +5.2 |

- The gain can't be split between the better tracks and the 68 extra clips.
- v3's ball model trained on footage from some of these tournaments. On Brisbane, which it never saw, contacts went from 96.1% to 96.8% and bounces from 95.1% to 92.9% (10 clips, 2 more false bounces).
- On 24 Daytona Beach clips that `pickleball-v1` didn't train on, `pickleball-v1` still scores higher during rallies: 96.2% against 93.2% for contacts, 95.2% against 83.9% for bounces. It did train on 18 other clips of that match, while these networks saw none, so this can't rank them.
- The best threshold over all 332 clips is 0.45 for both, so v2 uses that.

#### Event model retrained on the chosen paths

Trained on 31 December 2026 on the same 332 clips and labels, after ball tracking began [choosing between the ball and a paddle](#choosing-between-the-ball-and-a-paddle). A later change to how far apart two points of a path can be moved 14 frames of the tracks it learned from. It is registered as `ball-events/pickleball-v3`, and the app uses it only on `tracknetv3/pickleball-v3-overlap` tracks. Other ball models keep `pickleball-v1`, which hasn't been scored on the chosen paths. Each tournament is scored by networks that never trained on its events, at ±5 frames and each model's own thresholds:

| Event model and tracks | Contact F1 | Bounce F1 |
| --- | ---: | ---: |
| `pickleball-v2`, before | 89.4% (568 of 631, 71 false) | 87.7% (396 of 422, 85 false) |
| Retrained, on the chosen paths | 91.3% (580 of 631, 59 false) | 89.1% (399 of 422, 75 false) |
| Change, 95% interval | +0.7 to +3.1 | +0.2 to +2.6 |

- `pickleball-v3` uses 0.45 for contacts and 0.50 for bounces, the best over all 332 clips. Leaving out any one tournament also picks 0.50 for bounces. At `pickleball-v2`'s 0.45, bounce F1 is 88.3%, a change of -0.7 to +1.9.
- Counting false events only from a clip's first marked event to its last, contacts go from 92.0% to 93.2%.
- Within 10 frames of a place where the track changed, 7 more contacts are found and 10 fewer are false. Everywhere else it is 5 more and 2 fewer, which retraining alone could cause.
- The interval resamples clips. It doesn't cover the luck of a single training run.
- Contact F1 rises in 6 tournaments and falls in 3: Brisbane (96.8% to 94.5%, 3 more false), Worlds and MLP Austin. Brisbane is the one tournament the ball model never trained on.
- The path choice was adjusted on these tournaments, so read this as a best case. Greater Zion hasn't been scored.

### Telling the ball from a wristband by colour

Near the camera the model often finds the ball but is surer of something white or pale beside it: the server's wristband, a hand, a shoe or the paddle's grip. It reads frames at 512 × 288, where they look much alike. In the footage itself the ball is yellow-green and they aren't. So for every model, ball tracking now reads the colour around each peak from the converted video and raises or lowers the peak's confidence by it before it links a path (`src/pb_tokei/ball_colour.py`). Tracks keep the model's own confidences.

Tracked F1 on 2 January 2027 with `tracknetv3/pickleball-v3-overlap`, within four pixels at 512 × 288:

| Frames that show the ball | Brisbane, before | Brisbane, after | Greater Zion, before | Greater Zion, after |
| --- | ---: | ---: | ---: | ---: |
| All | 94.7% | 96.4% | 89.2% | 91.6% |
| Near a contact | 87.2% | 91.4% | 76.7% | 84.4% |
| Near a bounce | 96.6% | 97.6% | 94.8% | 91.2% |
| Main View, lower half of the frame | 82.4% | 93.0% | 80.3% | 84.9% |
| Main View, closest to the camera | 81.6% | 97.6% | 71.4% | 75.2% |
| Sideline View | 94.9% | 95.7% | 93.3% | 94.1% |

- Greater Zion's gain over all frames has a 95% interval of 0.6 to 4.4 points. Closest to the camera it has only 56 frames, and the interval there is -4.7 to +14.8. Near bounces it is -9.6 to +0.6, so colour may hurt there.
- No setting was chosen on Greater Zion, but it was scored twice. After the first time, the check for a ball of another colour (below) was made stricter because of a made-up test clip. That lowered its F1 from 92.0% to 91.6% and was kept.
- False marks while the ball is hidden fall from 30 to 0 of 134 frames on Brisbane, and from 42 to 2 of 338 on Greater Zion.
- The settings were chosen on Label Clips from eight other tournaments. Their mean F1 goes from 95.7% to 98.3%, but many of those labels are unreviewed drafts. Seven of the eight improve. Worlds goes from 97.6% to 97.3%, because a very fast ball smears into a pale streak.
- The two [retrained models that aren't registered](cloud-gpu.md#train-the-ball-detector) gain about a point on Brisbane. On Greater Zion they stay level overall, at 92.5% and 93.5%, and gain near contacts.
- A Play Segment where three in four sure peaks lack the ball's colour is solved without it, so a white or pink ball isn't thrown away. On the tuning clips this never happens. On Greater Zion it happens in 1 of 20, so the ball's colour may be less clear in that broadcast.
- Training Round scores and Suspect Frames don't use colour.

The app reads the colours once per Play Segment and caches them beside the tracks. In the longest Match so far (75,000 tracked frames) that takes about two and a half minutes, so the Timeline's events use the old tracks until it is done. Without the converted video, tracks are solved as before.

Contacts and bounces, at ±5 frames on tournaments other than Greater Zion:

| Found by | Contact F1, before | Contact F1, after | Bounce F1, before | Bounce F1, after |
| --- | ---: | ---: | ---: | ---: |
| Event rules, 207 Main View clips | 41.8% | 45.9% | 57.6% | 61.4% |
| `ball-events/pickleball-v3`, 346 clips | 96.8% | 96.2% | 95.4% | 94.4% |

The event rules gain from the better tracks. The event model doesn't, as it learned from the old tracks of nearly all these clips. So `pickleball-v3` and earlier event models still read tracks solved without colour, and their cached scores stay valid. An event model [trained from now on](cloud-gpu.md#train-the-event-network) learns from the new tracks and must say so with `reads_coloured_tracks`.

## BlurBall

BlurBall is WASB-SBDT's HRNet with a Squeeze-and-Excitation gate in every basic block, trained on table tennis. Its code is vendored (`WasbHRNet(squeeze_excite=True)`) and `--architecture blurball` is ready, with a $1.17 dry-run estimate on the same split. Its weights come only from the authors' Nextcloud share (`cloud.cs.uni-tuebingen.de/index.php/s/6Z8TpM3sXRKHzGC`). On 16 and 17 December 2026, that host timed out from a workstation, from a browser and from Modal, so `ball-labels fetch-base blurball` could not copy them. With a copy downloaded by hand, run `ball-labels fetch-base blurball --file <path>`, pin the printed sha256 in `ball_architectures.py`, and then run the round.

## Event baseline

### Greater Zion baseline

On 23 December 2026, the operator reviewed and checked all 98 Label Clips on Greater Zion. The marks began as 20 human marks and 508 AI-assisted drafts, then had a second AI pass from the footage before the operator's review. Neither ball model's proposals were used. The review covers 336 contacts and 203 first bounces.

| View | Label Clips | Frames | Contacts | First bounces |
| --- | ---: | ---: | ---: | ---: |
| Main | 63 | 11,414 | 211 | 115 |
| Sideline | 35 | 7,193 | 125 | 88 |

Both models used tracks cached from Modal at their registered thresholds, on a Match with zero Games, Rallies and Shots. The evaluator scored the same 63 Main View clips for each model. Sideline View counts toward coverage only. We chose some short clips because they contained visible events, so precision can change with the amount of event-free footage. Brackets give 95% intervals.

| Model | Window | Contact precision | Contact recall | Bounce precision | Bounce recall |
| --- | ---: | ---: | ---: | ---: | ---: |
| `wasb-sbdt/pickleball-v1` | ±2 | 29.7% (22.4% to 37.3%) | 14.2% (9.5% to 19.1%) | 100% (3 of 3) | 2.6% (0.0% to 5.4%) |
| `tracknetv3/pickleball-v1` | ±2 | 23.0% (18.0% to 28.1%) | 24.6% (19.2% to 29.8%) | 80% (8 of 10) | 7.0% (2.7% to 11.3%) |
| `wasb-sbdt/pickleball-v1` | ±5 | 31.7% (23.6% to 40.4%) | 15.2% (10.0% to 20.8%) | 100% (3 of 3) | 2.6% (0.0% to 5.4%) |
| `tracknetv3/pickleball-v1` | ±5 | 34.1% (29.1% to 39.5%) | 36.5% (30.5% to 42.1%) | 80% (8 of 10) | 7.0% (2.7% to 11.3%) |

At ±2 frames, WASB-SBDT missed 181 of 211 contacts, 133 of them with no nearby track. TrackNetV3 missed 159, 80 of them with no nearby track. Of the bounces, WASB-SBDT missed 112 (55 untracked) and TrackNetV3 missed 107 (29 untracked). So both tracking and the event rules need work.

**Targets stay as proposed:** at ±2 frames, 90% precision and recall for contacts and 85% recall for bounces. Neither model meets them. A target also has to hold on a second tournament that neither model trained on. The default model does not change.

### Scores after re-tracking

On 27 December 2026, we re-tracked all 54 Main View and Sideline View Play Segments of Greater Zion with both TrackNetV3 models. The tracks use five sub-pixel peaks. The 33,319 frames took 754 GPU-seconds for the two models together, about $0.17. The scorer read the same 63 clips and marks as the baseline. "Old tracks" are the baseline's TrackNetV3 v1 detections, scored with the same event rules as the new ones. They score higher here than in the baseline because #381 and #384 changed the event rules after it. `wasb-sbdt/pickleball-v1` was not re-tracked.

| Tracks | Window | Contact precision | Contact recall | Contact F1 | Bounce precision | Bounce recall | Bounce F1 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| TrackNetV3 v1, old tracks | ±2 | 28.0% | 29.9% | 28.9% (23.2% to 34.5%) | 64.6% | 44.3% | 52.6% (42.9% to 61.8%) |
| TrackNetV3 v1, new tracks | ±2 | 36.1% | 31.3% | 33.5% (26.6% to 40.1%) | 74.3% | 47.8% | 58.2% (48.3% to 66.7%) |
| TrackNetV3 v2, new tracks | ±2 | 28.3% | 31.8% | 29.9% (25.0% to 34.6%) | 64.0% | 55.7% | 59.5% (52.8% to 66.0%) |
| TrackNetV3 v1, old tracks | ±5 | 43.6% | 46.4% | 45.0% (38.8% to 50.6%) | 68.4% | 47.0% | 55.7% (47.5% to 64.2%) |
| TrackNetV3 v1, new tracks | ±5 | 51.9% | 45.0% | 48.2% (42.4% to 53.6%) | 75.7% | 48.7% | 59.3% (50.5% to 67.4%) |
| TrackNetV3 v2, new tracks | ±5 | 42.2% | 47.4% | 44.6% (38.9% to 49.7%) | 64.0% | 55.7% | 59.5% (52.8% to 66.0%) |

The new tracks help v1 mostly through precision. At ±5 frames, its false contacts fall from 40 to 28 per minute, while it finds three fewer contacts. v2 raises 43 false contacts per minute and finds five more contacts than v1. The F1 intervals of the two models overlap, so this does not rank them.

At ±5 frames, most missed contacts still come from tracking:

| Tracks | Missed contacts | Untracked | Track broken | Rule missed |
| --- | ---: | ---: | ---: | ---: |
| TrackNetV3 v1, new tracks | 116 of 211 | 64 | 32 | 20 |
| TrackNetV3 v2, new tracks | 111 of 211 | 51 | 27 | 33 |

Neither model meets the targets. Contact and bounce marks on clips outside Greater Zion come next. They would let a Training Round weight the frames around each event, and let us tune event rules without using the test tournament.

### Score reviewed clips

[Label the test video](annotation-ui.md#label-contacts-and-bounces) in Label ball, which shows no proposals there. In **Review events**, watch each full clip for missing events, correct the marks and press **E** only when the clip is complete. Keep event thresholds fixed. The current detector scores Main View only. [#306](https://github.com/Eloyye/pb-tokei/issues/306) covers Sideline View rules.

Set `db` to the Rally Log beside the reviewed `ball_labels.sqlite`. After labelling, check Calibration and Player Tracking, then use **Calibrate > Ball** on **Cloud** to cache each model's tracks on Modal. Score the same checked clips with both caches.

```sh
db=/path/to/reviewed/Greater-Zion-347.duckdb
for model in wasb-sbdt/pickleball-v1 tracknetv3/pickleball-v1; do
	pb-tokei ball-events eval --db "$db" --ball-model "$model"
done
```

The override reads cached tracks without changing the selected model. By default the scorer reads Keyframe marks from Label Clips whose events are checked ([ADR 0030](adr/0030-keyframe-marks-in-checked-label-clips-are-event-ground-truth.md)). It first prints the checked coverage per Camera View. The comparison stops if a checked Main View clip reaches outside the Main View Play Segments, or if a Play Segment overlapping one lacks ball tracking or Player Tracking. Both models therefore score the same footage, and missing Player Tracking cannot count as missed contacts. Gold Set exclusions still apply.

- **Timing.** At ±2 and ±5 frames, the scorer matches predictions one-to-one within each checked clip. It first maximizes matches and then minimizes total frame error. Predictions outside checked clips are ignored. Use `--tolerance N` to request a single window.
- **Certainty.** A mark on a visible Keyframe is Observed and one on an occluded Keyframe is Inferred. The pooled row counts every unmatched prediction in a checked clip as a false positive, including in clips with no marks. A Certainty row counts the unmatched predictions in clips with a mark of that Certainty, because detections have no Certainty of their own.
- **Misses.** A miss is *untracked* if there is no Layer 2 ball point within two frames, even in the ±5 report. It is *track broken* if a point is that close, but the track does not run unbroken for two frames on each side of the mark. Otherwise it is *rule missed*.
- **Uncertainty.** The 95% percentile intervals resample whole checked clips 2,000 times. Each sample pools counts before division. Samples with no denominator drop out. The report warns below 10 checked clips.
- **Shots.** `--source shots` scores Rally Log Shots instead, one Rally at a time, and adds hitter agreement and landing error. Landing error is the distance in feet to the matched bounce, grouped by the landing's own Certainty. In a partly timed Rally, unmatched predictions count as false positives.

No landing error target is set yet: Greater Zion has no Shots to score landings against.

## Limits

- The v1 rounds picked 0.30, the lowest threshold they tried. `THRESHOLDS` now runs from 0.05, and TrackNetV3 picked 0.25, below the old grid. v1 was not retrained over the wider grid.
- TrackNetV3 kept its last epoch, and validation F1 was still rising. A longer round might score better.
- TrackNetV3 took its background from each Label Clip in training. The `ball` Task Kind takes it from each Play Segment, which is usually longer. The test scores use Label Clips.
- v1's Brisbane validation F1 jumped between epochs (80.7% to 86.2%) with no trend. Ten clips decide the epoch, so the pick is noisy.
- The test set is one broadcast. Its labels were made without model proposals ([#327](https://github.com/Eloyye/pb-tokei/issues/327)). Brisbane's labels were made with tennis proposals available.
- On 16 December 2026, hidden-but-in-play frames on Greater Zion, Worlds and Brisbane were relabelled from absent to occluded. Scores from before then are not comparable.

## Weights and licence

WASB-SBDT's code is MIT ([ADR 0022](adr/0022-the-ball-model-may-be-mit.md)). Its tennis checkpoint states no licence, and v1 is fine-tuned from it. v1 therefore stays in private R2 and is never distributed ([ADR 0028](adr/0028-ball-model-versions-are-pinned-in-a-registry-and-served-from-private-r2.md)).

TrackNetV3's MIT licence (qaz812345/TrackNetV3, vendored from commit 6eda442) names "this software, pretrained model checkpoints" explicitly, and its README says the same of the Google Drive weights. The badminton checkpoint's terms would allow publishing a fine-tuned copy. `tracknetv3/pickleball-v1` still stays in private R2 like v1, because the registry serves every model from there.

BlurBall's code (cogsys-tuebingen/blurball, vendored from commit 2f0f549) carries WASB-SBDT's MIT licence. Neither the repository nor its README states terms for the weights on the Nextcloud share. Ask the authors before shipping anything fine-tuned from them.

`ball-labels fetch-base` copies each published starting checkpoint into private R2 under `ball-bases/<sha256>/`, so rounds do not depend on the publisher's host:

| Starting checkpoint | Published at | sha256 |
| --- | --- | --- |
| TrackNetV3 `TrackNet_best.pt` | `TrackNetV3_ckpts.zip`, [Google Drive](https://drive.google.com/file/d/1CfzE87a0f6LhBp0kniSl1-89zaLCZ8cA) | `df867641a02712b021f04548ff4b1208ddfdb47f629ab2094ceb978667e83b1a` |
| TrackNetV3 `InpaintNet_best.pt` | the same zip | `5749b66b8002f3ad9e0af841604004706fc796df30599e6bf01952696009688c` |
| BlurBall | Nextcloud share above | not fetched |

| Model ID | Source | sha256 | Threshold |
| --- | --- | --- | ---: |
| `wasb-sbdt/pickleball-v1` (default) | private R2 `ball-training/ff353907…/weights.pth` | `ff353907cc5b78ae9114795907dae44e01ed9a1b3f31ab4c737a1de8724de759` | 0.30 |
| `wasb-sbdt/tennis` | WASB-SBDT MODEL_ZOO.md, Google Drive | `9d391239ab10c733f8e5bfadf16ab72838e7a8ebc88e8ae2038501c03d42b4bb` | 0.50 |
| `tracknetv3/pickleball-v1` | private R2 `ball-training/09726938…/weights.pth` | `09726938eac794f39eff5842f02033ad4809dbf9ff52ca344fffaa5b95c6a88a` | 0.25 |
| `tracknetv3/pickleball-v2` | private R2 `ball-training/ff76ca2c…/weights.pth` | `ff76ca2c16a9d1b5408d57adce268d1d2b8966c669c12ea74d283da352a969e8` | 0.20 |
| `tracknetv3/pickleball-v2-overlap` | the same file as v2 | the same as v2 | 0.20 |
| `tracknetv3/pickleball-v3-overlap` | private R2 `ball-training/10ef6f20…/weights.pth` | `10ef6f20f05edf1d843d765463ca15bead06ac477b3994bddc4892fd77222665` | 0.25 |

Run `pb-tokei ball-model use wasb-sbdt/tennis` to go back to the tennis checkpoint. Cached ball points are kept per model, so switching never mixes them.
