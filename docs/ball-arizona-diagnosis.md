# The scoreboard's serve dot caused the APP Arizona collapse

The six [round checkpoints](ball-decoys.md) did not stop seeing the ball. APP's scoreboard marks the serving team with a small yellow dot, and the fine-tuned detectors took that dot for the ball. It accounts for 9,148 of their 9,167 wrong points. The other 19 are on a real spare ball. On 9,070 of the wrong frames the ball had its own heatmap peak above the 0.5 threshold, but the detector returns only the highest peak.

The seeds score differently because they rank the dot and the ball differently, not because some of them lost the ball. The next experiment should blank the scoreboard before any more augmentation. This page changes no default.

## What the wrong points are

We replayed all six checkpoints on the same 49 clips, 380 Main and 2,620 Sideline frames. The replay matched every published count, raw and tracked, for the six checkpoints and the tennis one. Every labelled frame has a visible ball.

| View | Training | Seed | Wrong points on the dot | Other wrong points | Misses | Raw F1 | Raw F1 without the spots |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Main | Control | 294 | 378 | 0 | 0 | 0.53% | 97.99% |
| Main | Control | 295 | 378 | 0 | 0 | 0.53% | 98.80% |
| Main | Control | 296 | 378 | 0 | 0 | 0.53% | 97.57% |
| Main | Decoys | 294 | 373 | 0 | 0 | 1.84% | 97.71% |
| Main | Decoys | 295 | 376 | 0 | 0 | 1.05% | 98.67% |
| Main | Decoys | 296 | 306 | 0 | 0 | 19.47% | 97.99% |
| Sideline | Control | 294 | 2,522 | 0 | 0 | 3.74% | 99.87% |
| Sideline | Control | 295 | 2,367 | 0 | 0 | 9.66% | 99.62% |
| Sideline | Control | 296 | 490 | 0 | 0 | 81.30% | 99.94% |
| Sideline | Decoys | 294 | 843 | 0 | 0 | 67.82% | 99.92% |
| Sideline | Decoys | 295 | 482 | 19 | 0 | 80.88% | 99.96% |
| Sideline | Decoys | 296 | 255 | 0 | 2 | 90.23% | 99.66% |

The last column ignores each recurring spot and takes the next peak. We found the spots with the test labels, so read it as a limit and not as a score. The tennis checkpoint scores 68.28% on Main and 87.16% on Sideline. It gave the dot a peak above 0.05 on one frame in 3,000.

The 19 other wrong points are on a spare ball that rests on a stand beside the referee. At seed 296 with decoys, eight of the dot's points fall below the ten that make a recurring spot, so the command prints them as `misplaced`.

We looked at sampled frames with the dot, and at all ten frames where a control had no peak near the label. The labels sit on the ball in all ten. Three facts rule out the other explanations in the issue.

- **Label errors.** The second peak lands within four pixels of the label on almost every wrong frame.
- **Frame alignment.** Hits for the strongest control peak at a lag of zero frames.
- **Loss of the ball signal.** The weakest control still has a peak on the ball in 2,993 of 3,000 frames.

## Why the seeds differ

The dot sits at (49, 20) in the 512 × 288 input when the top team serves and at (49, 30) when the bottom team serves. The table counts the frames where the dot's peak was higher than the ball's, and gives the median confidence of each.

| Training | Seed | Main, top row | Sideline, top row | Sideline, bottom row | Dot and ball, bottom row |
| --- | ---: | ---: | ---: | ---: | ---: |
| Control | 294 | 372 of 374 | 369 of 375 | 2,152 of 2,244 | 0.953, 0.901 |
| Control | 295 | 372 of 374 | 373 of 375 | 1,993 of 2,244 | 0.956, 0.901 |
| Control | 296 | 369 of 371 | 359 of 375 | 131 of 2,245 | 0.798, 0.901 |
| Decoys | 294 | 367 of 374 | 351 of 375 | 491 of 2,244 | 0.866, 0.903 |
| Decoys | 295 | 370 of 374 | 360 of 375 | 128 of 2,245 | 0.749, 0.903 |
| Decoys | 296 | 297 of 371 | 247 of 375 | under 10 | not printed |

The ball's confidence barely moves between seeds. The dot's does, and it starts close enough to the ball's for a small change to flip most of the frames. Compare the weakest and strongest controls. At seed 294 the bottom dot scores 0.953 and wins 96% of its frames. At seed 296 it scores 0.798 and wins 6%.

The gap between the views is mostly a gap between the rows. Every Main clip has the dot in the top row. Only four of the 33 Sideline clips do, and on those the strongest control fails too.

The tracker turns some of this into zeros. It rejects a point that stays still, and the detector gives it no second choice.

## The training evidence does not separate good seeds from bad ones

The six rounds share the same clips, starting weights and settings. Their digests match the weights in R2.

