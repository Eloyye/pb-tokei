# Games have stored frame spans, and a Rally belongs to the Game that holds it

_Extends [ADR 0001](0001-rally-log-is-the-seam.md) and [ADR 0005](0005-operators-edit-calibration-and-play-segments.md)._

A Game used to be only a number and its Rallies. Nothing said where on the video a Game ran, the Timeline didn't show Games, and "Start next Game" added an empty Game with no position. Operators couldn't tell which Rallies belonged to which Game, and nothing stopped a Rally in Game 2 from sitting between two Rallies of Game 1 (#134).

## Decisions

### 1. A Game stores `start_frame` and `end_frame`

`games.start_frame` and `games.end_frame` are inclusive frame bounds, like a Rally's and a Play Segment's. Both are set or both are `NULL` while the Game has no bounds yet. The table checks `start_frame >= 0`, `start_frame <= end_frame` and that both or neither are set. `check_games` also checks that bounded Games don't overlap and follow Game number order, skipping Games with no bounds. Gaps between Games are allowed for timeouts and breaks. The `/games` API carries both bounds in each direction, and the frame-outside-the-video check covers them.

The bounds are stored, not derived from the Rallies, because they mark where the Game is on the video before its Rallies are annotated, and because a Rally outside them has to be visible as a mistake rather than quietly stretching its Game.

### 2. Which Game a Rally belongs to follows its frames

The Rally Log still nests Rallies inside Games. Whenever an edit moves a Rally (`Shift+I`, `Shift+O`, `⌘K`, an edge drag) or a Game boundary (an edge drag on the Games lane, Start Game N + 1, Merge into previous Game), the annotation app re-nests every framed Rally into the Game whose span holds it. An open-ended Rally counts by its start. A Game's moved Rallies are renumbered 1..N in frame order, and side-out facts that aren't Observed are recomputed from the first changed Rally, so a Rally that becomes a Game's first opens at 0-0-2.

A framed Rally that no Game holds, because it straddles a boundary or falls outside every Game, stays in its Game, and the Issues lane flags it (decision 4).

### 3. Unseen Rallies move with the framed Rally before them

An Unseen Rally has no frames to place it. It moves with the framed Rally just before it in its Game. One before every framed Rally of its Game moves with the first framed Rally after it, so an Unseen Rally at the very start of the Match stays with that Match's first framed Rally. A Game with no framed Rallies keeps its Unseen Rallies where they are.

The anchor is looked for within the Rally's own Game rather than across the whole Match. Otherwise an Unseen first Rally of Game 2 would join Game 1's last Rally on the next edit.

### 4. Game bounds are checked by rule, never enforced at entry

`checkMatch` reports three issues in the Issues lane, on the Rally's frames row:

- a framed Rally that straddles a Game boundary is Red;
- a framed Rally that falls outside every Game is Red;
- a Game with no bounds yet is Amber, flagged on its first Rally. Its framed Rallies aren't also flagged as outside every Game, since the remedy is the same.

Like every rule check (ADR 0003), these never block saving or Mark Done.

### 5. Editing Games

- A Match's first Game runs over the whole video when its length is known.
- **Start Game N + 1 at playhead** (`Shift+Enter`, or the Games lane menu) ends the current Game on the frame before the playhead and starts the new Game there, running to the next Game's start or the end of the video. Re-nesting then moves the framed Rallies after the playhead, and their Unseen neighbours, into the new Game. It is blocked with a reason while the playhead is inside a Rally (`start < playhead ≤ end`). A Game with no bounds gets them from its first framed Rally.
- Dragging a Game edge stops at the neighbouring Game and at the Game's other edge. A drag that would cut a Rally in two stops at the edge of that Rally it reaches first. A drag can still pass a whole Rally, which leaves it outside the Game for the Issues lane to flag. Game edges snap to nearby edges and the playhead like every Timeline edge, and other edges snap to Game edges.
- **Merge into previous Game** extends the previous Game's end over this Game, appends this Game's Rallies to it and renumbers the Games.
- **Delete Game** stays limited to empty Games.
- Every Game edit is one undo step.

## Migration

An existing Game's bounds run from its first framed Rally's start to its last framed Rally's end. A Game with no framed Rallies gets no bounds. Where those spans would overlap an earlier Game, which older logs allowed, the later Game gets no bounds instead, so the log still opens. The Amber warning and the Red outside-every-Game errors then point the operator at it.

## Considered Options

- **Derive Game spans from their Rallies:** rejected because a Game would have no position until its first Rally was framed, and a stray Rally would silently stretch its Game instead of being flagged.
- **Store a Game number on each Rally and drop the nesting:** rejected as a larger change to the Rally Log's shape (ADR 0001) for no gain: re-nesting on every edit keeps the nested shape consistent with the frames.
- **Split a Rally when a Game boundary is dragged into it:** rejected because a Rally is never split across Games. Stopping at its edge keeps every Rally whole.
