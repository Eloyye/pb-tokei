# Why Sideline precision fell in the first training round

A tray of spare balls beside the court caused the drop. The fine-tuned detector puts 524 of its 570 wrong Sideline points on that tray. The next experiment should teach the detector that a still cluster of balls is background. This page explains [the first round on Brisbane](ball-brisbane.md) and changes no default.

## The comparison first needed a correction

One 569-frame Label Clip is stored as Main View. Its footage and its Play Segment in the Rally Log are both Sideline View. The published table counted it as Main View. `ball-labels round` and `ball-labels diagnose` now take the Camera View from the Play Segment and print each mismatch. This was the only mismatch in 204 clips.

Brisbane therefore has seven Main View clips and three Sideline View clips. Before this correction, the replay gave the published counts and intervals exactly for both checkpoints.

## What the wrong points are

The fine-tuned detector returned 2,016 Sideline points and 1,446 were hits. A hit lies within four pixels of the label at 512 × 288.

| Wrong Sideline points | Count | What we observed |
| --- | ---: | --- |
| On the ball tray | 524 | The same eight-pixel spot in all three clips, behind the bench |
| Off a filled-in label | 45 | In most sampled frames, the detector is on the ball and the label is not |
| Off a Keyframe | 1 | |

The tennis checkpoint missed 519 Sideline balls and the fine-tuned one missed 15. The fine-tuned detector answers on nearly every frame, so a frame where it cannot see the ball often becomes a point on the tray.

In 518 of the 524 tray frames, a ball was visible elsewhere. The ball had its own heatmap peak above the 0.5 threshold in 265 of them and a weaker peak in 85. In 168 frames no peak matched the label. The sampled crops from those frames show motion blur, the ball in front of white clothing or the white bench, and some wrong labels.

Main View has no tray. Its raw F1 is 94.15%, with 1,424 hits in 1,447 points.

**Hypothesis.** The training clips never taught the detector to ignore resting balls. We saw no ball tray in the nine training Sideline frames we sampled. The 189 clips added on 13 December have no frame without a ball, and all training Sideline clips together have 57. We have not tested whether either fact caused the errors.

## Timestamps are correct, but some filled-in labels are not

Every test clip sent to Modal decodes to the labelled frames at a constant 60 fps. Hits peak at a lag of zero frames for both checkpoints in every clip. Two checks found other problems.

- **Repeated frames.** About one Brisbane frame in six repeats the frame before it. The ball pauses while the filled-in path moves on. The fine-tuned detector is off the label on 24 of 113 filled-in frames that repeat and on 21 of 794 that do not. On Keyframes it is off once in 581. The check can miss a repeat on a video keyframe, so some repeats count as new frames.
- **Full-video reads.** The converted Brisbane video has a three-frame timestamp gap after the last test clip. OpenCV averages the gap into the frame rate, so a seek by frame number in the full video lands up to three frames late in the later test clips. The round reads cut clips and is unaffected. Local Vision Tasks and Camera Motion seek the full video this way.

## What the jump rule changed

We solved the same detections with and without the isolated-jump rule from #325.

| Tracked F1 | Tennis | Tennis with rule | Fine-tuned | Fine-tuned with rule |
| --- | ---: | ---: | ---: | ---: |
| Main View | 73.54% | 73.54% | 93.74% | 93.74% |
| Sideline View | 83.50% | 83.50% | 85.95% | 86.79% |

The rule changed no point in Main View or for the tennis checkpoint. On the fine-tuned Sideline points it changed 26 frames. It helped 12, hurt 2 and left the verdict the same on 12. Every gain replaced a tray point or the interpolation toward one. With the two clips first published as Sideline, the rule supplies 0.95 of the 1.84-point gain.

Both losses were real ball points within ten frames of a reversal. The rule split the track there, and the piece left over was too short to keep. The labels carry no contact or bounce marks, so we took turns from bends of 60 degrees or more in the labelled path. The tracker was right on 69 of 126 Sideline turn frames and 44 of 44 in Main View, with and without the rule.

After the rule, the Sideline tracks hold 1,536 detected points with 1,439 hits, and 269 interpolated points with 223 hits. The tracker dropped 480 detections, and 7 of those were hits.

## What to do next

1. **Train with still-ball decoys.** Paste small clusters of balls at one fixed background position through all frames of some training windows, away from the labelled ball, with an empty target there. Hold out one training tournament that has Sideline clips, such as APP Arizona. Score it as filmed and again with pasted clusters. Keep the change if it cuts points on the clusters and clean F1 stays inside its clip interval. Do not choose anything on Brisbane.
2. **Correct the labels.** Set the mislabelled clip to Sideline View in Label ball. Fill repeated frames with the previous point. Add Sideline clips with no ball in play.

As a limit on the first step, we ignored the tray and took the next heatmap peak. Sideline F1 rose from 71.57% to 89.82% before tracking and from 86.79% to 92.42% after it. This check found the tray from Brisbane's own labels, so it is not a score the detector has earned.

A tracker change is the second choice. Removing the tray points before linking gave 88.98%, because the tracker cannot recover the second peak. The same step on the tennis checkpoint's own two recurring spots lowered its F1 from 83.50% to 83.32%.

## Reproduce it

Follow [Diagnose a round](cloud-gpu.md#diagnose-a-round). The checkpoint hashes are `9d391239ab10c733f8e5bfadf16ab72838e7a8ebc88e8ae2038501c03d42b4bb` for tennis and `387f9fba3e04be6220858996791b093d93da117934297d45c6d79876b40435de` for the fine-tuned detector. Frame-level examples stay in the private report. Three clips from one broadcast cannot show how often other venues have this problem.
