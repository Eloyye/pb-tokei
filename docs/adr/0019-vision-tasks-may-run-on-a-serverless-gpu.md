# Vision Tasks may run on a serverless GPU

_Amends [ADR 0009](0009-the-annotation-app-may-fetch-footage.md), [ADR 0012](0012-player-tracking-anchors-cache-and-settled.md) and [ADR 0017 (Player Tracking queues Play Segments)](0017-player-tracking-queues-play-segments.md)._

Player Tracking Layer 1 runs on the operator's machine. MPS is too slow to wait on for whole Matches, and later Vision Tasks (court Landmark detection, ball tracking at full frame rate) need more GPU than a laptop has. GPU use comes in bursts of 10 to 30 Matches a month, so nothing may run around the clock.

## Decisions

### 1. Neural Vision Tasks may run on a cloud Compute Backend

A Vision Task runs on the `local` Compute Backend (CUDA, MPS or CPU) or the `cloud` Compute Backend (a serverless GPU). Local stays the default. The operator picks cloud explicitly, per batch, with **Track on cloud**.

Modal is the first cloud platform. Its code sits behind a vendor-neutral worker package, so moving to RunPod or Cloud Run rewrites only a thin wrapper. Every cloud resource scales to zero. A cold start of up to 2 minutes per batch is acceptable, because cloud work is submitted as a batch of Play Segments and one cold start covers the batch.

Only neural models go to the cloud. Camera Motion and the Layer 2 court solve stay local. The cloud never sees the Rally Log, Calibration, `player_anchors` or `team_ends`.

Each Task Kind (`player_layer1`, later `ball`) has its own versioned output schema and cache key. Landmarks were planned as one, but are detected on the CPU instead, one frame per click ([ADR 0032](0032-landmarks-are-found-by-a-network-and-refitted-to-the-tape.md)). All Task Kinds share one upload, submit, poll and fetch path.

### 2. `pb_tokei.cloud` is the second module allowed to touch the network

This amends ADR 0009. `pb_tokei.cloud` is the only module that uploads to object storage or talks to the GPU platform. `pb_tokei.footage` stays the only module that downloads footage. `pb_tokei.player_vision` fetches model weights on first use, as ADR 0012 already says. No other module touches the network.

The operator can enter the R2 credentials in Settings in the web or desktop app. The local server stores them in a separate per-user credentials file and accepts the `PB_TOKEI_R2_*` environment variables as a fallback. The Settings API returns connection status and bucket metadata. GPU platform credentials come from environment variables or the platform's own config file. The operator can paste a Modal token in Settings, and the local server writes it to that config file (`~/.modal.toml`). The worker's R2 key is entered in Settings too, and the local server sends it straight to a Modal Secret without storing it. Credentials stay out of `state.json`, the Rally Log folder, the cache folder, browser storage, and logs. Use an R2 Object Read & Write token scoped to a dedicated bucket that holds only pb-tokei's footage and results, and keep worker credentials separate. R2 API tokens cannot be narrowed to a prefix and Object Read & Write allows listing the bucket, though it cannot change bucket settings. pb-tokei itself never lists the bucket. See [Cloud storage](../cloud-storage.md) for bucket setup.

Choosing **Track on cloud** is the explicit operator action that allows the upload. Opening a Match or queuing a local item never uploads anything.

### 3. Each queue item carries a Compute Backend

This amends ADR 0017 (Player Tracking queues Play Segments). The backend is chosen when an item is added and does not change.

- Local items keep the single worker, one Play Segment at a time.
- Cloud items go to a separate dispatcher that runs up to 4 at once.
- Each backend keeps its own order. Moving an item, and **Track all untracked** putting the playhead Play Segment first, reorder only items of the same backend.
- Cancelling a cloud item, or changing its Play Segment's bounds or Camera View, cancels the remote job and discards any result it returns.
- The dispatcher saves submitted cloud job ids in the Rally Log's cache folder, never in the Rally Log. After a server restart it picks those jobs up again and fetches their results. Local items are still lost on restart.
- Switching Rally Logs stops polling the old Rally Log's cloud jobs without cancelling them. They resume the next time that Rally Log is opened.

### 4. The Layer 1 key uses a content hash of the video

This amends ADR 0012. The Layer 1 cache key replaces the source video's name, size and mtime with the sha256 of the converted video. Local and cloud results for the same video then share one key.

The server hashes each converted video once and memoizes the hash on its path, size and mtime, as `camera_motion` already does for frame counts. A changed size or mtime only triggers a new hash. Neither is part of the key.

The key leaves out the device, because CUDA and MPS results are interchangeable. The payload records which device produced it.

### 5. Footage in the cloud is private, partial and short-lived

The local server cuts each Play Segment's range from the converted video by stream copy, with no re-encode and no downscale. A stream copy starts on a keyframe, every 30 frames in converted video, so the cut starts at the keyframe before the Play Segment's first frame and runs past its last frame. Each job carries the cut's first absolute frame. The worker maps clip frames back to Rally Log frames and samples the same frames a local run would. It uploads each range once to a private bucket under a content-addressed key. Uploaded ranges expire after 14 days. Full Matches are never uploaded.

The worker returns only the Task Kind's payload and writes it to the bucket under its cache key. The local server submits, polls and fetches. Results are not footage and do not expire. A result stays in the bucket until its cache key changes, and results under an old key are then deleted.

### 6. Cost guardrails

- A spend limit on the GPU platform, about $20 a month.
- A timeout on each job.
- At most 4 containers at once.
- Before a batch starts, the app shows a cost estimate and refuses a batch above a threshold.

The job timeout and the refusal threshold are settings in `pb_tokei.cloud`. The issue that builds the guardrails picks their defaults and records them there.

## Considered Options

- **Keep every Vision Task local:** rejected because MPS cannot track a whole Match in a time the operator will wait for, and ball tracking needs a bigger GPU.
- **Rent an always-on GPU server:** rejected because use comes in bursts, and an idle server costs more in a month than the expected GPU minutes.
- **Send Camera Motion or the court solve to the cloud too:** rejected. Both run fast enough on CPU, and they would need the Calibration and anchors, which stay on the operator's machine.
- **Track single Play Segments interactively on the cloud:** rejected because each one would pay a cold start. Interactive tracking stays local.
- **Keep the name, size and mtime key and add the device:** rejected because an upload or copy changes the mtime, so a cloud result would never match the local key.
- **Upload whole Matches:** rejected because Play Segments are the only frames a Vision Task reads, and replays and crowd shots would add upload time and storage.
- **Mint short-lived, prefix-scoped R2 temporary credentials:** rejected because minting requires a separate service holding a broader parent token outside the operator's machine, while a dedicated bucket already isolates pb-tokei's objects.

## Consequences

- Existing Layer 1 cache entries keyed by name, size and mtime no longer match and are recomputed once.
- The operator needs credentials for the bucket and the GPU platform before **Track on cloud** works. Local tracking needs neither.

[ADR 0027](0027-ball-training-on-modal.md) covers cloud-only ball training and private checkpoints.
