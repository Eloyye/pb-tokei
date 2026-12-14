# Still-ball decoys did not reproduce the Brisbane tray errors

**Drop this augmentation from the training recipe.** On APP Arizona, all three controls trained without decoys returned a raw point on every frame. None fell on a pasted ball. The three models trained with decoys also put zero points on the clusters. That leaves no reduction to measure. We stopped before running a Brisbane diagnosis and left the shipped detector unchanged.

**Correction, 14 December 2026.** The [diagnosis of these checkpoints](ball-arizona-diagnosis.md) found that nearly every wrong point is on the yellow serve dot in APP's scoreboard. The dot outranked everything else in the frame, so the 0% cluster rates below do not show that the models ignore still balls. This experiment cannot say whether decoys help.

## APP Arizona results

F1 scores are percentages. Each cell for a trained model gives the three seeds in order, 294, 295 and 296. The tennis checkpoint gave identical scores in all six runs.

| View | Training | As filmed, raw | As filmed, tracked | Pasted, raw | Pasted, tracked |
| --- | --- | ---: | ---: | ---: | ---: |
| Main | Tennis | 68.28 | 67.36 | 65.87 | 65.51 |
| Main | Control | 0.53 / 0.53 / 0.53 | 0 / 0 / 0 | 0.53 / 0.53 / 0.53 | 0 / 0 / 0 |
| Main | Decoys | 1.84 / 1.05 / 19.47 | 0 / 0 / 35.85 | 1.84 / 1.05 / 19.21 | 0 / 0 / 35.85 |
| Sideline | Tennis | 87.16 | 92.25 | 87.16 | 92.25 |
| Sideline | Control | 3.74 / 9.66 / 81.30 | 10.07 / 37.66 / 91.87 | 3.85 / 9.73 / 80.84 | 10.75 / 38.25 / 91.87 |
| Sideline | Decoys | 67.82 / 80.88 / 90.23 | 90.79 / 91.76 / 97.70 | 68.09 / 80.99 / 90.19 | 90.79 / 91.78 / 97.70 |

The raw and tracked cluster rates were 0% in both views for every trained model. We counted a frame once if its point landed within four pixels of any pasted centre at 512 × 288. The tennis checkpoint hit clusters on 11 of 380 Main frames before tracking (2.89%) and eight after (2.11%). It put no points on clusters in 2,620 Sideline frames.

Clean Sideline raw F1 rose in each pair. The medians differed by 71.22 percentage points, less than the 77.56 points between the lowest and highest control scores. The decoy runs exceeded the paired control's 95% clip interval for both Sideline scores at seeds 294 and 295. Each control hit only two of 380 Main labels across 16 clips. The Main sample is small. The [diagnosis](ball-arizona-diagnosis.md) explains these errors.

## How we ran it

We [ran six rounds on Modal](cloud-gpu.md#train-the-ball-detector). Each pair used the same shuffle. We kept the [first round's](ball-brisbane.md) tennis weights, three epochs, AdamW settings and 0.5 threshold. The 145 training Label Clips from PPA Worlds, Hang Seng Bank Hong Kong Slam and MLP Orlando Group Play covered 6,654 Main and 2,915 Sideline frames. We excluded Brisbane by video hash.

Each decoy run changed 1,571 complete three-frame windows, half the eligible windows. We sampled the top tenth of visible crops by yellow-green contrast. Each cluster held three to six balls with feathered edges. Size, position, brightness and blur varied across clusters. The cluster stayed still across all three frames, away from labelled positions. The heatmap targets stayed unchanged.

We scored 49 Arizona clips as filmed and with one cluster fixed through each clip. Only Arizona supplied the validation crops. The clip ID seeded placement and appearance for all checkpoints. Six L4 runs took 3,612 GPU-seconds in total, about $0.80 at the project's GPU rate.

We defined a median raw Sideline cluster rate below 1% without augmentation as too rare to reproduce the [tray errors](ball-sideline-diagnosis.md). Otherwise, we would require a median drop larger than both groups' seed ranges and clean raw and tracked F1 inside each paired control's 95% interval in both views. The intervals resample whole clips 2,000 times.
