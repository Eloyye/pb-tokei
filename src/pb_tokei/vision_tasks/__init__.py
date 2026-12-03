"""Vision Tasks: neural model runs over one Play Segment's frames (ADR 0019).

Vendor-neutral. Nothing here imports a GPU platform or object store SDK, so the same entry point
(`pb_tokei.vision_tasks.worker.run_vision_task`) runs in-process on the `local` Compute Backend
and inside a `cloud` worker, and both produce the same payload bytes.
"""
