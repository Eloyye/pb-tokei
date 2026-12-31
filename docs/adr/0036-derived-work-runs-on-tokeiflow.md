# Derived work runs on TokeiFlow

_Extends [ADR 0019](0019-vision-tasks-may-run-on-a-serverless-gpu.md)._

The annotation server had several hand-written ways to run work that comes from the Rally Log and the footage. There were in-memory caches keyed on everything a result depends on, a thread that solved Players and dropped outdated results, two job queues with their own worker threads, and a dispatcher for cloud jobs. Each had its own rules for reuse, cancelling and failure.

[TokeiFlow](https://github.com/Eloyye/tokei-flow) is a library for exactly these rules. It is now a core dependency, and all of this work runs on it.

| Work | How it uses TokeiFlow |
| --- | --- |
| Ball path, ball events and Ball Flights | A `KeyedGraph` per Play Segment decides whether a result is current, an earlier one fits, or it must be worked out |
| Player court solve | One coordinator per Match. New detections or corrections replace a running solve, which is never published |
| Camera Motion, and Player and ball detection | A `WorkQueue` item is one TokeiFlow `Attempt`, with its progress and cancellation |
| Modal jobs | A `CloudJob` on TokeiFlow's external coordinator, which journals every submission |

- **TokeiFlow sees keys, not data.** Tracks, solves and payloads stay Python objects or files. TokeiFlow gets a hash of what each one depends on, because it copies values and limits them to 1 MiB.
- **What the app still owns.** The queue's order, pausing, the jobs suspended on quit, the HTTP API and the caches on disk. No file format changed except `cloud_jobs.json`, and an older app can still read that.
- **Preview results aren't used.** While Players are being solved, the ball path uses the Players at hand, as before. Results that depend on them get their own key and are never written to disk.
- **A Flights solve has its own graph.** It takes about half a second, and frames must not wait for it.

## Cloud jobs

A job was saved only after Modal had answered. A crash or a lost reply in between left a job running that the app knew nothing about, and tracking again could pay for it twice.

Now the job is saved first. If it can't be saved, nothing is submitted.

- **A clear refusal** ends the item with its reason, and tracking again submits a new job. Being offline, a missing deployment and a rejected token are clear refusals.
- **An unclear answer** ends the item with an error and keeps the job saved. Modal can't be asked about a job without its ID, so tracking again looks for the job's result in R2. After 15 minutes without a result, the job counts as never started. That is the longest task timeout and time to start.
- **Cancelling an unconfirmed job** can't reach it, and the app says so. The operator can then choose to submit another.
- **Cancelling** is saved before Modal is asked, and is still sent when saving fails.
- **A job ID that can't be saved** is saved at the next poll. Before, the job was cancelled at once.

Each job has its own TokeiFlow journal, stored in its entry in `cloud_jobs.json`. If another TokeiFlow version wrote it and this one can't read it, the job gets a new one and is followed as before, never submitted again. One item owns it at a time. A shared journal would refuse a new job while an earlier one for the same Play Segment is still being cancelled, which the app allows.

The spending limit stays where it was: the whole batch is priced before any item is queued. TokeiFlow's own approval step only checks that the item is still wanted just before it is submitted.

## Considered Options

- **Move only the ball and Player solves.** They gain the most. Rejected so that one set of rules covers all derived work.
- **Keep the old code behind a switch.** Rejected: two paths would need testing. The old tests ran against the new code before the old code went, and reverting the commits restores it.
- **Let TokeiFlow store results on disk.** Rejected: the existing caches are keyed well, and a second store would have to be kept in step.
- **Give TokeiFlow its own journal file.** Rejected: the job and its journal entry could then disagree after a crash.
- **Depend on TokeiFlow's Git repository.** Rejected: that builds it from source, but the desktop build accepts only packages with a hash, and the Modal image has no Rust.

## Consequences

- TokeiFlow is written in Rust and isn't on PyPI. `pyproject.toml` pins the wheels of one of its GitHub Releases, one per platform. Updating it means new URLs and a new `dependency-metadata` version there, then `uv lock`.
- The local queues gain little from TokeiFlow beyond sharing one module. Their order and pausing are still the app's.
- Cloud jobs were tested with the fake platform only. The first real batch after this change should be a small one.
