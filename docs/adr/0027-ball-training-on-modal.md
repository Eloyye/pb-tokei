# Train the ball model on Modal

Extends [ADR 0019](0019-vision-tasks-may-run-on-a-serverless-gpu.md) and [ADR 0022](0022-the-ball-model-may-be-mit.md).

Local model runs have frozen the operator's Mac. A [Training Round](../cloud-gpu.md#train-the-ball-detector) requires a CUDA GPU on Modal for both training and evaluation. It has no local fallback. The operator's computer checks the split, verifies the video hashes and uploads stream-copied Label Clip ranges under the same private, expiring footage keys as Vision Tasks.

The first experiments used a fixed three epochs and the existing detection threshold of 0.5. A round now selects both on a validation split. Each clip outside the test tournament is a validation clip when a hash of its id falls in the lowest 10% (`split_of`), and a training clip otherwise. The round trains for up to eight epochs. After each epoch it scores the validation clips at thresholds from 0.30 to 0.70 in steps of 0.05. It keeps the epoch and threshold with the best raw F1 over all Camera Views. Ties go to the earlier epoch, then to the threshold nearest 0.5. The tennis checkpoint's threshold is picked on the same clips. The round scores the test tournament once, with those settings, at 60 fps and 30 fps. We never select parameters on the test scores.

A round may pool several Rally Logs that share one ball labels file, so the test tournament can live in its own Rally Log.

The round starts with the pinned WASB tennis checkpoint. Its three-frame input and heatmaps match the existing detector. The training job writes weights and a report to private R2. The checkpoint licence remains unresolved, so we do not distribute these weights. Choosing a production model remains part of [#250](https://github.com/Eloyye/pb-tokei/issues/250).

[ADR 0028](0028-ball-model-versions-are-pinned-in-a-registry-and-served-from-private-r2.md) registers round weights as ball model versions, served from private R2.
