# Record the first bounce frame on the Shot

A Shot's landing tells us where the ball touched the court. To measure when the tracker found that bounce, we need its frame too. Contact Kind describes the incoming ball, so it cannot give the time of the outgoing ball's bounce.

Store `bounce_frame` as an integer Fact alongside `contact_frame` on the Shot. It identifies the first bounce after contact and before the next contact. If the next Player volleys the ball, leave the frame Unknown, even if the operator records a projected landing. A known landing can have an Unknown frame and vice versa. Each Fact has its own Certainty.

Annotate records both frames in one pass. [The labelling rules](../annotation-ui.md#label-contacts-and-bounces) cover hidden events and the held-out Match. [ADR 0030](0030-keyframe-marks-in-checked-label-clips-are-event-ground-truth.md) later made Keyframe marks in checked Label Clips the default event ground truth. Shots remain the source for hitters and landings (`ball-events eval --source shots`).

On first open, the [schema stamp](0021-a-schema-stamp-lets-current-rally-logs-skip-migration.md) triggers a rebuild of older Shot tables. Existing Shots get a null bounce frame with Unknown Certainty. The migration preserves landings and never estimates times from tracking.
