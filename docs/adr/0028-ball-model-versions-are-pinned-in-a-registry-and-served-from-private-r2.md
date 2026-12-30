# Ball model versions are pinned in a registry and served from private R2

_Amends [ADR 0022](0022-the-ball-model-may-be-mit.md) and [ADR 0027](0027-ball-training-on-modal.md)._

Fine-tuned ball weights come from Training Rounds, and several may be worth keeping: the tennis checkpoint, a first pickleball model, and later ones. We must be able to switch between them, and back, without editing code. The fine-tuned weights start from a tennis checkpoint that states no licence, so we do not distribute them (ADR 0027).

- **Registry.** `BALL_WEIGHTS` in `src/pb_tokei/vision_tasks/ball.py` maps each ball model ID to its pinned weights. An entry holds the source, the file name in the model cache, the sha256 and the model's detection threshold. The source is a public HTTPS URL or a key in the private R2 bucket, such as a round's `ball-training/<sha256>/weights.pth`. An entry never changes once used, because cached ball points are keyed by the model ID. A changed checkpoint, threshold or window step gets a new ID, so `tracknetv3/pickleball-v2-overlap` has v2's checkpoint under its own ID.
- **Fetching.** `ensure_weights` fetches a model's weights into the model cache on first use. It reads an R2 key with the saved R2 credentials on the operator's computer, or the worker's `PB_TOKEI_R2_*` variables on Modal. It refuses a file whose sha256 differs from the pin. The cloud image no longer bakes the tennis checkpoint.
- **Choice.** `pb-tokei ball-model use <id>` saves the chosen model in `ball_model.json` in the state directory. `active_ball_model()` reads it, falls back to the default, and refuses an ID that the registry no longer holds. Ball tracking in the app and the CLI uses the chosen model. `pb-tokei track --ball --ball-model <id>` overrides it for one run.
- **Cloud worker.** A request names its ball model. The deployed worker serves every registered model, and its version lists them with their sha256. The app refuses a worker whose list differs from its own, so registering a model needs `pb-tokei cloud deploy`.
- **Architecture.** An entry also names the network its checkpoint loads into. WASB-SBDT's HRNet reads 3 frames. TrackNetV3 reads 8 frames and the Play Segment's median background, so its backend gets the segment's frames warped once into a temporary file. `tracknetv3/pickleball-v1` is about 45 MB, against 6 MB for a WASB-SBDT checkpoint.
- **Thresholds.** Detection uses the model's own threshold. The payload also keeps each frame's five highest heatmap peaks above 0.05, placed to a fraction of a pixel, and that threshold, so ball tracking can follow the ball through frames where its peak is weak or second. A Training Round picks it on validation clips. The tennis checkpoint keeps WASB-SBDT's 0.5.
- **Default.** `wasb-sbdt/pickleball-v1` is the default. [Choosing the pickleball ball model](../ball-model-choice.md) gives its scores against the tennis checkpoint.

## Considered options

- **Hugging Face for fine-tuned weights:** rejected while the base checkpoint's licence is unknown, because publishing there distributes the weights.
- **Bake every model into the image:** rejected. Private weights would have to reach the image build, and each new model would rebuild the image. A ball checkpoint is about 6 MB, so a fetch adds little to a cold start.
- **A single pinned model, swapped by editing code:** rejected. Comparing models, or rolling back, would need a code change and a release each time.

## Consequences

- The tennis checkpoint now downloads from Google Drive on a cold worker's first ball job. A Drive outage fails those jobs until the file is cached.
- A Training Round's report and weights stay in private R2. R2's lifecycle rule expires only `footage/`, so registered keys under `ball-training/` persist.
- Switching the chosen model changes which cached ball points the app reads. Points cached for other models stay on disk and return when their model is chosen again.
