# A Franchise Match is worked on as one video, with one shared set-up

_Status: proposed. Extends [ADR 0005](0005-operators-edit-calibration-and-play-segments.md), [ADR 0017](0017-games-have-frame-spans.md) and [ADR 0024](0024-franchise-matches-are-set-up-from-lineups-in-fixed-positions.md)._

An MLP Franchise Match is two fixed Franchises playing up to four Matches: Women's Doubles, Men's Doubles, then Mixed Doubles twice. They come from one video with roughly one camera set-up. The app stores Play Segments and Calibrations per Match, so an operator marks and calibrates the same video up to four times. Changing Match means going Home, and the next Match opens at frame 0. Nothing shows where the other Matches are, so a Play Segment marked in another Match's stretch is saved to the open one without a warning.

## Decisions

### 1. The Matches stay separate; the workspace doesn't

Each Position keeps its own Match, with its own Teams, Discipline, Games, Player anchors and Team ends. Reports, filters and the Leaderboard are unchanged. Opening any Match of a Franchise Match opens the whole video, at that Match. The video is never cut up.

### 2. Play Segments and Calibrations belong to a Video Setup

A **Video Setup** is the Play Segments and Calibrations of one video. `matches` gains `video_setup_id`, and `play_segments`, `calibrations` and `calibration_landmarks` are keyed by it instead of `match_id`. Matches of one Franchise Match on the same video share one. Every other Match has its own, whose id is the Match's id, so PPA and APP rows keep their values.

- Code that works for one Match (Calibrate progress, Player Tracking's court solve, event rounds) reads only the Play Segments that touch the Match's Game span, and the Calibrations in effect in them. Editing Game 3's Calibration then doesn't rebuild Game 1's tracking. With no span yet, a Match reads them all.
- Calibrate itself reads the whole Video Setup, including Play Segments outside every Game.
- A Match whose footage changes, or that leaves the Franchise Match, takes a copy of the set-up or starts a new one if the video differs. A Video Setup is deleted with its last Match.

### 3. The frame decides the Match

The Match whose Game span holds the playhead is the active one. It sets the Players, Discipline, score, rule checks and where a Rally is saved. Between Games the last active Match stays on screen, and a Rally started there joins it: its Game grows to hold the Rally, and the status bar says so. Refusing it was considered, but a Game's end is often only its last Rally so far.

**Start Game N + 1 at playhead** (`Shift+Enter`) ends this Match's Game and starts the next Position's Match. There is one Game per Position and no more. ADR 0017 re-nests Rallies when a boundary moves. Across Matches that is refused, with a reason, because the Players differ: a boundary stops at the first Rally of the other Match.

The Games lane and the Rallies panel list every Match's Game. Clicking a Game in Rallies, or `Shift+PgUp` / `Shift+PgDn`, moves the playhead to its start.

Games an operator marked inside one Match move to the Matches at those Positions when the video opens, as an edit that can be undone. They stay, with a notice, if any has Rallies: those name the first Match's Players. The first Match gives its Games up only once the others have saved theirs, so a failed save leaves a duplicate, which the next open hands over again, and never a gap. Changing a reviewed Match's Games clears its Review, and the notice names it.

### 4. One undo history, separate saves

`useRecording` holds the Video Setup and every Match's Games, anchors and Team ends in one history, so undo follows the order of work. Undoing a change to another Match says which Game changed. Each Match keeps its own save queues, and the status bar shows the worst status.

Operator time goes to the active Match. Time between Games goes to the last active one.

### 5. Existing set-up is combined, not discarded

A migration combines the set-ups of a Franchise Match's Matches that share a video. Rallies, Shots, anchors and Team ends aren't touched.

1. **Game spans.** An MLP Match's Game usually covers the whole video, which ADR 0017 gives a first Game. Those spans shrink to their first and last framed Rally, or to no bounds without one. This is the rule ADR 0017's own migration used.
2. **Play Segments.** All are kept, and exact duplicates become one. Where two differ but overlap, the one from the Match whose Game span holds that stretch stays. Failing that, the lower Position's stays.
3. **Calibrations.** Keeping each one at its own start frame is wrong. A Match's earliest Calibration also covers frames before it starts, and a Match may hold one that starts in another Match's stretch. So the migration walks the kept Play Segments in order, looks up which Calibration each stretch used in its own Match, and starts a Calibration wherever that changes. **Every kept Play Segment resolves to the same Landmarks as before.** Calibrations that no Play Segment used are dropped.

`pb-tokei match preview-shared-setup` lists what would be kept, dropped or shrunk, and writes nothing. The migration copies the Rally Log beside itself before it changes anything and logs the same list.

Player detections and ball tracks are cached by video and Play Segment, so kept Play Segments reuse them. Camera Motion and the court solve are keyed by a Calibration's start frame too, so some are rebuilt.

## Steps

Each is one pull request and leaves the app usable.

1. **One workspace.** Every Match on the video in one Timeline and Rallies list, each Game in Rallies as a jump to its start, the active Match following the playhead, one history and the boundary rules. No storage change: Play Segments and Calibrations are still the active Match's.
2. **Video Setup.** The schema, the preview command, the migration and the per-Match reads. Calibrate then edits the shared set-up.

A switcher that only moved between the Matches was built first and tried. Its tabs and the Rallies panel both listed Games and meant different things, so an operator marked all four Games inside Game 1. G1–G4 tabs that only moved the playhead were tried next, and removed because the Rallies panel already does that.

## Considered Options

- **Switcher only:** rejected after trying it (see Steps). It removes the clicks, but each Match still looks like the whole video.
- **One Match holding all four Games:** rejected. Teams and Discipline would move from the Match to each Game, and every report reads them from the Match. The screen would look the same as it does here.
- **Keep set-up per Match and copy every edit to the other Matches:** rejected. Four copies can drift apart, and a failed save would leave them different.
- **Key set-up by the video's SHA-256:** rejected. It is unknown until the video is converted and hashed, and two unrelated Matches could come to share set-up by accident.
- **Discard existing MLP set-up:** rejected. The operator would repeat the work this is meant to save.

## Consequences

- An older pb-tokei can't read set-up from a migrated Rally Log. The backup is the way back.
- Label ball's search for other Matches on the same video is no longer needed within a Franchise Match.
- The Operator Time Ratio still divides each Match's time by the whole video's length, so an MLP Match's ratio reads low. This exists today and isn't changed here.