| Training | Seed | Loss by epoch | Weight change | BatchNorm mean shift | BatchNorm variance ratio |
| --- | ---: | --- | ---: | ---: | ---: |
| Control | 294 | 71.32, 44.17, 41.71 | 10.06% | 0.113 | 0.49 to 2.30 |
| Control | 295 | 71.54, 44.31, 41.51 | 10.05% | 0.111 | 0.48 to 2.24 |
| Control | 296 | 71.69, 44.07, 41.53 | 10.02% | 0.113 | 0.47 to 2.35 |
| Decoys | 294 | 72.63, 44.65, 41.96 | 10.03% | 0.109 | 0.49 to 2.31 |
| Decoys | 295 | 72.78, 44.82, 41.76 | 10.00% | 0.110 | 0.48 to 2.24 |
| Decoys | 296 | 72.79, 44.68, 41.68 | 9.99% | 0.114 | 0.48 to 2.33 |

Weight change is the relative distance from the tennis checkpoint. The mean shift is the median over channels, in units of the tennis checkpoint's running standard deviation. The variance ratio gives the 5th to 95th percentile.

- **Unstable fine-tuning.** The evidence is against it as a general failure. The losses agree within 1% between controls, the checkpoints moved equally far, and without the spots the raw F1 spans 1.23 points on Main and 0.34 on Sideline.
- **Background shortcut.** The detector did learn to accept a still, yellow, ball-sized object. It did not learn a fixed position, because its answer follows the dot between rows.
- **Learning rate and BatchNorm.** Untested. The BatchNorm statistics moved, but by the same amount in the best and worst seeds. Whether another learning rate or frozen statistics would lower the dot's confidence needs new training.

## What remains uncertain

- All 49 clips come from one video with one scoreboard. We cannot say how often other broadcasts have this problem.
- We do not know why fine-tuning raised the dot's confidence. In the frames we sampled, two of the three training broadcasts mark the server with a white dot. The third uses a yellow dot with a dark outline on a pale panel. None has a bare yellow dot on black.
- We do not know what sets the dot's confidence at each seed. Three seeds cannot show whether decoys helped. The dot won fewer Sideline frames in each decoy run than in its paired control, but seed 296 without decoys also beat seed 294 with them.
- The [decoy experiment](ball-decoys.md) measured less than it seemed to. A model can put its one point on a pasted cluster only when the cluster outranks the dot. Its 0% cluster rate does not show that the controls ignore still balls. On the clean clips, seeds 294 and 295 gave the spare ball beside the referee a peak above 0.5 on 302 and 275 frames.

## Next experiment: blank the scoreboard

**Result, 14 December 2026.** [Blanking the scoreboard](ball-scoreboard-blanking.md) passed all three checks below. The seeds now differ by under one point on Main and 0.02 points on Sideline.

**Vary one thing.** Paint the scoreboard box with the mean input colour, in training and in scoring. A person draws one box per video before any run and does not look at predictions. The box also hides the white dots, so the model sees no scoreboard in either split.

**Hold the rest fixed.** Use the same 145 training and 49 Arizona clips, seeds 294, 295 and 296, the tennis checkpoint, three epochs, AdamW at 1e-4, batches of eight windows and the 0.5 threshold. Add no decoys. The three existing controls are the comparison, so this takes three new runs. The command estimates $0.29 for each one.

**Judge it on raw F1, before tracking.** Call the baseline stable if all of these hold.

1. The highest and lowest seeds differ by at most three points in each view.
2. Every seed beats the tennis checkpoint, scored on the same blanked clips, in both views.
3. No recurring spot draws ten or more wrong points at more than one seed.

If the third check fails on the spare ball beside the referee, that ball is a real case for the next decoy test. If the first check fails, the dot was not the only cause, and a learning-rate or BatchNorm experiment becomes worth its cost. Leave decoys and negative examples until the baseline passes. Keep Brisbane and the holdout in [#327](https://github.com/Eloyye/pb-tokei/issues/327) out of it.

We would not start with the learning rate. It would change the dot and the ball together, and nothing in the saved runs points to it. Giving the tracker several peaks per frame may help production with no training, because the ball was the second peak on 9,097 of the 9,167 wrong frames. That is a separate change, and it would not make the detector's own scores stable.

## Reproduce it

Follow [Diagnose a round](cloud-gpu.md#diagnose-a-round) for each checkpoint, with `--test-tournament "APP Arizona Open 2026"`. Then [compare the rounds](cloud-gpu.md#compare-rounds). The six replays took 573 L4 seconds, about $0.13. The cached replays give every count on this page. We counted two things by position instead of reading the command's output. Those are the eight dot points above, and the spare ball's peaks within eight pixels of (247, 83).

| Training | Seed | Checkpoint |
| --- | ---: | --- |
| Control | 294 | `7ee96de4ccda0367eed29c51ae572fa8aa7166f5009c16fa7806d76d1fddcf19` |
| Control | 295 | `254e31046a090dba766fed21eebd08814436c22e92cd93355b30c0ea3dd8c1ee` |
| Control | 296 | `15a779d4b9d8359eb2bf94f3d23d91960ecb1de7a3b04f2f1cffd6f5b11c998b` |
| Decoys | 294 | `4f8c6e761394dc6f860c0e82cd74a2bab98c9f03588973c3ce7eb66edaaca2cf` |
| Decoys | 295 | `db58415e9a9607c6c37a5ed6f6bcaebef1ec0bfb69d3ee96da34f88ed310e172` |
| Decoys | 296 | `dd5134cced57c4fe50d479df0ce60d0521c47a8c0c8c5a7552a83e4061005e7e` |

Footage, crops, weights and frame-level results stay private.
