# Train the ball model on Modal

Extends [ADR 0019](0019-vision-tasks-may-run-on-a-serverless-gpu.md) and [ADR 0022](0022-the-ball-model-may-be-mit.md).

Local model runs have frozen the operator's Mac. A [Training Round](../cloud-gpu.md#train-the-ball-detector) requires a CUDA GPU on Modal for both training and evaluation. It has no local fallback. The operator's computer checks the split, verifies the video hashes and uploads stream-copied Label Clip ranges under the same private, expiring footage keys as Vision Tasks.

The first experiment uses a fixed three epochs and the existing detection threshold of 0.5. This lets every eligible clip outside the test tournament contribute to training. We never select parameters on the test scores. Repeated experiments that select an epoch or threshold need a separate validation split.

The round starts with the pinned WASB tennis checkpoint. Its three-frame input and heatmaps match the existing detector. The training job writes weights and a report to private R2. The checkpoint licence remains unresolved, so we do not distribute these weights. Choosing a production model remains part of [#250](https://github.com/Eloyye/pb-tokei/issues/250).
