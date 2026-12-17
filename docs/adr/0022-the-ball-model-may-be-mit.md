# The ball model may be MIT-licensed

_Amends [ADR 0012](0012-player-tracking-anchors-cache-and-settled.md) for the ball model only. Extends [ADR 0019](0019-vision-tasks-may-run-on-a-serverless-gpu.md)._

ADR 0012 limits Player Tracking to Apache-2.0 or BSD PyTorch models. The `ball` Task Kind needs a model that finds a small, fast ball on every frame. No Apache-2.0 or BSD model does that. WASB-SBDT does. Its code is MIT.

The `ball` Task Kind may use WASB-SBDT. The rule from ADR 0012 still holds for every other model.

- **Code.** `src/pb_tokei/vision_tasks/hrnet.py` vendors WASB-SBDT's HRNet under the MIT licence. Its docstring keeps both notices: "Copyright (c) 2023 NTT Communications Corporation" for WASB-SBDT, and Microsoft's MIT notice for the HRNet code it builds on.
- **Weights.** The tennis checkpoint is where pickleball fine-tuning starts, and it stays a registered ball model. It is served from Google Drive. The WASB-SBDT repository states no licence for it. The MIT grant names "software and associated documentation files" and does not mention weights.
- **Distribution.** The weights are never committed. `BALL_WEIGHTS` in `src/pb_tokei/vision_tasks/ball.py` pins their URL and sha256. A local run downloads them on first use into the `platformdirs` model cache. The cloud image downloads them at build time. Both refuse a file whose sha256 differs.

## Considered Options

- **An Apache-2.0 or BSD ball model:** none exists.
- **Commit the weights:** rejected. Their licence is unstated, and the repository would then distribute them.

## Consequences

- Pickleball weights get their own model ID and pinned entry in `BALL_WEIGHTS` ([ADR 0028](0028-ball-model-versions-are-pinned-in-a-registry-and-served-from-private-r2.md)). The cache key holds the model ID, so payloads from one model are never reused for another.
- Any further non-Apache, non-BSD model needs its own ADR.

[ADR 0027](0027-ball-training-on-modal.md) covers cloud-only ball training and private checkpoints.

[ADR 0028](0028-ball-model-versions-are-pinned-in-a-registry-and-served-from-private-r2.md) pins several ball models in a registry, fetches their weights at run time and serves fine-tuned ones from private R2.
