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

## BlurBall

BlurBall is WASB-SBDT's HRNet with a Squeeze-and-Excitation gate in every basic block, trained on table tennis. Its code is vendored (`WasbHRNet(squeeze_excite=True)`) and `--architecture blurball` is ready, with a $1.17 dry-run estimate on the same split. Its weights come only from the authors' Nextcloud share (`cloud.cs.uni-tuebingen.de/index.php/s/6Z8TpM3sXRKHzGC`). On 16 and 17 December 2026, that host timed out from a workstation, from a browser and from Modal, so `ball-labels fetch-base blurball` could not copy them. With a copy downloaded by hand, run `ball-labels fetch-base blurball --file <path>`, pin the printed sha256 in `ball_architectures.py`, and then run the round.

## Event baseline

### Greater Zion first pass

**Human review is pending.** On 21 December 2026, the private review copy had 326 contacts and 202 first bounces. It preserves 20 existing marks and adds 508 AI-assisted drafts from the footage and hand-labelled positions, without proposals from either ball model. Only two clips were already checked. The other 96 need a person to verify timing and completeness, including possible missing events.

| View | Label Clips | Frames | Contacts | First bounces |
| --- | ---: | ---: | ---: | ---: |
| Main | 63 | 11,414 | 200 | 111 |
| Sideline | 35 | 7,193 | 126 | 91 |

For this **provisional comparison** only, we treated all 98 clips as checked in a disposable copy with zero Games, Rallies and Shots. Both models ran on Modal with their registered thresholds. The evaluator scored the same 63 Main View clips for each model. Sideline View counts toward coverage only. The ranges include short stretches selected around visible events, so precision can change with the amount of event-free footage. The 95% intervals below resample clips and cannot account for errors in the draft labels.

| Model | Frames | Contact precision | Contact recall | Bounce precision | Bounce recall |
| --- | ---: | ---: | ---: | ---: | ---: |
| `wasb-sbdt/pickleball-v1` | ±2 | 28.7% (20.3% to 37.0%) | 14.5% (9.0% to 19.9%) | 100% (3 of 3) | 2.7% (0.0% to 5.8%) |
| `tracknetv3/pickleball-v1` | ±2 | 21.7% (16.4% to 27.1%) | 24.5% (18.9% to 29.4%) | 80% (8 of 10) | 7.2% (2.8% to 11.8%) |
| `wasb-sbdt/pickleball-v1` | ±5 | 30.7% (21.3% to 40.0%) | 15.5% (9.7% to 21.6%) | 100% (3 of 3) | 2.7% (0.0% to 5.8%) |
| `tracknetv3/pickleball-v1` | ±5 | 32.3% (27.4% to 37.8%) | 36.5% (30.6% to 42.0%) | 80% (8 of 10) | 7.2% (2.8% to 11.8%) |

At ±2 frames, WASB missed 171 contacts, including 123 with no nearby track. TrackNetV3 missed 151, including 74 with no nearby track. Both models rarely predicted bounces. A wider window recovered no additional bounces. Keep the proposed targets and default model until a human checks the clips and both models are scored again.

### Record the reviewed baseline

[Label the test video](annotation-ui.md#label-contacts-and-bounces) in Label ball, which shows no proposals there. In **Review events**, watch each full clip for missing events, correct the marks and press **E** only when the clip is complete. Add events-only clips if the reviewed sample falls short of about 300 contacts and 200 first bounces across both views. Keep event thresholds fixed. The current detector scores Main View only. [#306](https://github.com/Eloyye/pb-tokei/issues/306) covers Sideline View rules.

Set `db` to the Rally Log beside the reviewed `ball_labels.sqlite`. After labelling, check Calibration and Player Tracking, then use **Calibrate > Ball** on **Cloud** to cache each model's tracks on Modal. Score the same checked clips with both caches.

```sh
db=databases/evaluation_set_rally_log.duckdb
for model in wasb-sbdt/pickleball-v1 tracknetv3/pickleball-v1; do
	pb-tokei ball-events eval --db "$db" --ball-model "$model"
done
```

The override reads cached tracks without changing the selected model. By default the scorer reads Keyframe marks from Label Clips whose events are checked ([ADR 0030](adr/0030-keyframe-marks-in-checked-label-clips-are-event-ground-truth.md)). It first prints the checked coverage per Camera View. Missing tracking on any Main View Play Segment overlapping a checked Main View clip stops the comparison, so both models score the same footage. Gold Set exclusions still apply.

- **Timing.** At ±2 and ±5 frames, the scorer matches predictions one-to-one within each checked clip. It first maximizes matches and then minimizes total frame error. Predictions outside checked clips are ignored. Use `--tolerance N` to request a single window.
- **Certainty.** A mark on a visible Keyframe is Observed and one on an occluded Keyframe is Inferred. The pooled row counts every unmatched prediction in a checked clip as a false positive, including in clips with no marks. A Certainty row counts the unmatched predictions in clips with a mark of that Certainty, because detections have no Certainty of their own.
- **Misses.** A miss is *untracked* if there is no Layer 2 ball point within two frames, even in the ±5 report. Otherwise it is *rule missed*.
- **Uncertainty.** The 95% percentile intervals resample whole checked clips 2,000 times. Each sample pools counts before division. Samples with no denominator drop out. The report warns below 10 checked clips.
- **Shots.** `--source shots` scores Rally Log Shots instead, one Rally at a time, and adds hitter agreement and landing error. Landing error is the distance in feet to the matched bounce, grouped by the landing's own Certainty. In a partly timed Rally, unmatched predictions count as false positives.

The proposed ±2 targets are 90% precision and recall for contacts and 85% recall for bounces. Revisit them and set a landing error target after both baseline runs. A target also has to hold on a second tournament that neither model trained on.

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

Run `pb-tokei ball-model use wasb-sbdt/tennis` to go back to the tennis checkpoint. Cached ball points are kept per model, so switching never mixes them.
