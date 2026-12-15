# Blanking the scoreboard gives a stable ball detector baseline

**The baseline is stable on APP Arizona.** With the scoreboard painted over in training and in scoring, three seeds score within one point of each other on Main and within 0.02 points on Sideline. All three beat the tennis checkpoint by about 30 points on Main and 13 points on Sideline. No seed has a recurring spot. All three checks from the [diagnosis](ball-arizona-diagnosis.md#next-experiment-blank-the-scoreboard) pass, so the serve dot was the cause of the unstable seeds. Learning-rate and BatchNorm experiments are not needed for this.

All 49 test clips come from one video with one scoreboard. The result shows a stable baseline on that broadcast only. This page changes no default and does not change the shipped detector.

## Results

Raw F1 is the score before tracking. The intervals resample whole clips 2,000 times. The tennis checkpoint was scored on the same blanked clips.

| View | Checkpoint | Seed | Raw F1 | 95% interval | Tracked F1 | Control raw F1, as filmed |
| --- | --- | ---: | ---: | --- | ---: | ---: |
| Main | Tennis | | 67.36% | 50.10 to 81.86 | 67.36% | 68.28% |
| Main | Blanked | 294 | 96.74% | 94.17 to 98.81 | 95.46% | 0.53% |
| Main | Blanked | 295 | 97.57% | 94.94 to 99.51 | 96.03% | 0.53% |
| Main | Blanked | 296 | 96.60% | 94.08 to 98.68 | 97.57% | 0.53% |
| Sideline | Tennis | | 87.04% | 84.00 to 89.98 | 92.30% | 87.16% |
| Sideline | Blanked | 294 | 99.96% | 99.87 to 100.00 | 99.62% | 3.74% |
| Sideline | Blanked | 295 | 99.96% | 99.88 to 100.00 | 99.37% | 9.66% |
| Sideline | Blanked | 296 | 99.94% | 99.85 to 100.00 | 99.35% | 81.30% |

The last column gives the [existing controls](ball-decoys.md) at the same seeds, trained and scored without blanking. We did not retrain them.

## The three checks

1. **Seeds differ by at most three points in each view.** Passed. Main spans 0.97 points, from 96.60% to 97.57%. Sideline spans 0.02 points. The controls spanned 0 points on Main, where all three failed, and 77.56 points on Sideline.
2. **Every seed beats the tennis checkpoint on the blanked clips, in both views.** Passed. The smallest margin is 29.24 points on Main and 12.90 points on Sideline.
3. **No recurring spot draws ten or more wrong points at more than one seed.** Passed. No seed has a recurring spot. Across the three seeds and 9,000 scored frames, one point is wrong, at seed 294 on Sideline. The spare ball beside the referee draws no points.

## What the remaining errors are

Main precision is 100% at every seed. Every Main error is a frame with no point. The misses are 24, 18 and 25 of 380 frames by seed. On 9 to 18 of them, the ball's peak is below the 0.5 threshold. On the rest, the ball has no peak above 0.05. On Sideline, seed 294 has one wrong point and no misses. Seeds 295 and 296 miss two and three frames.

The tracker lowers Main F1 at seeds 294 and 295 because it drops 15 correct points at each seed. Tracking is outside this experiment, but those frames are worth a look before the detector ships.

The tennis checkpoint has two recurring Sideline spots near (381, 146) and (410, 145) in the 512 × 288 input. They draw 31 wrong points. The fine-tuned checkpoints never put a point there. Blanking moved the tennis checkpoint's raw F1 down by 0.92 points on Main and 0.12 points on Sideline.

## Training did not change otherwise

The three rounds have the same clips, settings and boxes, which `ball-labels compare` checks. Training losses agree within 0.8% per epoch. Each checkpoint moved about 10.1% from the tennis checkpoint, as the controls did. The rounds differ from each other by 3.7% in weights. Their BatchNorm statistics differ by a median 0.022 running standard deviations.

| Seed | Checkpoint | Loss by epoch | Weight change |
| ---: | --- | --- | ---: |
| 294 | `4365484595e3025fa07613e79dfa9caa03bcef7289867579e9ab427cf3d87517` | 70.52, 43.75, 41.63 | 10.12% |
| 295 | `e92c45ca71586a5344cf25558345f1178df8f304efb6e4af0be06bccad59a3b5` | 70.47, 43.97, 41.39 | 10.17% |
| 296 | `d02e0b226284035eac3721046f17ee2c7f5df7dc2e184aaecd8e6fa29c28106f` | 70.70, 43.76, 41.30 | 10.15% |

## How we ran it

A person drew one box around the scoreboard for each of the four videos before any run. The drawing page showed footage and labels and no predictions. We then painted each box on every sampled frame, at least two per Label Clip, and checked that no scoreboard showed. The box for MLP Orlando missed a strip of the wider scoreboard in one match. The person approved moving its right edge from 27.5% to 28.5% of the frame width before training. The closest labelled ball is 21 model pixels from a box.

We [ran three rounds on Modal](cloud-gpu.md#train-the-ball-detector) with `--blank-scoreboards`, at seeds 294, 295 and 296, without decoys. We held fixed the 145 training and 49 APP Arizona Open 2026 clips, the tennis checkpoint, three epochs, AdamW at 1e-4, batches of eight windows and the 0.5 threshold. Brisbane stayed out by video hash. We then ran `ball-labels diagnose` on each checkpoint, which blanks the boxes from the round report, and `ball-labels compare` on the three rounds. Each replay matched its round report's counts. The rounds and replays took 1,993 L4 seconds, about $0.44.

## Next steps

- Repeat the test on a second broadcast before choosing a production model in [#250](https://github.com/Eloyye/pb-tokei/issues/250). The holdout in [#327](https://github.com/Eloyye/pb-tokei/issues/327) is the candidate.
- Test decoys and negative examples against this baseline.
- A production detector needs scoreboard boxes for every video it runs on. A fixed box per video works for these four. It would fail on a broadcast whose scoreboard moves.

The private round reports hold the boxes, under `options.scoreboards`. Footage, crops, weights and frame-level results stay private.
