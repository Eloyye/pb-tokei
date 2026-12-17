# Choosing the pickleball ball model

`wasb-sbdt/pickleball-v1` replaces the tennis checkpoint as the default ball model. It is the tennis checkpoint fine-tuned on pickleball Label Clips. On the held-out PPA Greater Zion Cup 2026 broadcast at 60 fps, it plus tracking scores 80.9% F1 against 67.7% for the tennis checkpoint. Both run the same network, so the switch costs nothing extra.

This doc covers WASB-SBDT only. BlurBall and TrackNetV3, the other candidates in #250, are not trained yet. They will be registered as new versions beside this one, so the choice can change without breaking cached ball points.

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

## Limits

- Both rounds picked 0.30, the lowest threshold tried, for both checkpoints. A lower threshold might score better. Extend `THRESHOLDS` downward in the next round.
- Brisbane validation F1 jumped between epochs (80.7% to 86.2%) with no trend. Ten clips decide the epoch, so the pick is noisy.
- The test set is one broadcast. Its labels were made without model proposals ([#327](https://github.com/Eloyye/pb-tokei/issues/327)). Brisbane's labels were made with tennis proposals available.
- On 16 December 2026, hidden-but-in-play frames on Greater Zion, Worlds and Brisbane were relabelled from absent to occluded. Scores from before then are not comparable.

## Weights and licence

WASB-SBDT's code is MIT ([ADR 0022](adr/0022-the-ball-model-may-be-mit.md)). Its tennis checkpoint states no licence, and v1 is fine-tuned from it. v1 therefore stays in private R2 and is never distributed ([ADR 0028](adr/0028-ball-model-versions-are-pinned-in-a-registry-and-served-from-private-r2.md)).

| Model ID | Source | sha256 | Threshold |
| --- | --- | --- | ---: |
| `wasb-sbdt/pickleball-v1` (default) | private R2 `ball-training/ff353907…/weights.pth` | `ff353907cc5b78ae9114795907dae44e01ed9a1b3f31ab4c737a1de8724de759` | 0.30 |
| `wasb-sbdt/tennis` | WASB-SBDT MODEL_ZOO.md, Google Drive | `9d391239ab10c733f8e5bfadf16ab72838e7a8ebc88e8ae2038501c03d42b4bb` | 0.50 |

Run `pb-tokei ball-model use wasb-sbdt/tennis` to go back to the tennis checkpoint. Cached ball points are kept per model, so switching never mixes them.
