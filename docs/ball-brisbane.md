# First WASB training round on Brisbane's held-out footage

On PPA Brisbane Australia 2026, the new model plus tracking found the ball within four pixels on 3,092 of 3,603 visible frames. The tennis checkpoint plus the same tracking found it on 2,487. Most of the gain came from Main View.

| View | Test clips | Frames | Tennis tracked F1 | Fine-tuned tracked F1 | Fine-tuned precision | Fine-tuned recall | Fine-tuned F1 interval |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Main | 8 | 2,289 | 75.80% | 92.26% | 95.33% | 89.38% | 89.75% to 95.08% |
| Sideline | 2 | 1,462 | 84.38% | 86.22% | 92.73% | 80.56% | 85.50% to 86.59% |
| Both | 10 | 3,751 | 79.47% | 89.87% | 94.33% | 85.82% | 87.78% to 93.27% |

## Sideline needs more testing

Before tracking, Main View F1 rose from 70.80% to 90.73%. Sideline F1 fell from 81.24% to 67.72%. The fine-tuned detector returned a point on 1,459 Sideline frames, but only 987 points were within the scoring radius. Check those errors on additional Sideline clips before changing the default detector.

Layer 2 rejects static points, limits jumps and fills short gaps. It also skips an isolated detection more than 0.03 normalized image units from the predicted path if the next detection returns within 0.015. Both prior detections and the returning detection need confidence of at least 0.8. The return must fit the existing gap and distance limits. A sustained turn can survive a hit or bounce. This comparison measures the complete tracker. It does not isolate the effect of this new rule.

## Data and method

The [round command](cloud-gpu.md#train-the-ball-detector) read `ball_training.duckdb` and its companion `ball_labels.sqlite`. It trained on all 194 finished clips from PPA Worlds, Hang Seng Bank Hong Kong Slam, APP Arizona Open and MLP Orlando Group Play. They contain 7,034 Main View frames and 5,535 Sideline frames. The loss excluded 133 occluded frames. All ten Brisbane clips stayed out of training.

The run used one Modal NVIDIA L4, WASB-SBDT tennis weights, three epochs, AdamW at 0.0001, eight three-frame windows per batch, a Gaussian target with 1.5-pixel standard deviation, positive loss weight 2, seed 294 and threshold 0.5. Each clip starts a new track. Scoring uses every frame at 60 fps and a four-pixel radius at 512 × 288. The 95% intervals resample whole clips 2,000 times.

This was one run on one test broadcast. Two Sideline clips cannot establish a general advantage. Brisbane includes 2,094 interpolated labels and prior tennis proposals were available during labeling. Keep this checkpoint private and use independently reviewed clips for final model selection.

The private R2 checkpoint SHA-256 is `387f9fba3e04be6220858996791b093d93da117934297d45c6d79876b40435de`.
