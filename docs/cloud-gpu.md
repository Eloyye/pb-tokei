# Cloud GPU worker (Modal)

**Track on cloud** runs Player Tracking Layer 1 on a [Modal](https://modal.com/) GPU instead of your computer ([ADR 0019](adr/0019-vision-tasks-may-run-on-a-serverless-gpu.md)). The worker scales to zero, so it costs nothing while idle. Local tracking needs none of this.

## One-time setup

Open **Settings > Cloud GPU** in the web or desktop app. It lists four steps and marks each one done as you finish it.

1. **Modal account.** Sign up at [modal.com](https://modal.com/), then create a token under [Settings > API Tokens](https://modal.com/settings/tokens). Paste the token ID and secret, and select **Check and save token**. The app checks the token with Modal and writes it to Modal's own config file, `~/.modal.toml`, as the active profile. If you already ran `modal setup` or `modal token new`, this step is done.
2. **Cloud storage.** Set up the R2 bucket in **Settings > Cloud storage** first. See [Cloud storage](cloud-storage.md).
3. **Worker storage key.** The worker reads clips from and writes results to the same bucket with its own key. In the Cloudflare dashboard, open **R2 > Manage API tokens > Create API token**, choose **Object Read & Write**, and scope it to the bucket. Paste the Access Key ID and Secret Access Key, and select **Check and save to Modal**. The app checks the key against the bucket and stores it in the Modal Secret `pb-tokei-worker-r2`. It is not saved on your computer.
4. **Worker.** Select **Deploy worker**. The first deploy builds the worker image, which takes a few minutes. Later deploys reuse the cached layers. The step shows whether the deployed worker matches this version of pb-tokei. After an update that changes Player Tracking, it says **Redeploy**.

### Spend limit

Set a monthly budget of about $20 in your Modal workspace settings. The app doesn't manage it. It is the backstop behind the per-job timeout and the 4-container cap.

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

## What gets deployed

The Modal App `pb-tokei-vision` has one GPU function per Task Kind, so a batch never loads another Task Kind's models. `src/pb_tokei/cloud/modal_worker.py` sets every guardrail in code:

| Setting | Value |
| --- | --- |
| GPU | L4 |
| Containers at once | at most 4 |
| Idle time before a container stops | 60 s, so one batch reuses warm containers |
| Timeout per job | 300 s. A warm worker tracks about 1 s of video per second. A 60-second Play Segment on a cold worker takes about 90 s, so 300 s is about 3 times that. |
| Model weights | downloaded into the image at build time, so a cold start downloads nothing |

The worker reads a clip from `footage/…`, runs the same `run_vision_task` entry point a local run uses, and writes the payload to `results/player_layer1/<cache key>`. A payload already under that key is kept, so a retried job does no GPU work.

The deploy is tagged with the method version, payload version and model IDs, for example `m2-p1-dfine-small-coco+vitpose-plus-small`. The App's `version` function returns the same values from the deployed code. The app compares them with its own before it submits, and refuses an outdated worker.

## Smoke test

`pb-tokei cloud smoke` runs one short range of a converted video on the deployed worker, runs the same request locally, and compares the detections. It uploads the range to R2 and costs a few seconds of GPU time. It is manual only and never runs in CI.

```bash
uv run pb-tokei cloud smoke footage/<video>.60fps.mp4 --start 30000 --end 30300
```

It passes when at least 95% of detections pair up across the two runs, with boxes overlapping by IoU 0.9 or more. A GPU and a laptop round half precision differently, so a detection scored right at the threshold can appear on one side only.

## Cold start

Measured on 3 December 2026 with Modal 1.7 on an L4: a 10-second range (601 frames, 151 sampled at stride 4) from submit until the result was in R2.

| Run | Time |
| --- | --- |
| First call after the first deploy | 39.0 s |
| Cold: no container for more than 60 s | 30.6 s |
| Warm: a container from the previous job | 10.2 s, 10.9 s |

A cold start (container start, imports and model load) adds about 20 to 30 s. That is well under the 2-minute budget in ADR 0019, so the worker doesn't use Modal's memory snapshots. A batch pays one cold start per container, up to 4.

The same range took about 7.5 minutes on an Apple-silicon laptop with MPS. The smoke run's detections matched: 1800 local, 1815 cloud, 1773 paired (97.7%), largest box difference 0.0068 of the frame.
