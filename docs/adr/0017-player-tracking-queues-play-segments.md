# Player Tracking queues Play Segments across Matches

_Extends [ADR 0008](0008-one-rally-log-per-annotation-server.md) and [ADR 0012](0012-player-tracking-anchors-cache-and-settled.md). Amended by [ADR 0019](0019-vision-tasks-may-run-on-a-serverless-gpu.md): each item carries a Compute Backend, and cloud items run on a separate dispatcher._

The annotation server keeps one in-memory queue across the Matches in its open Rally Log. Each item tracks a single Play Segment and moves from queued to running, then to done, error, or cancelled. One worker takes the first waiting item, keeping inference on a single Play Segment at a time.

- A Play Segment can enter the queue when a working Calibration covers its full length. Adding an already queued or running Play Segment reuses its item. **Track all untracked** adds the eligible Play Segments for the current Match and gives the playhead Play Segment first place among the new items.
- Moving a waiting item changes its position in the shared queue. The running item keeps the worker until it finishes or is cancelled. Cancelling a waiting item removes it immediately. Cancelling a running item stops after the current sample batch and discards the partial detections. If the segment is queued again during cancellation, the retry goes to the end of the waiting queue. The worker continues with the next waiting item, including after an error.
- Changing a Play Segment's bounds or Camera View cancels the superseded work for that Play Segment. Switching Rally Logs cancels the old queue and lets its worker finish cancelling before the new queue can start. A server restart empties the queue. Completed Layer 1 detections remain available from the existing disk cache.
