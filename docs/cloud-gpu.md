# Cloud GPU worker (Modal)

**Track on cloud** runs Player Tracking Layer 1 on a [Modal](https://modal.com/) GPU instead of your computer ([ADR 0019](adr/0019-vision-tasks-may-run-on-a-serverless-gpu.md)). The worker scales to zero, so it costs nothing while idle. Local tracking needs none of this.

## One-time setup

Open **Settings > Cloud GPU** in the web or desktop app. It lists four steps and marks each one done as you finish it.

1. **Modal account.** Sign up at [modal.com](https://modal.com/), then create a token under [Settings > API Tokens](https://modal.com/settings/tokens). Paste the token ID and secret, and select **Check and save token**. The app checks the token with Modal and writes it to Modal's own config file, `~/.modal.toml`, as the active profile. If you already ran `modal setup` or `modal token new`, this step is done.
2. **Cloud storage.** Set up the R2 bucket in **Settings > Cloud storage** first. See [Cloud storage](cloud-storage.md).
3. **Worker storage key.** The worker reads clips from and writes results to the same bucket with its own key. In the Cloudflare dashboard, open **R2 > Manage API tokens > Create API token**, choose **Object Read & Write**, and scope it to the bucket. Paste the Access Key ID and Secret Access Key, and select **Check and save to Modal**. The app checks the key against the bucket and stores it in the Modal Secret `pb-tokei-worker-r2`. It is not saved on your computer.
4. **Worker.** Select **Deploy worker**. The first deploy builds the worker image, which takes a few minutes. Later deploys reuse the cached layers. The step shows whether the deployed worker matches this version of pb-tokei. After an update that changes Player Tracking, it says **Redeploy**.

### From a terminal

The same steps without the app:

```bash
modal token new                 # or: modal token set --token-id … --token-secret …
modal secret create pb-tokei-worker-r2 \
  PB_TOKEI_R2_ACCOUNT_ID=… PB_TOKEI_R2_ACCESS_KEY_ID=… \
  PB_TOKEI_R2_SECRET_ACCESS_KEY=… PB_TOKEI_R2_BUCKET=…
uv run pb-tokei cloud deploy
uv run pb-tokei cloud status    # Modal profile, worker Secret, deployed and local version
```

Deploy from a development checkout. The worker image installs the dependencies pinned in `uv.lock`.

## Spending guardrails

Two spending guardrails cap cloud costs alongside the timeout per job and the 4-container cap. Modal enforces a monthly workspace limit, and pb-tokei enforces a per-batch limit.

### Platform monthly spend limit

Modal enforces the monthly backstop on your account. pb-tokei does not manage, change, or read this limit.

Set a monthly limit of about $20 in Modal:

1. Sign in to your Modal account.
2. Open [Modal workspace settings](https://modal.com/settings).
3. Select **Usage & Billing**.
4. Set a monthly **Spend Limit** of about $20.
5. Save the change.

When your workspace reaches that limit, Modal stops further GPU runs that would incur out-of-pocket charges for the rest of the billing cycle.

### Per-batch spending limit

Before pb-tokei queues a cloud batch, the local server checks the estimated cost of that submission against your per-batch spending limit. In `src/pb_tokei/cloud/cost.py`, `DEFAULT_MAX_BATCH_COST_USD` sets the default limit to $2.00.

The per-batch limit applies to each cloud submission separately, not across active queue items or the whole session. Your Modal monthly spend limit caps total spend across batches.

If the estimated cost exceeds the limit, the server refuses the batch and leaves the queue unchanged. There is no one-click override. To run the work, split the Play Segments into smaller batches or raise the limit in **Settings > Cloud GPU**.

Change the per-batch spending limit in the app:

1. Open **Settings > Cloud GPU** in the web or desktop app.
2. Enter a dollar limit from $0.01 to $1,000.00.
3. Save the limit.

The server saves this value in `cloud_guardrails.json` inside the per-user state folder that `state_dir()` in `src/pb_tokei/state.py` returns. pb-tokei never writes spending guardrails to `state.json` or the Rally Log. If `cloud_guardrails.json` is unreadable or invalid, the server refuses cloud batches until you save a valid limit again.

## Cost and time estimates

Before a cloud batch starts, pb-tokei shows the estimated GPU cost and wall-clock time for confirmation. The estimate excludes Play Segments that already have local results or are already active in the queue.

`estimate_batch` in `src/pb_tokei/cloud/cost.py` calculates GPU time, cost, and wall-clock time from the batch's sampled frames:

- **Estimated GPU time.** The server multiplies the total sampled frames by GPU-seconds per sampled frame, then adds one cold start for the batch.
- **Estimated cost.** The server multiplies the estimated GPU time by the GPU price per second.
- **Estimated wall-clock time.** The server schedules the Play Segments across up to 4 concurrent containers and adds one cold start to the longest container.

Until enough real runs exist, `estimate_batch` uses fixed Modal L4 baseline figures:

| Input | L4 default | Constant in `src/pb_tokei/cloud/cost.py` |
| --- | --- | --- |
| GPU-seconds per sampled frame for `player_layer1` | 0.070 s | `FIXED_GPU_SECONDS_PER_FRAME` |
| GPU-seconds per frame for `ball` | 0.014 s | `FIXED_GPU_SECONDS_PER_FRAME` |
| The same for `tracknetv3/pickleball-v2-overlap` and `v3-overlap` | 0.05 s | `OVERLAP_GPU_SECONDS_PER_FRAME` |
| Cold start per batch | 25 s | `DEFAULT_COLD_START_SECONDS` |
| Modal L4 price | $0.000222 per second, or $0.80 per hour | `GPU_PRICE_PER_SECOND_USD` |

After each finished cloud Vision Task that runs on a GPU, the local server appends one record to `cloud_runs.json`. That file lives inside the per-user state folder that `state_dir()` returns, never in the Rally Log. Each record stores the Task Kind, GPU, sampled frame count, measured GPU-seconds, models, and method version. `MAX_RECORDED_RUNS` caps the log at the last 100 runs.

Once `cloud_runs.json` holds at least 5 matching runs, `estimate_batch` switches from the fixed L4 baseline to their median GPU-seconds per sampled frame. A recorded run matches when its Task Kind, GPU, models, and method version equal the current batch. `MIN_RUNS_FOR_MEDIAN` in `src/pb_tokei/cloud/cost.py` sets that 5-run threshold. Cached results in R2 do not run on a GPU and never add a record to `cloud_runs.json`.

## What gets deployed

The Modal App `pb-tokei-vision` has one GPU function per Task Kind, so a batch never loads another Task Kind's models. `src/pb_tokei/cloud/modal_worker.py` sets the worker guardrails in code:

| Setting | Value |
| --- | --- |
| GPU | L4 |
| Containers at once | at most 4 |
| Idle time before a container stops | 60 s, so one batch reuses warm containers |
| Timeout per job | 300 s. A warm worker tracks about 1 s of video per second. A 60-second Play Segment on a cold worker takes about 90 s, so 300 s is about 3 times that. `ball` gets 600 s, because `tracknetv3/pickleball-v2-overlap` takes about 180 s for the same segment. |
| Model weights | player models are downloaded into the image at build time. A ball model's weights are fetched on a container's first ball job, then reused while it stays warm. |

The worker reads a clip from `footage/…`, runs the same `run_vision_task` entry point a local run uses, and writes the payload to `results/<Task Kind>/<cache key>`. A payload already under that key is kept, so a retried job does no GPU work.

The deploy is tagged with each Task Kind's method version and payload version, then a hash of the model IDs, for example `ball.3.2-ball_events.1.1-player_layer1.2.1-2efb15b`. The App's `version` function returns the same values from the deployed code. The app compares them with its own before it submits, and refuses an outdated worker.

The `ball` function runs the `ball` Task Kind on every frame of a Main View or Sideline View Play Segment, with the ball model that the request names. It serves every model in `BALL_WEIGHTS` in `src/pb_tokei/vision_tasks/ball.py` ([ADR 0028](adr/0028-ball-model-versions-are-pinned-in-a-registry-and-served-from-private-r2.md)). A container fetches a model's weights into `/models/ball` on first use, from a public URL or from private R2 with the worker's R2 key, and refuses a file whose sha256 differs from the pin. The worker's version lists every registered model with its sha256, so registering a model needs a redeploy.

## Smoke test

`pb-tokei cloud smoke` runs one short range of a converted video on the deployed worker, runs the same request locally, and compares the detections. It uploads the range to R2 and costs a few seconds of GPU time. It is manual only and never runs in CI.

```bash
uv run pb-tokei cloud smoke footage/<video>.60fps.mp4 --start 30000 --end 30300
```

It passes when at least 95% of detections pair up across the two runs, with boxes overlapping by IoU 0.9 or more. A GPU and a laptop round half precision differently, so a detection scored right at the threshold can appear on one side only.

The smoke test checks only `player_layer1`, and its local run is model inference on this machine. To check a ball model, use `pb-tokei cloud ball-check` instead. It runs the `ball` task on the deployed worker once per model, each fresh rather than from a stored result, and runs nothing locally. It reports frames with the ball, GPU time and cost for each model, and how often the first model agrees with each other model within 10 source pixels. Ranges are limited to 3,600 frames.

```bash
uv run pb-tokei cloud ball-check footage/<video>.60fps.mp4 --start 111535 --end 112199 \
  --ball-model tracknetv3/pickleball-v1 --ball-model wasb-sbdt/pickleball-v1
```

Without `--ball-model`, it runs the chosen ball model, plus the default model if that differs. Agreement is not accuracy: only labelled clips can say which model is right.

## Cold start

Measured on 3 December 2026 with Modal 1.7 on an L4: a 10-second range (601 frames, 151 sampled at stride 4) from submit until the result was in R2.

| Run | Time |
| --- | --- |
| First call after the first deploy | 39.0 s |
| Cold: no container for more than 60 s | 30.6 s |
| Warm: a container from the previous job | 10.2 s, 10.9 s |

A cold start (container start, imports and model load) adds about 20 to 30 s. That is well under the 2-minute budget in ADR 0019, so the worker doesn't use Modal's memory snapshots. A batch pays one cold start per container, up to 4.

The same range took about 7.5 minutes on an Apple-silicon laptop with MPS. The smoke run's detections matched: 1800 local, 1815 cloud, 1773 paired (97.7%), largest box difference 0.0068 of the frame.

## Ball cost

Measured on 3 December 2026 with Modal 1.7 on an L4: ball tracking on cloud for all 42 Main View Play Segments of one Match (52,423 frames, 376 to 3,866 per segment), 4 containers at once.

| Measure | Value |
| --- | --- |
| GPU-seconds per frame, median of 42 runs | 0.0141 s (0.0137 to 0.0169) |
| GPU-seconds in all | 748 s, about $0.17 |
| Wall-clock time for the batch | 283 s |

GPU-seconds time the Vision Task itself, decode included, from after the model loads until the payload is ready, as for `player_layer1`. Cold starts are not in them. The time per frame barely varies with segment length, so `FIXED_GPU_SECONDS_PER_FRAME` uses 0.014 s for `ball`. What bounds it (video decode, preprocessing on the CPU, or the model) was not profiled.

`tracknetv3/pickleball-v2-overlap` runs a window from every frame, eight times as many. On 29 December 2026 it took about 0.05 GPU-seconds per frame over 11 Play Segments (8,439 frames), or about $0.04 per minute of 60 fps footage. That run scored other window steps too, so the figure adds its decode and model times. The full `ball` job hasn't been timed yet.

## Train the ball detector

From the checkout with the Rally Logs, their shared `ball_labels.sqlite` and converted footage, preview the split and GPU estimate.

```bash
uv run pb-tokei ball-labels round --db databases/ball_training.duckdb \
  --db databases/evaluation_set_rally_log.duckdb \
  --test-tournament "PPA Greater Zion Cup 2026" --dry-run
```

The dry run prints the clips and frames of each split per Camera View, the test frames at 30 fps and the GPU estimate. Remove `--dry-run` to upload the ranges to private R2 and send the labels to Modal. The command needs the Modal profile, local R2 credentials and worker secret above. It launches a separate app on one L4. It leaves the deployed vision worker and the app's selected detector unchanged.

The [Training Round](adr/0027-ball-training-on-modal.md) reads the databases without changing them. If you have an older labels file, open **Label ball** once to upgrade it before running a round. Repeat `--db` to pool Rally Logs. They must share one ball labels file, and the first one keeps the round cache. The exact tournament name selects the test videos by hash, in any of the Rally Logs. Every other eligible clip is a training or validation clip by `split_of`: about one in ten is a validation clip. The command skips events-only clips, unfinished position clips and Gold Set videos. It stops when the validation clips show no ball. A different reserved test video stops the round unless you exclude it.

Validation clips drawn this way come from the same broadcasts as training, so a fine-tuned checkpoint scores almost perfectly on them and they say little about new footage. Add `--val-tournament` to validate on every clip of one or more tournaments instead, and train on all the others (repeat `--val-tournament` to choose epochs and thresholds by macro tournament F1):

```bash
uv run pb-tokei ball-labels round --db databases/ball_training.duckdb \
  --db databases/evaluation_set_rally_log.duckdb \
  --test-tournament "PPA Greater Zion Cup 2026" \
  --val-tournament "PPA Brisbane Australia 2026" --dry-run
```

The command rejects an unknown validation tournament or one that shares footage with the test tournament. To audit frame counts, camera views, absent balance, event marks, hard-case tags, and data warnings across Rally Logs before planning a round, run `uv run pb-tokei ball-labels audit --db databases/ball_training.duckdb --db databases/evaluation_set_rally_log.duckdb`.

The round trains the starting checkpoint for up to eight epochs. After each epoch, it predicts the validation clips once and scores the predictions at each threshold from 0.05 to 0.70 in steps of 0.05. It keeps the weights of the epoch and threshold with the best raw F1 (macro-averaged across tournaments when more than one `--val-tournament` is passed) over all Camera Views. Ties go to the earlier epoch, then to the threshold nearest 0.5. The starting checkpoint's threshold is picked on the same validation clips.

The round then scores the test clips once. Both checkpoints run at their picked thresholds, and the starting checkpoint also runs at 0.5. The shipped `wasb-sbdt/pickleball-v1` runs too, at its registered threshold, as `reference`. Each runs at 60 fps on every frame, and at 30 fps on windows built from every second frame, scoring only those frames. Training always uses every frame.

### Other architectures

`--architecture blurball` or `--architecture tracknetv3` fine-tunes that candidate from its own published checkpoint instead of WASB-SBDT's tennis one ([Choosing the pickleball ball model](ball-model-choice.md)). Copy the checkpoint into private R2 once first, on Modal without a GPU:

```bash
uv run pb-tokei ball-labels fetch-base tracknetv3
```

The command prints each file's sha256 and whether it loads strictly into the vendored network. Pin the sha256 in `src/pb_tokei/cloud/ball_architectures.py`. If the publisher's host is unreachable, download the file by hand and pass it with `--file <path>`. A TrackNetV3 window holds 8 frames after the clip's median background. Its report adds `rectified`: the raw scores after TrackNetV3's published rectifier. `--decoys` and `--score-decoys` work only with WASB-SBDT, and `--blank-scoreboards` doesn't work with TrackNetV3. The estimate scales by each network's FLOPs per frame relative to WASB-SBDT.

To validate on APP Arizona and leave Brisbane out of the entire round, run the following command.

```bash
uv run pb-tokei ball-labels round --db databases/ball_training.duckdb \
  --test-tournament "APP Arizona Open 2026" \
  --exclude-tournament "PPA Brisbane Australia 2026" \
  --seed 294 --score-decoys --dry-run
```

Remove `--dry-run` to run the control. Add `--decoys` to train with still-ball clusters. Repeat both with seeds 295 and 296 for the [decoy experiment](ball-decoys.md). Exclusion applies to every copy of a video with the same hash. The command rejects an unknown tournament or a hash shared by the held-out and excluded tournaments.

`--score-decoys` adds a second evaluation of both checkpoints at 60 fps with one fixed cluster per held-out Label Clip. The private report adds `pasted` scores for each Camera View. For both raw detections and tracks, `cluster_rate` is the share of all frames with a point within four pixels of any pasted ball. Each frame counts at most once.

Add `--blank-scoreboards boxes.json` to paint over each video's scoreboard with the mean input colour, in training and in scoring. A person draws one box per video before the round and does not look at predictions. The file gives each video's SHA-256 and its box as fractions of the frame's width and height:

```json
{"<video sha256>": {"left": 0.03, "top": 0.05, "right": 0.28, "bottom": 0.16}}
```

Every video in the round needs a box. The command refuses a box that comes within four model pixels of a labelled ball, and the worker checks that again at each frame's real size. It also refuses `--decoys` and `--score-decoys` with this flag, because a decoy could be pasted onto a blanked scoreboard. It can't see whether the box covers the whole scoreboard, so check that in every Label Clip. The report records the boxes under `options`. Without the flag, the round uses the frames as filmed. [Blanking the scoreboard](ball-scoreboard-blanking.md) gives the APP Arizona results.

Optional training recipe flags let TrackNetV3 and other rounds trade off recall and generalisation without changing default rounds: `--loss wbce` selects TrackNetV3's focal-style weighted BCE instead of `--loss bce`, `--sigma` sets the target Gaussian standard deviation in 512 × 288 pixels (default `1.5`), `--augment` enables window-consistent horizontal flip, random crop/zoom, and photometric jitter during training (applied identically across frames and TrackNetV3's background), `--lr-schedule cosine` adds a 1-epoch linear warmup with cosine decay, `--epochs` overrides the default 8-epoch cap (included in the cost estimate), `--event-zone-weight` upweights supervised frames within ±3 frames of checked contact/bounce marks, and `--half-rate` also trains on every second frame, as 30 fps footage shows the ball. `--half-rate` uses both halves of each clip, so it doubles the training frames in the cost estimate.

`--hidden-penalty` also trains on frames where the ball is hidden, to cut false detections on shoes, caps and hands. Such a frame teaches that there is no ball anywhere except near where it must be: around the label's own estimate, or else the line between the visible labels on either side. The pixels inside that disc teach nothing. The disc's radius is 12 pixels at 512 × 288, plus 6 for each frame to the nearest visible label, or 10 if the ball is visible on one side only. A hidden frame more than 20 frames from a visible label still teaches nothing. Validation and test scores skip hidden frames either way. The one round that used it, on 1 January 2027, showed no clear gain over the round before it, which differed only in this flag and some corrected labels. Its report is under `ball-training/7ef940264928a4aa33724fa38771889c67852d6446b94c6d71407fc6788056d8/`.

The estimate uses the L4 inference time above. It allows three forward passes per training frame for each epoch, `epochs + 1` passes per validation frame, and one pass per test frame for each checkpoint at each frame rate. With `--score-decoys`, it adds one more pass per test frame for each checkpoint. It excludes CPU, memory and storage charges. The command refuses estimates above the lower of the configured GPU limit and $5, and jobs estimated over six hours. Non-decoy rounds stream warped `uint8` frames from disk-backed memmaps on a 12 GiB RAM / 2 vCPU worker (decoded once per clip and evicted between fitting and test scoring), refusing rounds whose memmaps would exceed 48 GiB of disk. Decoy rounds hold mutable float32 windows in RAM within the 9 GiB resident budget. The worker checks cluster placement before fitting. Modal enforces the six-hour timeout.

The estimate is deliberately high. The three-epoch Brisbane and APP Arizona rounds measured 0.011 GPU-seconds per training frame per epoch and 0.008 per frame of inference, against the 0.042 and 0.014 that the estimate allows.

If the terminal disconnects after submission, repeat the command with `--resume` and the same options. The command saves the latest Modal call ID for each combination of database paths, tournaments, seed, decoy flags and scoreboard boxes under `.pb-tokei-cache/ball-rounds/` in the first Rally Log's workspace. A new submission starts a new round. The report is cached under the checkpoint SHA-256. Private R2 holds `ball-training/<sha256>/weights.pth` and `report.json` in the same prefix.

The report compares the starting checkpoint and the fine-tuned model on identical test clips. `trained` and `baseline` hold the 60 fps scores at the picked thresholds, `baseline_at_0.5` the starting checkpoint at 0.5, and `30fps` the same three at 30 fps. Each gives precision, recall and F1 for raw detections and solved tracks, per Camera View and for all views, plus `event_zone` scores (±3 frames at 60 fps and ±1 frame at 30 fps around contact and bounce marks in event-checked clips) and `absent` false-positive rates when those labels exist. A hit lies within four pixels at 512 × 288. A misplaced detection counts as both a false positive and a miss. An absent frame can produce a false positive. Occluded frames contribute no score, and no loss without `--hidden-penalty`. The 95% intervals resample whole clips 2,000 times. With few clips, they describe only the observed footage.

`difference` gives the fine-tuned model's F1 minus `reference`'s, raw and tracked, per Camera View, with a 95% interval from the same clip resamples for both. `30fps` holds the same at 30 fps.

The report also holds `selected` (the epoch and threshold), `baseline_threshold`, each epoch's validation F1 by threshold under `val_f1`, and the clip IDs of each split. `settings.trained_inference_gpu_seconds_per_frame` times the fine-tuned model on the 60 fps test windows, from preprocessed windows to heatmap peaks. It leaves out video decoding, so it is lower than the Vision Task's figure in [Ball cost](#ball-cost).

### Diagnose a round

Use the checkpoint's full SHA-256 from the round report. Add `--dry-run` to see the GPU estimate first.

```bash
uv run pb-tokei ball-labels diagnose --db databases/ball_training.duckdb \
  --db databases/evaluation_set_rally_log.duckdb \
  --test-tournament "PPA Greater Zion Cup 2026" --checkpoint <sha256>
```

Pass the same `--db` options as the round.

The first run replays the round's starting checkpoint and fine-tuned checkpoint (WASB-SBDT, BlurBall, or TrackNetV3, read from the round report) on the held-out clips with one Modal L4. The worker checks both hashes before it predicts. If the round blanked scoreboards, the replay blanks the boxes in its report. The command caches the heatmap peaks as `replay-<clips>.json` beside the round report, so later runs need no GPU, even after you correct a label.

The command compares the replay with the round's own report, which it fetches from R2 if this computer has no copy. It names each count that differs. A difference means that the clips, Camera Views, labels or scoring changed since the round, so explain it before you read the rest. Rounds before 27 December 2026 scored whole-pixel peaks, so their raw counts differ slightly.

The command prints counts for each checkpoint and Camera View. It scores the raw detections, the solver without the isolated-jump rule, and the current solver. It also counts hits from interpolation, points off filled-in labels, hits at each frame lag, and wrong points that share a spot at least ten times. The `spots_` rows ignore those spots. They use the test labels to find the spots, so treat the rows as a limit and not as a score.

Each checkpoint's detections use the threshold that the round picked for it, or 0.5 for rounds before validation. On wrong frames, `ball_peak` says whether the ball had its own heatmap peak and whether that peak passed the threshold. For each recurring spot, the last lines give its position in the 512 × 288 input and how often its peak is higher than the ball's. The command reads only the five highest peaks above 0.05 in each frame.

`diagnosis.json` beside the round report lists each wrong frame. Keep it and the replay file private.

### Compare rounds

Compare rounds that share a split, such as several seeds. Repeat `--checkpoint` for each round.

```bash
uv run pb-tokei ball-labels compare --db databases/ball_training.duckdb \
  --checkpoint <sha256> --checkpoint <sha256>
```

The command stops if the rounds differ in clips, test tournament, scoreboard boxes or training settings. It ignores the seed and the decoys, which it prints with each round's epoch losses and F1. A Modal worker without a GPU then checks each checkpoint's hash and measures how far its weights and BatchNorm statistics moved from the tennis checkpoint and from the other rounds.

## Train the event network

Networks that find contacts and first bounces from the tracked ball path, the people near it and small pictures around the ball. The app's Timeline uses them where they have run ([ADR 0035](adr/0035-contacts-and-bounces-are-learned-and-run-on-cloud.md)). `ball-events eval` still scores the event rules.

```bash
uv run pb-tokei ball-events train --db databases/ball_training.duckdb --db databases/demo.duckdb \
  --ball-model tracknetv3/pickleball-v2 --dry-run
```

`--dry-run` lists the clips, what still needs tracking and the estimated cost, and starts nothing. Add `--drafts` to include clips whose events aren't checked yet. Without `--dry-run` the command trains on Modal, using only checked clips, and refuses to start until every Play Segment holding one has ball tracks and Player Tracking.

- **Input:** ball positions and motion, tracking confidence, repeated frames and the nearest person's box, in image coordinates. It needs no Calibration, so it covers Sideline View. No footage is uploaded for training, except with `--images`.
- **Test:** each tournament is scored by networks that never trained on it, beside the event rules on the same tracks and clips. The thresholds come from the other tournaments' scores. The test video is always left out.
- **Limit of that test:** the ball models learned from some of these videos, so their tracks are cleaner here than on a new tournament. Training hides stretches of track and adds noise to compensate, but only a new tournament gives a fair final score.
- **Clip edges:** an unmatched detection within three frames of a clip's first or last frame isn't counted, for the network or the rules. Many clips were cut right beside a hit, which nobody could mark.
- **Hardware:** one CPU core per network, up to eight side by side. A network this small gains nothing from a GPU.
- **Output:** weights and a report in `.pb-tokei-cache/event-rounds`, on this computer only.

### Let it see the ball

Add `--images` to train a network that also gets a small picture around the ball on every frame: a square 192 pixels wide at 1080p, enough to show the paddle or the court under the ball. This computer cuts the pictures on the CPU, keeps them in `.pb-tokei-cache/event-crops` and uploads them with the job. The job downloads ResNet-18's ImageNet weights (`microsoft/resnet-18`, Apache-2.0, 47 MB, pinned) and fine-tunes its middle layers.

It trains one network after another on one L4. The estimate allows 0.2 seconds for a step of 768 pictures. Counting the work (0.76 billion operations a picture) suggests less, but nobody has measured it yet. If the first network shows that the rest won't fit the 90-minute limit, the job stops there.

### Use a trained event model

An event model joins the final networks of one path round and one `--images` round. Their scores are averaged.

```bash
uv run pb-tokei ball-events publish-model <path round folder> <image round folder> --dry-run
```

This prints the weights' SHA-256 and size. Add an entry with that hash to `EVENT_MODELS` in `vision_tasks/ball_events.py`, with the thresholds the held-out scores give and `reads_coloured_tracks=True`: rounds train on tracks that [use the ball's colour](ball-model-choice.md#telling-the-ball-from-a-wristband-by-colour), and older event models didn't. Then run it again without `--dry-run` to upload the weights to R2, and run `pb-tokei cloud deploy`. Never change an entry once it has been used: cached scores are keyed by its ID.

## Find contacts and bounces

Track the ball and the Players first. Then open the Ball panel and choose **Find … on cloud**. The dialog shows the estimated cost before anything runs. It works on Main View and Sideline View Play Segments, and it never runs on this computer.

The app uploads the Play Segment's clip and the ball track and people it already worked out. The worker returns a score for every frame, cached beside the ball tracks. Tracking the ball or the Players again, or choosing another ball model, makes the scores out of date, and the Timeline goes back to the event rules for that Play Segment.
