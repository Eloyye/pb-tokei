# Annotation app UI

The layout, look and interaction model of the annotation app (`pb-tokei annotate`). Every annotation frontend feature builds on it: Calibration and Play Segments (#10), Player positions (#11), Rally and Shot entry (#12), rule checks (#13), operator time (#14) and the Assisted Annotation review (#30).

A clickable prototype with sample data and working keys lives in [design/annotation-prototype.html](design/annotation-prototype.html). The prototype shows the Dark theme. Where this document and the prototype disagree, this document wins.

## Principles

- **Premiere-style editor.** Dense and panel-based. It is a pro tool used for hours, not a web form.
- **Rally by Rally.** The operator works on one Rally at a time and moves to the next with one key. The timeline gives orientation across the whole Game.
- **Keyboard first, modeless.** The default Shot bindings act on the current Shot without an edit mode. Use the pointer to navigate, edit the Court diagram and adjust frames on the Timeline.
- **Facts show how we know them.** Every Rally Log value shows whether it is Observed, Inferred or Unknown, using one visual rule everywhere.
- **Derived things are visibly derived.** Shot Type, Rally Phase and Team Status appear read-only and labeled as computed (ADR 0003).
- **Nothing blocks.** Rule checks flag; they never stop saving or moving on.

## Target

- Chrome on one desktop monitor at least 1440 px wide. Below about 1280 px no layout effort is made. The prototype stacks panels on narrow screens only so it can be viewed at all.
- Dark (default), Light, and Follow system apply across the app. The Monitor and video area stay black in every theme. See [ADR 0019](adr/0019-settings-are-per-browser.md).

## Appearance

In **Settings → Appearance**, choose **Default**, **High contrast**, or **Colour-blind safe**. Each palette follows the active light or dark theme. High contrast strengthens panel borders and dividers and targets the WCAG 7:1 ratio for body text. Colour-blind safe adapts Okabe–Ito hues for Team, gender, and status colours. [Okabe–Ito colour palette](https://jfly.uni-koeln.de/color/#pallet)

Set Team A, Team B, or Accent to a custom colour. Each picker has its own reset to the active palette. Settings warn when a custom colour falls below 3:1 against the panel background or when the two Team colours are too similar.

To check the Colour-blind safe palette, open a synthetic Match and choose **Colour-blind safe**. In Chrome DevTools, open **Rendering** and select the deuteranopia, protanopia, and tritanopia options in turn under **Emulate vision deficiencies**. Compare the Team and status colours side by side in Light and Dark. The browser check rendered swatches from the running app's Team and status colours over the Match Report and captured each simulated view. [Chrome DevTools Protocol emulation](https://chromedevtools.github.io/devtools-protocol/tot/Emulation/#method-setEmulatedVisionDeficiency)

## Accessibility

In **Settings → Accessibility → UI scale**, choose 90%, 100%, 110%, 125%, or 150%. The default is 100%, where the smallest text is 11 px.

The setting updates the root font size live and applies on load before the app mounts. Resizable panel sizes and their minimum and maximum limits scale with the UI, and resetting the layout keeps the chosen scale.

## Ball model

In **Settings → Ball model**, choose any registered ball model. The menu lists each model ID, its detection threshold, and which model is the default. The app reads and writes `ball_model.json`, so it stays in sync with `pb-tokei ball-model use`.

Changes apply live, so you do not need to restart `pb-tokei annotate`. When the active model has cached points for the playhead's Play Segment, the Monitor shows those points and the Timeline updates its ball event ticks. When the active model has no cached points for that Play Segment, the Monitor hides points from other models and shows **Track ball**.

The app labels the producing model ID on the Monitor ball overlay, Timeline event ticks, **Calibrate → Ball**, and **Label ball** proposals. When you change the model in **Label ball**, proposals reload for the new model and any watch pass from the previous model resets.

If `ball_model.json` names an unknown model, the app falls back to the default model. A warning appears in **Settings → Ball model**, on the Monitor ball overlay, in **Calibrate → Ball**, and in **Label ball**. Select **Use default** in **Settings → Ball model** to save the default model and clear the warning.

## Frame

```
┌ pb-tokei  Home › Tournament › Teams      Calibrate · Annotate · Review       ⚙   ? ┐
├──────────────── Monitor ─────────────────────────┬─ Court ───────────┤
│                                                  │                   │
│                                                  ├─ Inspector ───────┤
│                                                  │ Shot | Rally      │
├─ Rallies ─┬──────────── Timeline ────────────────┴───────────────────┤
│ G1 R1 ✓   │ overview  ▬ ▬ ▬ ▬ ▬ ▬ ▬ ▬                                │
│ G1 R2 ●   │ ruler + playhead                                         │
│ G1 R3 ○   │ Segments / Rallies / Shots / Issues                      │
├───────────┴──────────────────────────────────────────────────────────┤
│ Saved · message · Active 14:32 · Ratio 0.19 · ● 2 issues · ? shortcuts│
└──────────────────────────────────────────────────────────────────────┘
```

- **Top bar.** Holds the brand, a breadcrumb (`Home › Tournament › Teams`), the workspace tabs in the center, and on the right the open Rally Log's filename (full path on hover; click it to switch Rally Log, see below) and the **Settings** gear next to the `?` button. Settings opens a dialog over the current page and applies changes live. A menu on its left picks one section at a time: Appearance, Accessibility, Cloud storage, Cloud GPU, Ball model, or Data. Press `Esc`, click **Close**, or click outside the dialog to close it. A click outside leaves the dialog open while a form holds unsaved values, and instead shows that form. Sections with unsaved values carry a dot in the menu. There is no menu bar. The active workspace uses the accent color and an underline.
- **Franchise Match.** The Matches of a Franchise Match that share a source video open as one: one Timeline, one Rallies list with Games 1 to 4, and one undo history ([ADR 0037](adr/0037-a-franchise-match-shares-one-video-setup.md)). Each Game is still saved as its own Match.
  - **The playhead decides the Game.** Entering Game 2 switches the Players, score, set-up and highlighted Rallies card to Game 2's. Between Games, the last one played stays active; a Rally started there joins it, and the status bar says how far that Game now reaches.
  - **Jumping to a Game.** Click its header in Rallies, or step through them with `Shift+PgUp` / `Shift+PgDn`. The playhead goes to where the Game starts in the Games lane. A Game that hasn't started has **Start here** in Rallies. On Label ball and the report, which show one Match at a time, the keys open the previous or next Game's page. A Game on another video opens from the Matches list.
  - **Exactly the Franchise Match's Games,** in order and never overlapping. **+ Game** starts the next one, and there is none after the last.
  - **Play Segments and Calibrations belong to the active Game** for now. Other Games' Play Segments show dimmed; click one to go there.
  - **Games marked inside one Match** ("+ Game" used in Game 1) move to their own Matches when the video opens, as one undo step. The status bar names any Game that needs Review again. If one of them already has Rallies, all stay where they are and the status bar says so, because those Rallies name Game 1's Players.
- **Panels** have a 28 px header with tab labels, and are separated by 4 px gutters. The panel last clicked gets a 1 px accent outline (Premiere's focused panel).
- **Resizing.** Three splitters set the right column width, bottom row height, and Rallies panel width. Sizes are stored per browser in Settings.
- **Panel swap.** In Annotate and Review, click **⇄** in either the Court or Monitor header or press backtick (`` ` ``) to put the Court in the wide left slot and the Monitor above the Inspector. Settings stores the swap per browser. Calibrate always shows the Monitor in the wide slot.
- **Status bar** (24 px), left to right:
  - save state
  - the last action or hint
  - in Review only, the confidence threshold slider
  - `Active m:ss` or `Active h:mm:ss`, dimmed while idle. Hover to see the Calibrate, Annotate, and Review totals.
  - `Ratio 0.19`, with the full broadcast length in its tooltip. In Assisted mode or Review, it shows `Ratio 0.19 / 0.25` in green within budget or amber over it. A known broadcast length and zero active time show `0.00`. An unknown broadcast length shows `—`.
  - Match-wide issue counts across all Games (red and amber, or `No issues`) in Annotate and Review; clicking cycles to the next rule issue (`F8` / `Shift+F8`)
  - the `?` hint

- **Quit bar** (desktop app only). Quitting while a Play Segment is being tracked or footage is being converted shows a bar below the page on every screen. It says **Quitting after this segment**, with a progress bar and a line such as `52% · 24 queued resume next time`. The app quits when that work finishes. **Quit now** quits at once, so the work in progress starts over next time. **Don't quit** keeps the app open and the queue going (ADR 0019).
- **Rally Log picker.** A modal opened from the Rally Log's name. It shows the open Rally Log and up to 10 recent ones (the open one and missing files can't be chosen; missing files carry an amber `missing` pill). In a browser it has a path field, prefilled with the open Rally Log's folder, with **Open** and **New Rally Log** buttons. In the desktop app, **Open…** and **New Rally Log…** buttons open native file dialogs that start in that folder, and choosing a file switches at once. Cancelling a dialog changes nothing (ADR 0020). Choosing one waits for queued saves ("Saving changes…"), and refuses with the save's error if any save is retrying or was refused. After saves land, the picker gives the operator time flush up to two seconds before opening the Rally Log. On success the app goes Home on the new Rally Log. The picker opens by itself when no Rally Log is open, and the header then reads `No Rally Log` in amber. When another tab has switched the Rally Log, the name becomes an amber **Rally Log switched elsewhere: reload**.

## Workspaces

The workspace tabs are how the operator switches jobs. Calibrate, Annotate and Review use the same frame. **Label ball** has its own layout (see [Label ball](#label-ball)).

| Workspace | Right column in the default layout | Timeline | Notes |
|---|---|---|---|
| **Calibrate** (#10, #11, #51, #266, #267, #277) | Three tabs: **Landmarks**, **Players** and **Ball**. Under **Landmarks**: the Calibration in effect at the playhead (an **Auto-detect** button, mini court, 12-Landmark checklist with leave-one-out errors in feet, and one-click re-anchoring when tracking is lost at the playhead), the Camera Motion queue with each Play Segment’s state, running progress, **× Cancel**, reordering (drag or **↑**, **↓**, **Move to front**), per-row **Retry** or **Track**, and clickable unmapped ranges below, then every Calibration of each Camera View (click to seek, × to delete, **Use here**). Under **Players**: a shared Player Tracking queue with each Play Segment’s state, Compute Backend (Local or Cloud), active compute device, and progress. **Run on** picks the Compute Backend for the queue actions in Players and Ball and is kept in Settings; Local is the default, and on Cloud **Track all untracked** reads **Track all untracked on cloud**. Before a cloud batch queues, the app shows the estimated cost and wall-clock time for confirmation. If the estimate exceeds the per-batch limit in **Settings > Cloud GPU**, the server refuses the batch with no one-click override. See [Cloud GPU spending guardrails](cloud-gpu.md#spending-guardrails). A cloud item shows its phase (Uploading, Submitted, Running, Fetching), runs alongside the local item, up to 4 at once, and resumes after a server restart without being submitted again (see [ADR 0019](adr/0019-vision-tasks-may-run-on-a-serverless-gpu.md)). Tick untracked rows and press **Track selected (n)**, or press **Track all untracked**. Only rows a working Calibration covers can be ticked. The playhead's Play Segment runs first, and on Cloud one cost confirmation covers the whole selection. **× Cancel** works in every phase. Drag waiting Play Segments or use **↑**, **↓**, and **Move to front** to reorder them among items on the same Compute Backend; 4-Player checklist showing Zone, Settled, certainty, and active selection; 1-click **Swap A**, **Swap B**, and **Swap ends** buttons acting from the playhead forward; interactive Court diagram preview; and clickable lists of anchors and end changes (click to seek, × to delete). Under **Ball**: ball tracking for Main View and Sideline View Play Segments. Each row shows its state (Untracked, Queued, Running or the cloud phase, Done, Error), **× Cancel**, and the same reordering among items on the same Compute Backend. Tick untracked rows and press **Track selected (n)**, or press **Track all untracked**. The playhead's Play Segment runs first. On Cloud, one cost confirmation covers the whole selection. When the playhead's Play Segment has no ball points, a bar reads "Ball not tracked for this Play Segment" with **Track now**. Ball tracking doesn't count toward Calibrate being done | Segments track editable (with amber hatching on unmapped Camera Motion ranges); Issues track shows clickable amber bars for unmapped ranges; Rallies and Shots dimmed | Under **Landmarks**: Landmarks are clicked on the Monitor with a 4× magnifier and lens-corrected court template; `A` auto-detects, `Tab` skips, `V` marks not visible, `C` confirms carried-over clicks, `X` clears, `N` starts a new Calibration. Under **Players**: detected person boxes, foot dots, and Player labels render over the Monitor for 1-click/1-drag anchoring (see [Player positions and anchoring](#player-positions-and-anchoring)). Under **Ball**: clicks place nothing on the Monitor. On all three tabs, the Monitor header includes a toggleable read-only **Ball** overlay (dot and ~0.5 s trail on Play Segment frames, dashed where the ball is estimated, as behind a Player who hits it, plus recent contact and bounce markers, stored per browser in Settings). Play Segment keys (`Shift+I`/`Shift+O`, `⌘K`, `1`/`2`, `Backspace`, `Esc`, and edge drags) work on all three tabs. |
| **Annotate** (#11, #12, Gold) | Court diagram (the selected Shot's recorded positions, or live tracked Players when no Shot is selected) + Inspector | All tracks | Monitor header includes toggleable **Players** (boxes, foot dots, labels) and read-only **Ball** (dot and ~0.5 s trail on Play Segment frames, dashed where the ball is estimated, as behind a Player who hits it, plus recent contact and bounce markers, stored per browser in Settings) overlays plus quick **Swap A**, **Swap B**, and **Swap ends** controls; parked on the selected Shot's contact, Swap A / Swap B also swap those teammates on that Shot. A whole Game is entered with the keyboard (see [Keymap](#keymap)), apart from landing clicks on the Monitor or Court diagram. `Enter` marks the Rally Done. |
| **Review** (#30, Assisted) | Court + Inspector | All tracks; Shot markers with low-confidence fields get an amber dot | Low-confidence fields get an amber outline and a percentage. `N`/`Shift+N` move between them. `Enter` accepts the Rally. Threshold slider in the status bar. |
| **Label ball** (#248, #292, #293) | Ball labels panel: the playhead frame's proposal, label, source and mark; proposal review progress; Label Clips with `labelled/total`, Camera View tag, a finished mark, their split and tags, an **Events checked** box with the clip's contact and bounce counts, and × to delete; the **Test video** flag; Main View and Sideline View Play Segments with their ball tracking state and **Track ball**; and the key legend | None | Review cached ball proposals in bulk, or place Keyframes and fill the frames between them. `Shift+I` / `Shift+O` set a Label Clip's start and end. `Shift+A` accepts reviewed proposals, `P` previews what it will write, and `N` jumps to unlabelled Suspect Frames first. Refused on a Gold Set Match. |

Each key's meaning is set by the workspace. If a binding conflicts with another action in the same workspace, Settings offers **Replace** to unbind the other action or **Cancel** to keep the existing bindings.

In Calibrate, **Auto-detect** (`A`) finds the court on the frame at the playhead and fills only the remaining Landmarks of the Calibration in effect, making one first as `N` would. Landmarks it finds are placed on this frame. Landmarks outside the frame are marked not visible. The rest read "click on video" in amber, and the selected one gets a dashed amber ring where the court fit expects it. Four or more clicks already on this frame say where the court is, and any click says which way round. Drag any marker that looks off. The line under the button says what it placed, and its undo icon puts the Calibration back as it was. When no court is found, nothing is saved. The first use downloads the Landmark model. See [ADR 0032](adr/0032-landmarks-are-found-by-a-network-and-refitted-to-the-tape.md).

In Calibrate, **Split Play Segment at playhead** (`⌘K` or `Ctrl+K`) ends the first Play Segment on the previous frame and starts the second on the playhead frame. Both keep the original Camera View. The edit autosaves and `⌘Z` undoes it in one step. Calibrate automatically rebuilds missing Camera Motion. Tick either half and press **Track selected (n)**, or press **Track all untracked**, in the Players tab. If a Calibration fit fails to reload, select **Retry Calibration fits** in the status bar. A split works from the frame after the start through the last frame. If the command is unavailable, the status bar explains why.

Annotate and Review share the saved panel swap. In the small slot, the Monitor shows timecode in its header and keeps its playback controls. In Annotate it also keeps **Players**, **Swap A**, **Swap B**, and **Swap ends**. Click it to bring the focus outline to the Monitor.

## Label ball

Label ball makes training and test data for the ball model. It is not part of annotating a Match, so it records no operator time and doesn't count toward the Operator Time Ratio. A Match in the Gold Set, or one sharing its video with a Gold Set Match, shows a refusal instead, because the Gold Set only measures the system. Labels are stored per video ([ADR 0023](adr/0023-ball-labels-live-in-their-own-sqlite-file.md)). When several Matches share a video, as the games of an MLP Franchise Match do, Label ball shows the whole video from any of them: every Label Clip, and every Match's Play Segments. Label each clip once. Track the ball on another Match's Play Segment from that Match.

- **Label Clips.** `Shift+I` marks a Label Clip's start at the playhead and `Shift+O` its end, which adds the clip. A clip lies inside one Main View or Sideline View Play Segment, never overlaps another, and is at most 3,600 frames (a minute). A position clip is finished once every frame has a label. Only finished position clips are exported (`pb-tokei ball-labels export`).
- **Proposals.** The ball model's cached point shows as a hollow ring. Ball tracking is optional: on an untracked Play Segment, Label Clips, Keyframes and fill-in work as usual, the Proposal row reads "Ball not tracked", and labels record no proposal and no model, as on the test video, so a Keyframe is always `changed`. Reviewing proposals, Accept preview and bulk accept need the Play Segment ball-tracked. The page tells the server, label by label, whether it showed proposals, so a label made blind records no proposal even if tracking finished elsewhere meanwhile. Tracking a Play Segment later leaves its earlier labels as they were.
- **Track ball.** Press **Track ball** on an untracked Play Segment bar in the timeline, or use Calibrate's Ball tab. The button follows the shared **Run on** setting. On Cloud it reads **Track ball on cloud** and first shows the cost confirmation for that one Play Segment. While the run is active, the bar shows Queued, Running, or Error. When the run finishes, the bar reads Ball tracked without a reload. Neither `Shift+I` nor `Shift+O` starts tracking.
- **Review by exception.** Select a Label Clip and play every frame at 0.5× or slower. The Monitor draws the model's proposals as a dashed trail within 30 frames of the playhead, with amber diamonds at Suspect Frames. The trail and diamonds after the playhead are dimmed, because the ball hasn't reached those frames yet. A Suspect Frame has confidence below 0.7, departs from the path fitted to proposals up to four frames on each side by more than 8 pixels at 1080p, borders a detection gap, or lies within three frames of a sharp turn. Label ball also flags missing proposals next to detections, including at the ends of the clip. The distance threshold scales with the video's height. Ball tracking flags more on the server, because a decoy such as the net base or a court corner can fit its neighbours: a frame whose detection Layer 2 drops, a frame Layer 2 fills in without a detection, a frame on a Layer 2 track of fewer than 10 detections or within two frames of either end of a track, and five or more proposals in a row that don't move. The panel's **Suspect** line names every reason for the playhead frame. Once you label a Suspect Frame as a Keyframe, your label is the answer: the frame loses its Suspect Frame badge and diamond, the proposal ring is dimmed and dashed (kept so you can compare), and the **Suspect** line reads "Doubted, settled by your label", with the reasons in its tooltip. Clearing the label brings the doubt back.
- **Watch pass.** **Review proposals** counts frames played at 0.5× or slower. You can pause and resume, or replay a missed frame. Seeking, stepping, and faster playback earn no credit. Leaving Label ball clears the pass.
- **Bulk accept.** Once the watch pass is complete, press `Shift+A` or select **Accept reviewed frames**. Unlabelled frames outside the suspect set take the proposal as a `visible` point or an `absent` label where the model found nothing. These `bulk_accepted` labels count toward training data and stay in place when fill-in runs. One undo removes the whole batch. Press `N` to visit the remaining unlabelled Suspect Frames and label them by hand. The server refuses a bulk-accepted label on a frame ball tracking doubts. `pb-tokei ball-labels recheck` clears bulk-accepted labels that ball tracking now doubts, so those frames are labelled by hand; `--dry-run` only reports them, and Keyframes are never touched. The test video uses manual labelling and refuses bulk acceptance.
- **Accept preview.** Press `P` or tick **Show what ⇧A will write** to see what bulk accept would write, frame by frame, before you press `⇧A`. It works before the watch pass is done and saves nothing. Each browser keeps the setting. The Monitor hides the proposal ring, the dashed proposal trail and the Suspect Frame diamonds. A would-be accepted ball is a dot in the accent colour, and a would-be accepted absent frame reads `NO BALL (on accept)`. Saved labels look as usual, and the path near the playhead runs through both, so it shows the clip as it will be after `⇧A`. An unlabelled Suspect Frame shows only the badge `Left for you (suspect)`. On the Frames lane, frames that would take a ball are in the accent colour, and frames that would take no ball are paler. Suspect Frames stay red. The panel counts the playhead clip's outcome, for example "On accept: 412 ball · 38 no ball · 27 left for you". Keys and clicks label as usual, and the preview follows each edit. The preview is unavailable on the test video, on an untracked Play Segment, and outside a Label Clip; the checkbox's tooltip and the status bar say why.
- **Labels.** Each frame is `visible` with a point, `occluded` with an optional estimated point, or `absent`. The label shows as a solid marker: green when visible, a dashed amber ring when occluded. `NO BALL` marks an absent frame.
- **Keyframes.** Every label the operator places by hand is a Keyframe. Label contacts, bounces, the frames where the ball disappears or reappears, and about every 6th frame in flight.
- **Fill-in.** Label ball fills each unlabelled frame between two Keyframes along a smooth curve in image coordinates, fitted through the neighbouring Keyframes: a quadratic where there are enough of them, a line where there aren't. Filled frames are `visible`, or `occluded` when both Keyframes around them are. Nothing is filled next to an `absent` Keyframe or one with no point, so keyframe where the ball leaves and comes back. Fill-in only writes unlabelled frames and its own filled ones. Moving or deleting a Keyframe refits the filled frames around it, in the same undo step. Labelling a filled frame by hand makes it a Keyframe, and `A` on a filled frame keeps it where it is as a Keyframe. `Backspace` on a filled frame does nothing, because the fill would come straight back.
- **Repeated frames.** Footage padded to 60 fps shows some pictures on two or three frames in a row ([Repeated Frame](../GLOSSARY.md)). Fill-in gives every frame of one picture the same label. Where one of them has a Keyframe, the others copy its state and point but not its contact or bounce mark, even when the clip has no other Keyframe. An `absent` Keyframe, or an `occluded` one with no point, isn't copied, so label each of its frames. Any other picture between two Keyframes takes one position on the curve, which moves evenly from picture to picture rather than from frame to frame. Keyframes and bulk-accepted labels on a repeated frame stay as they are. Labels already saved change only when an edit refits their clip. The first time you open a clip on a Play Segment, the app reads its video to find the repeats. That can take a few seconds on padded footage, and labels can't be placed until it finishes. Footage without repeats fills frame by frame as before. Bulk accept and Accept preview still take each frame's own proposal, so two frames of one picture can get slightly different points.
- **Placing.** While the video is paused, a 4× magnifier follows the pointer over the Monitor, with a crosshair at the point a click places. It copies the video's own pixels, so no marker covers the ball in it. Holding `H` hides every marker on the Monitor (proposal, label, path, trail and Suspect Frame diamonds) until it is released.
- **Drawing.** A filled frame shows as a small dotted ring instead of the solid Keyframe marker. The clip's path within 30 frames of the playhead is drawn as a line, with solid dots at Keyframes and hollow dots at filled frames, so the curve can be checked at a glance. A marked Keyframe is tagged `C` or `B`.
- **Marks.** `C` toggles a `contact` mark and `B` a `bounce` mark on the playhead Keyframe; the other mark is replaced. In **Review events**, a mark on a filled position makes it a Keyframe. An absent ball cannot take a mark. Fill-in never crosses a mark: the path on each side is fitted separately. Marks are the ground truth for [event scores](#label-contacts-and-bounces) once the clip's events are checked.
- **Events checked.** In **Ball labels**, `E` or the clip's **Events checked** box, says every contact and first bounce in the Label Clip is marked. Only checked clips are scored, and an unmatched detection in one is a false positive, so check clips with no events too. Adding, moving or removing a mark in the clip, or moving its edges, clears the box ([ADR 0030](adr/0030-keyframe-marks-in-checked-label-clips-are-event-ground-truth.md)).
- **Hard-case tags.** `1` Fast, `2` Lob top, `3` In front of player, `4` Serve and `5` Net dink toggle that tag on the Label Clip at the playhead. A clip's row lists its tags.
- **Test video.** The **Test video** checkbox flags this Match's video as the test video. At most one video holds the flag; on any other Match the checkbox is off, disabled, and names a Match using the flagged video. On the test video, Label ball shows no proposals (the Proposal row reads "Hidden on the test video"), and ball tracking is never consulted. Its labels record no proposal and are `changed` (Keyframes) or `interpolated`, so the test set stays neutral between ball models. A video with labels made against proposals can't take the flag; the status bar shows the refusal.
- **Splits.** Every Label Clip on the test video is `test`. A clip on any other video is `val` when a hash of its clip id falls in the lowest 10%, else `train`. The split is computed, never stored, and shows on the clip's row once the server reports it.
- **Keys.** These are fixed and listed in the panel. `A` accepts what's shown as a Keyframe (the existing label, else the proposal, else absent where the model found nothing) and moves to the next frame. A click on the Monitor places a visible point, and a click on a labelled frame moves its point. Holding `H` hides the markers. `P` toggles Accept preview. `O` marks occluded and moves on. The estimate is the point of the frame's own Keyframe or filled label, else the point of a visible Keyframe on the frame before or after, else none. It is never the model's point, as a proposal or a bulk-accepted label, which on a frame where the ball is hidden is often a decoy. `X` marks absent and moves on. Moving on stops at the clip's last frame. `C` / `B` toggle a contact or bounce mark, `E` toggles **Events checked** in **Ball labels** or checks and advances in **Review events**, and `1`–`5` toggle hard-case tags. `Backspace` clears the frame's label. `N` visits unlabelled Suspect Frames first, then any other unlabelled frames in the clip. `←` / `→`, `Space` and `/` work as in the other workspaces.
- **Source.** A Keyframe equal to the proposal (visible at the proposed point, or absent where the model found nothing) is `confirmed`. Any other Keyframe is `changed`, as is every Keyframe on the test video or made while its Play Segment was untracked. Filled frames are `interpolated`. Proposals accepted with `Shift+A` are `bulk_accepted`. Each label keeps the proposal and model it was made against, so the stand-in model's error rate can be measured.
- **Saving.** Labels autosave to `ball_labels.sqlite` beside the Rally Log, keyed by the converted video's sha256 and the frame. A ball `METHOD_VERSION` bump never touches them. `⌘Z` / `⇧⌘Z` undo and redo, and each undo saves too. If the server refuses an edit, the other Label Clips still save. An alert in the panel gives the reason and a **Try again** button, and leaving the page asks first.
- **Export.** `pb-tokei ball-labels export` writes TrackNet's columns first, then adds `split`, `tags`, and `camera_view` to `clips.csv` and `source` and `mark` to each `Label.csv`.

## Home

Home opens with the Continue Match selected. This is the unfinished Match with the most recent recorded operator session. When no unfinished Match has a session, Home selects the newest unfinished Match by date. When every Match is Done, it selects the newest Match.

The left panel groups Matches by Tournament and shows each Tournament's date range. Tournaments are ordered by their newest visible Match, and Matches within each Tournament are newest first with undated Matches last. Each row shows the Match Stage, Teams, and Rallies Done out of the total. A dot in the accent color marks the Continue Match. The filter matches Player, Team, Tournament, and Franchise names. Stage counts reflect the name filter.

The selected Match's detail pane shows the Tournament, Teams, Stage, Annotation Mode, and video status. Click the Match date to edit it inline. A valid date saves immediately and clearing the date leaves it as it was. The side column shows Players and handedness, the Pipeline, operator time by workspace, and the Operator Time Ratio. Divide operator minutes by full broadcast minutes. Assisted Annotation has a 0.25 budget under ADR 0004. Gold Annotation has no time budget. The ratio uses the saved broadcast length when footage is offline. The Pipeline's Calibrate step counts the Play Segments that are mapped (a Calibration with a working fit covers the whole segment) and tracked (Player Tracking's Layer 1 cache exists), e.g. `14/14 mapped · 10/14 tracked`, and is done only when the Match has Play Segments and every one is both.

| Match Stage | Condition | Primary action |
|---|---|---|
| Needs video | Converted footage is unavailable | **Fetch video**, **Convert video**, or **Retry fetch** opens the Annotate fetch panel. While a job is active, the action shows progress and is disabled. |
| Calibrate | Video is ready and the Match has no Calibration | **Calibrate** |
| Annotate | No Rallies yet, or some Rallies are unfinished | **Annotate** or **Resume** |
| Review | Assisted Match with all Rallies Done and Review outstanding | **Review** |
| Done | All steps are complete | **Report** |

For an Assisted Match, **Mark Match reviewed** in the Review status bar confirms the saved Rallies once the video is playable, Calibrate is done (every Play Segment is mapped and tracked), and every Rally is Done. Editing the Games, changing Match Players, or replacing the full Match record clears the confirmation. Inline date edits preserve it. Gold Matches skip Review.

The resume point is the first unfinished Rally in Game and Rally number order, including an empty Rally before an In progress Rally. It appears next to the primary action and uses the accent color in the Games strip. Opening Annotate from Home selects that Rally and seeks to its start frame when one exists. The clickable preview shows that frame from the converted video. For an Unseen Rally or a Match without a resume point, it shows the first frame. If footage is unavailable, the preview shows a court diagram, the next action or live progress, and the terminal command when video is missing.

| Input | Action |
|---|---|
| `J` / `K` or `↓` / `↑` | Select the next or previous visible Match |
| `Enter` | Open the selected Match's primary action |
| `E` / `R` | Edit the selected Match or open its Report |
| `N` | New Match |
| `/` | Focus the Match filter |
| `Esc` / `Enter` in the filter | Leave the filter |
| `1`–`6` | Select All, Needs video, Calibrate, Annotate, Review, or Done |

## Operator time

The clock starts idle in Calibrate, Annotate, or Review when the video is ready. Label ball has no clock. It tracks keyboard presses, pointer presses, scrolling, and form input in a focused, visible Match window. Pointer movement and playback alone leave the clock idle. The clock stays idle on Home, on New Match, and while footage is fetching or unavailable.

The Active display ticks after the first deliberate input. Each subsequent input within two minutes commits the time since the previous input. Two minutes of inactivity, a hidden tab, lost window focus, or leaving the workspace pauses the clock and removes the uncommitted interval. The next input starts a fresh interval. Changing workspace starts a new session and carries forward the Match's totals.

Committed time saves in the background every 15 seconds during activity and when pausing or leaving. The Rally Log picker and page close also flush it. These writes run independently of the save indicator and the annotation undo history.

## Monitor

Follows Premiere's Program Monitor:

- Black viewer.
- Camera View tag top-left: `MAIN VIEW`, `SIDELINE VIEW`, or `NOT A PLAY SEGMENT` in amber.
- Frame number bottom-left, large and monospace, with HH:MM:SS:FF timecode under it in the accent color.
- Bottom-right: playback speed (amber when below 1×), the Rally's frame range, and the play state.
- A transport row under the viewer:
  - left in Calibrate, Annotate and Review: step through speeds with −/+ or drag across the five marks. Hover or focus the speaker for volume, or use the arrow on touchscreens. Click the speaker to mute and click again to restore the volume.
  - center: previous Rally, previous Shot, frame back, play, frame forward, next Shot, next Rally
  - right in Annotate: Rally start, Rally end, add Shot
  - right in Calibrate and Review: `/` go to hint

Playback pauses at the selected Rally's end frame when playback started at or before it, unless the Rally is Done. `Space` there replays the Rally from its start; once it is Done, `Space` plays on. Seeking outside the Rally is always allowed so its bounds can be moved.

## Court diagram

A top-down Court with an orientation toggle in its header. Settings stores the orientation for each slot per browser. The side slot starts vertical, with the Main View camera's near end at the bottom and Team names above and below. The wide slot starts horizontal, with the near end on the right, the camera's left sideline at the bottom, and Team names to the left and right. The Zone labels and 12 ft ticks move to the top and bottom edges.

- Scroll or pinch on a trackpad to zoom around the pointer, up to 8×. Hold `Space` and drag or drag with the middle mouse button to pan. Click **Fit** or double-click the surround outside the court lines to show the whole playing area. The zoom and pan reset when you switch Matches. These controls also work in Calibrate → Players.
- The diagram draws the 32 × 64 ft playing area around the court (32 ft from the net, 16 ft from the centre line). A Player tracked beyond that area is drawn at its edge, and their dot's title gives the real position. Dots, labels, and line widths keep their size while you zoom.

- Zone bands are shaded: Frontcourt 0–9 ft, Midcourt 9–18 ft, Backcourt 18 ft and beyond. Dashed lines mark 9 and 18 ft, ticks outside the sidelines mark 12 ft (the Established rule), and the side labels read FC / MC / BC.
- **Players at the selected Shot.** Four dots in Team colors with initials, from the Shot's recorded `shot_positions`:
  - The hitter has a white ring.
  - An Inferred position is drawn at reduced opacity.
  - An Unknown position is drawn as a hollow dashed dot parked outside the court.
  - Dragging any dot (parked Unknown ones included) sets that Shot's position only, as Observed, with no Calibration needed. A Player dragged out of the Frontcourt becomes not Settled, and the hitter's Contact Zone follows their dot. Clicking a dot without dragging selects it (clicking it again deselects it).
- **Previous Shot.** Its positions are drawn as faint ghosts for context.
- **Landing.** Clicking the court — or clicking where the ball bounces on the **Monitor** video on any calibrated, mapped frame — sets the landing (Observed, clamped to the court and surround), shown as a ✕ in the hitter's Team color on both the Court (with a dashed arc from the hitter) and the Monitor. Monitor clicks map through the playhead frame's Calibration and Camera Motion (including lens distortion, ADR 0011), so scrub to the bounce before clicking. Plain clicks on the Monitor give way to Player foot dots, detection-box binding, and Player placement; `Alt`+click always sets the landing even over a Player. Because the mapping is for the ground plane, click the bounce spot on the court surface and keep using the Court diagram for a Volley's "would land" point. Clicking an unmapped frame, outside a Play Segment, or off the court plane does nothing and explains why in the status bar.
- **Ball.** On a calibrated Play Segment whose ball is tracked, the diagram draws the ball's [Flight](../GLOSSARY.md) ([ADR 0034](adr/0034-the-ball-flight-is-fitted-between-events-from-one-camera.md)). It doesn't depend on the Monitor's **Ball** toggle.
  - A dark spot marks the court point directly below the ball. The ball floats above the spot by its height, joined by a thin stem. On the ground the two meet.
  - With no Shot selected, a trail of about 0.5 s follows both the spot and the ball. With a Shot selected, the diagram draws the whole path from that Shot's contact to the next contact.
  - A contact shows a white burst, and a ring around the hitter when the hitter is known. A bounce shows a green ripple, then a ring that fades.
  - A dashed circle shows how far off the spot is likely to be. A doubtful ball fades. The ball disappears where the fit can't support it.
  - A Shot's recorded contact, bounce and landing fix those events, so the path improves as you annotate.
  - Finding contacts and bounces for the Play Segment also improves the path, most of all in the Sideline View.
- **Track now.** When the playhead's Play Segment has no Player or ball tracks, a banner names what is missing. Its one **Track now** button queues whatever is missing, Players first.
- **Header.** Shows what the diagram is drawing: `Shot <N|?> · contact HH:MM:SS:FF` (or `contact Unknown`) with a **Live** button that deselects the Shot when a Shot is selected, or `Live · HH:MM:SS:FF` at the playhead otherwise.
- **No Shot selected.** The diagram shows live Player Tracking at the playhead with #11's anchor fixes (below). Deselecting a Shot (clicking its selected pin, clicking **Live**, or pressing `Esc`) returns the diagram to live tracking and switches the Inspector to the Rally tab.

## Player positions and anchoring (#11)

Both `Calibrate → Players` and `Annotate` share one click/drag correction model backed by `player_anchors` and `team_ends` in the Rally Log (ADR 0012):

- **Click inside a detected person box on the Monitor** binds the selected Player to that detection (`kind = identity`), snaps to their detected ankles, seeds `team_ends` if none is set yet, and auto-advances selection to the other Team, then to unanchored Players.
- **One label per Team is enough.** When exactly one other person stands on a labeled Player's side of the net on that frame, Tracking names them as the partner. So two labels name all four Players, and the partner's name follows into the other Play Segments like a label of its own. An inferred partner is not saved as an anchor, and a partner's own anchor always wins. With a third person on that side (say a line judge), nothing is inferred: hide them or label the partner.
- **Labeling never waits for the solve.** A new label, and the partner it names, show on that frame at once. The boxes stay on screen and a box menu stays open while the edit saves and positions solve; only moving the playhead to another frame closes the menu.
- **Drag any Player's foot dot on the Monitor or Court diagram** (or click empty court when placing an undetected Player) saves a `kind = position` anchor directly at the drop coordinates without snapping back to a bad detection box, and re-attaches tracking from there.
- **Right-click a detected person box** and choose **Not a player: hide** to save a `kind = ignore` anchor for a referee, line judge, ball crew, spectator or duplicate box. Tracking drops that box from the frame to the end of its Play Segment or the next camera cut. It shows in the Anchors list as "Not a player"; deleting it brings the box back.
- **Leaving placement in Annotate.** Clicking an already-selected Player dot again (on the Monitor overlay or Court diagram) deselects them, and pressing `Esc` cancels Player placement ("Player placement cancelled") before deselecting the Shot so plain Monitor clicks return to setting landings. `Calibrate → Players` keeps its own selection auto-advance and `Esc` meaning.
- **Swap A / Swap B / Swap ends** act from the playhead forward, writing coordinate anchors (partner swaps) or `team_ends` records (end swaps) that survive cache rebuilds.
- **Live Court display:** Team colours (`--team-a`, `--team-b`) with initials, full opacity for `Observed`, reduced opacity for `Inferred`, hollow dashed dots parked outside the court for `Unknown`, and near/far Team labels driven by `team_ends`.
- Every anchor and `team_ends` edit autosaves and participates in `⌘Z` / `⇧⌘Z` undo/redo in both `Calibrate` and `Annotate`.

## Inspector

Two tabs: **Shot** and **Rally**. Setting a field switches to the tab that owns it.

The title shows the Shot or Rally, its frame and timecode, and counts. When a Shot follows an Observation Gap, the title says its number is unknown. When the playhead isn't on the selected Shot's contact (stepping on to watch where the ball lands, say), the title shows the offset and a **Move contact here** button.

Rows show the field label, its value or choices, and any key hints.

**Shot tab**

- Click a chip to set a recorded value and click the selected chip again to clear it to Unknown. A solid selection is Observed and an italic selection is Inferred. Each click is one undo step. Clicking a row label moves the field cursor.
- Recorded:
  - Hitter (one chip per Player; `X` swaps to the partner and `Shift+H` switches to the other Team)
  - Shot Class (`S H L O`), with a Soft/Hard help tip:
    - **Soft:** descending as it crosses the net and landing (or, for a Volley, would land) in the opponent's Frontcourt.
    - **Hard:** anything else that isn't a Lob or Overhead.
  - Contact Kind (`V B`)
  - Contact Zone (fills in from the hitter's position and can be set by hand using the Zone chips)
  - Erne (`E`), ATP (`T`), and Net Cord. Clicking the active chip clears to Unknown. The keys toggle between Yes and No.
  - [Contact frame and Bounce frame](#label-contacts-and-bounces)
  - Landing (click the court, or click the ground bounce on the Monitor video; `Alt`+click over a Player)
  - Error. Click a kind chip or press `1`–`9`. Click the selected kind again or press `0` to clear the Error. The Player defaults to the hitter, or for a Body Hit to the opponent nearest the landing (or the first opponent). Pressing `5` again cycles between opponents and `3` again between the hitter and partner. Repeating the same kind with `6`–`9` keeps the current Error's Player. The Player chips set or clear the attribution.
- Positions at contact, with a **Sync from tracking** button that re-pulls Player Tracking for the Shot (undoable; without tracking, the positions stay as they are): one row per Player with Team swatch, name, `(x, |y| ft, Zone)` in certainty style, and a clickable Settled badge (`Settled` / `Moving` / `Unknown`, ADR 0012).
- Derived, computed and never stored: Shot Type, Rally Phase, Team Status, labeled "Derived · computed, never stored".

**Rally tab**

- Frames (`Shift+I` / `Shift+O`)
- Score called, Serving Team, Server and Returner are pre-filled from side-out logic. Click Score called, press `Shift+S`, or choose **Edit Score called** from a Rally's menu to open the Score picker in its row. It never opens on its own.
  - Chips offer the legal Scores called given the previous Rally's score: the Point (`P`) and the Second server (`S`) or Side out (`X`). Rally 1 of a Game offers only `0-0-2 · Opening` (`O`). There are no chips when the previous score is Unknown or the previous Rally is Unseen. The chip matching the current score is outlined. Pressing a chip's key or clicking it saves that score.
  - Three slots take the serving score, receiving score and server number. Digits always go into the slots. A slot moves on after one digit unless that digit can start a two-digit score reachable from the previous score. With no previous score, it waits for two digits, even after `0`. `Space`, `-` or `→` move on, but a `Space` or `-` typed right after a slot moved on by itself is ignored, so `4-2-1` typed with dashes still works. `←` or `Backspace` in an empty slot go back. The server number slot takes only an exact `1` or `2`, and filling it saves. Pasting a whole score fills every slot.
  - The slots show the current score as placeholders. `Enter` with empty slots accepts it, and with filled slots saves them. Leaving the picker saves filled slots. With empty slots it changes nothing and drops any red draft. `Esc` cancels.
  - A picked or typed score is recorded as Observed in one undo step, even when it equals the Inferred one.
  - A score that isn't a legal next score shows a quiet "Not a legal next score after …" note and still saves. The note stays beside the saved score, and the Side-out sequence rule check flags it.
  - A partly filled score stays red without saving and reopens with its draft.
- Click a chip to set Serving Team, Server, Returner, Referee Call, Winner in play, or Scoreboard. Click the selected chip again to clear it. A solid selection is Observed and an italic selection is Inferred. Each click is one undo step. Clicking the row label moves the field cursor. From the Score picker, `Tab` / `Shift+Tab` move between the inline editors. Arrow keys move between focused chips and `Enter` or `Space` activates one.
- When you clear Serving Team, Server, or Returner with a chip, it stays Unknown until you set it again or undo the clear.
- Referee Call chips show `Shift+P`, `Shift+2`, and `Shift+X`. The call ruled out by the Score called is dimmed and can still be recorded.
- Click Challenge or press `Shift+C` to expand or collapse it. When the row reads None, expanding it records a Challenge with Unknown facts. Collapsing shows the saved summary, even with all three facts Unknown. Challenger, Original call and Ruling chips apply immediately. Choose **Other…** and enter text, then press `Enter` or leave the input to record the call. `Esc` in the input discards pending text. **Clear** removes the Challenge.
- The Winner caption shows the effective Winner and its source (Challenge, Referee Call, scoreboard, next Serve, or seen in play). The Winner chips record the manual Winner in play. If no manual pick exists, the last Shot's Error can also supply an Inferred winner seen in play.
- Scoreboard reading (stored apart from the winner, ADR 0013)
- Status
- Shot issues in this Rally (#13): clickable rows (`Shot <N|?>: <message>`) that select the Shot, seek to its contact frame, switch to the Shot tab, and focus the offending field

**Field cursor.** The last field set keeps focus, shown by a row highlight. `Tab` / `Shift+Tab` move it. `C` and `A` act on it. No other key depends on the cursor.

## Facts: Observed, Inferred, Unknown

One rule, used everywhere:

| Certainty | Look |
|---|---|
| Observed | Plain value in normal text color |
| Inferred | Italic, dimmed, with a small `inf` tag |
| Unknown | The word "Unknown" in a dashed empty slot |

`C` cycles the focused field: Observed → Inferred → Unknown → Observed. Going to Unknown clears the value, as the Rally Log requires. Coming back restores the stashed value. The winner can't be cycled: it is worked out from its sources.

`A` accepts the focused field: an Inferred value becomes Observed with the same value, in one undo step (for example a pre-filled Server or Returner you can see on video). On an Observed or Unknown field, or on the winner, `A` does nothing.

Model confidence (Review only) is a separate channel: an amber outline and a percentage. Certainty and confidence never share a visual channel.

### Label contacts and bounces

Contact and bounce timing is labelled in **Label ball** ([ADR 0030](adr/0030-keyframe-marks-in-checked-label-clips-are-event-ground-truth.md)). No Games, Rallies or Shots are needed. On the Greater Zion test video, Label ball shows no proposals. Keep the **Ball** overlay off and never tune event rules on this video.

1. In **Label ball**, select **Review events**. Start with the first unchecked Label Clip or resume where you left off in this browser.
2. Use `Space` to pause and the arrow keys to step to the exact frame. Press `C` at paddle contact, including the serve. Press `B` at the first bounce after each contact. Skip the bounce for a volley.
3. If the ball position is missing or wrong, hold `C` or `B` and click the ball. This saves the position and mark together. Undo once to remove the whole edit.
4. For a hidden event you can time within about two frames, press `Shift+C` or `Shift+B`. If you cannot place it that closely, leave it unmarked.
5. Once you have checked the whole clip, press `E`. The next unchecked clip plays at 0.5×. Check clips with no events too. Only checked clips contribute to the totals for each Camera View.

For fresh footage, choose **Add events-only clip**. It takes up to 10 seconds of uncovered footage inside a Play Segment. When you check the last events-only clip in the queue, `E` starts another one if footage remains. To choose the range yourself, draw it on the timeline or set its start and end with `Shift+I` and `Shift+O` in **Review events**.

In an events-only clip, mark just the contacts and first bounces. Label ball leaves the frames in between empty. These clips stay out of position exports and Training Rounds, even if every frame has a mark. Use **Ball labels** to create a clip for position labelling.

| Certainty | Contact example | Bounce example |
| --- | --- | --- |
| Observed (visible Keyframe) | You see the ball meet the paddle. | You see the ball touch the court. |
| Inferred (occluded Keyframe) | The hitter hides the ball, but the swing and sound place contact within about two frames. | The net hides the ball, but the incoming and outgoing paths place the turn within about two frames. |
| Unknown (no mark) | The Player blocks the swing for too long to place contact within two frames. | A Player hides the bounce and the ball reappears too late to time it within two frames. |

Hitters and landings belong to match annotation. In **Annotate**, a Shot's **Contact frame**, **Bounce frame** (`Shift+B` or **Set bounce here**) and **Landing** each have their own Certainty (`C` cycles it), and `ball-events eval --source shots` scores hitter agreement and landing error from them.

[Event scores](ball-model-choice.md#event-baseline) separate Observed and Inferred marks.

## Rallies panel

Rallies are grouped by Game. Each row shows:

- status: ○ Empty, ● In progress, ✓ Done
- Rally number
- the Serving Team's color swatch
- the score called, in the [certainty](#facts-observed-inferred-unknown) look: plain when Observed, italic and dimmed when Inferred (the row has no room for the `inf` tag), and a dashed swatch and "—" when Unknown. Confirming an Inferred score as Observed (`A` on the Score called field, or the Score picker) turns its row plain
- red and amber issue counts

The panel header shows Done out of total, with **+ Unseen** (`Shift+U`) and **+ Game** (`Shift+Enter`, Start Game N + 1 at the playhead). Clicking a row, or `PgUp`/`PgDn`, moves to that Rally, selects its first Shot and fits the timeline to it. Clicking the selected Rally's row again deselects the Rally and any Shot. Clicking a Game's header makes it the active Game; an empty Game can be deleted from its header. In a Franchise Match the header also goes to the Game's start, and each Game not started yet has a row with **Start here**.

Right-click a row to select its Rally and open the same menu as a Rally clip without moving the playhead. The menu includes Rally start and end, Split Rally at playhead, Insert Unseen Rally after, Add Adjustment after this Rally, Delete Rally, Mark Done (Mark In progress on a Done Rally), Fit Rally, and Edit Score called. Hover a disabled action to see why it is unavailable.

Adjustments (ADR 0018) are rows of their own between the Rallies they follow, marked ⚑ on an amber edge. Add one from a Rally row's menu (**Add Adjustment after this Rally**) or from a Game header's or Game span's menu (**Add Adjustment before Rally 1**, or **Add Adjustment** on an empty Game). A row has kind chips (Technical Foul, Score Correction, Retirement, Forfeit), Team chips, optional Player chips, a **Corrected score** field (`4-2-1`, saved on `Enter` or blur) for a Score Correction, and × to delete it. The Team is the offending Team for a Technical Foul, the Team that stops or forfeits for a Retirement or Forfeit, and the Serving Team under the corrected score for a Score Correction. Every change is one undo step. Moving Rallies (inserting, splitting, deleting, re-nesting into another Game, merging Games) keeps each Adjustment after the same Rally.

Side-out pre-fill and the Score picker carry the score through what happens between two Rallies, using the Tournament's Rulebook: a failed (upheld) Challenge's cost, then each Adjustment in order. A Technical Foul and a failed Challenge's point penalty change the score by the Rulebook's Technical Foul rule, a Score Correction sets the score and Serving Team, and after a Retirement or Forfeit nothing is pre-filled. The Rally Log doesn't record timeouts or warnings, so pre-fill takes each Team to have a timeout left and no warning, gives each Team one free Challenge per Game, and counts an earlier Technical Foul as a prior Foul. An unconfirmed Challenge cost counts as none; with a Rulebook this version of the app doesn't know, a Technical Foul leaves the next score Unknown.

Status rules (stored on `rallies.status`, ADR 0013):

- A Rally becomes In progress on its first edit.
- `Enter` marks it Done and moves to the next Rally. On the last Rally it stays selected, and since it is Done, `Space` plays on past its end to find the next Rally.
- `Enter` on a Rally that is already Done leaves it Done and moves on.
- To un-Done a Rally, click the Inspector's **Status** row or choose **Mark In progress** from its context menu. It goes back to In progress (never Empty), stays selected, and `⌘Z` undoes it. There is no key for this, so pressing `Enter` through Done Rallies never un-Dones them.
- Done never locks editing.

Lifecycle:

- `Shift+I` with no Rally selected, or with the playhead past the selected Rally's end, starts a new open-ended Rally at the playhead (creating Game 1 if there is none), pre-filled from side-out logic. Otherwise it moves the selected Rally's start (an Unseen Rally gets framed this way). Rallies in a Game never overlap and are kept in frame order, numbered 1..N; Unseen Rallies stay where they were inserted.
- Shots can be added to an open-ended Rally. `Shift+O` ends it at the playhead, or moves the end of a framed Rally (with a warning if that cuts off its last Shot).
- `⌘K` (Annotate only, when the playhead is strictly inside the selected Rally: `start < T ≤ end`) splits the selected Rally into `[start, T−1]` and `[T, end]` (an open-ended Rally keeps its second part open-ended). Shots go by contact frame (`≥ T` moves to the second Rally, while an Observation Gap at the split stays with the first); start-of-Rally facts stay with the first Rally, end-of-Rally facts move to the second, and the second Rally's start facts and non-Observed Shot hitters and Contact Kinds are recomputed without changing Observed facts. Both Rallies become In progress, later Rallies in the Game recompute non-Observed facts, and `⌘Z` undoes the split in one step.
- `Shift+U` inserts an Unseen Rally after the selected one and `Shift+Backspace` deletes the selected Rally.
- A new Rally goes into the Game whose span holds the playhead. When a Rally's frames move it into another Game's span, it moves to that Game, renumbered in frame order, and its Unseen Rallies after it go with it (ADR 0017).
- `Shift+Enter` starts Game N + 1 at the playhead: the current Game ends on the frame before, the new Game runs to the next Game or the end of the video, and the framed Rallies after the playhead (with their Unseen neighbours) move into it. Its first Rally opens at 0-0-2. It is blocked, with the reason in the status bar, while the playhead is inside a Rally. In a Franchise Match it starts the next Position's Game in its own Match. Rallies never move between Matches, whose Players differ, so it is also blocked when a Rally of the earlier Game is after the playhead.

Side-out pre-fill (Inferred, never overwriting Observed):

- Rally 1 of every Game starts at 0-0-2.
- After a Point, the score goes up and the Server stays; after the first server loses, the partner serves at server 2; after a side out, the other Team serves at server 1 from the right-hand court.
- The app learns which Player stands in the right-hand court on an even score from the legal serving box (right at 0-0-2 and every side out, flipping on each Point and on the second server), so it works whether or not Teams stack.
- Editing a Rally's score, Serving Team, Server, Returner or winner recomputes the start facts of later Rallies in the Game. Observed facts and facts explicitly cleared with a chip are kept.
- Shot 1's Observed hitter fills in the Server and Serving Team, and Shot 2's the Returner, when those fields are available for inference.
- An Unseen Rally's winner is Inferred from the next Rally's Observed serve (`next Serve`).

## Timeline

- **Header.** Zoom out and in around the playhead (`-` / `=`), Fit Rally (the selected Rally with 8% padding) and Fit video.
- **Overview bar.** The whole Game: Rally blocks in the Serving Team's color, the visible window outlined in the accent color, and the playhead. Click to jump or scroll in any direction to pan at the same scale as the lanes.
- **Ruler.** HH:MM:SS:FF ticks, with the tick step chosen from the zoom. The playhead uses the accent color and has a head on the ruler. Click or drag on the ruler or any lane to scrub.
- **Track headers** on the left, Premiere-style, with the current timecode above them.
- **Zoom.** Scroll up to zoom in and down to zoom out, or pinch. Over the ruler and lanes, zoom follows the pointer while paused. During playback or over the track headers and timecode, zoom follows the playhead.
- **Pan.** Swipe horizontally, hold `Shift` while scrolling, or drag with the middle mouse button. On the ruler and lanes, the content moves with the cursor. On the Overview bar, middle-drag moves the visible window directly across the video. A middle-click by itself has no effect. Playback continues while you hold the button, and the view can follow the playhead again on the next frame after release.
- **Context menus.** Right-click a Rally clip, Shot pin, Observation Gap pill, or Play Segment clip to select it and see its actions without moving the playhead. Right-click empty lane space for Fit Rally, Fit video, Rally start at playhead, Play Segment start at playhead, and ending the pending Play Segment, selected Play Segment, or selected Rally at the playhead. Right-click empty Games lane space for Start Game N + 1 at playhead. Items show their shortcuts and disabled actions explain why on hover. Press `Esc` or click outside to close the menu. Menu edits use the same undo history and status messages as their shortcuts.
- Scrubs and edge drags follow the frame under the pointer as you zoom or pan. Dragging any Rally, Game or Play Segment edge snaps within 8 px on screen to nearby Play Segment edges, Rally edges, Game edges, and the playhead, with a thin vertical guide line marking the snapped target (neighbours on the same lane snap to touch without overlapping, e.g. `next.start_frame − 1`); hold `⌥`/`Alt` while dragging to turn snapping off. An edge drag pauses playback and previews that frame in the Monitor. Releasing returns the Monitor to the playhead and saves the changed edge as one undo step.
- **Labels.** A clip's label shows only in a form that fits the clip whole, never cut mid-word. Labels use the mono font, so the form follows from the clip's width in pixels. A clip too narrow for any form shows no label. A clip that starts left of the view keeps its label at the view's left edge and fits it to the part in view.
- **Tracks:**
  - **Segments.** Play Segments are colored by Camera View (Main blue-gray, Sideline brown), with an **M** and **S** legend in the track header. A clip is labelled `MAIN` or `SIDE` when that fits. Clicking a clip selects it and scrubs to the click. Drag either edge in Calibrate, Annotate or Review. The edge stops at the closest adjacent Play Segment or the segment's other edge. In Calibrate, the clip menu offers Set Main View, Set Sideline View, Delete Play Segment, and start and end at the playhead for the selected clip. **Split Play Segment at playhead** is available when the playhead is in that clip past its first frame. Use it and then drag an edge to cut out a replay. Keyboard shortcuts follow the playhead and any pending Play Segment. Scrub outside the clip or press `Esc` with the menu closed to clear the selection.
  - **Games.** Above the Rallies, each Game with bounds is a span labelled "Game N", or "GN" when that doesn't fit. Click one to make it the active Game. In Annotate and Review, drag either edge to move it: an edge stops at the neighbouring Game (Games never overlap, though gaps are allowed) and at the edge of a Rally it would otherwise cut in two. Releasing moves each framed Rally into the Game that now holds it. The span's menu offers Start Game N + 1 at playhead, Merge into previous Game (its Rallies join the previous Game, which extends over it) and Delete Game (empty Games only). Every Game edit is one undo step. In a Franchise Match each Game goes by its Position ("Game 3") and can't be merged, and an edge also stops at the other Game's nearest Rally. Matches annotated separately may both hold a Game that covers the whole video. Where those overlap, each shows from its first to its last framed Rally, or as not started without one. That isn't saved until you edit the Game.
  - **Rallies.** Each framed Rally gets a clip bordered in the Serving Team's color. Its fill shows its status: none when Empty, hatched when In progress, and solid when Done. The tooltip names the status. The label is `R5 1-0-2`, `R5` or `5`, whichever fits. When the selected Rally's clip is too narrow for its full label, the full label shows as a tag over its neighbours, kept inside the lane. Click a clip to select it and show its outline; click the selected clip again to deselect the Rally and any Shot. In Annotate and Review, hover near an edge to see its handle, then drag to preview the new bounds in the track and the Overview bar. Dragging an unselected clip's edge selects that Rally. The start can go as early as one frame after the previous Rally's end (its start when open-ended) and as late as the first Shot's contact. The end can go as early as the last Shot's contact and as late as one frame before the next Rally's start. Either edge can meet the other at a single frame. The status bar explains which limit stopped the drag. Open-ended Rallies have a dashed end and a start handle. In Annotate, use `Shift+O` to set their end. `Shift+O` can also move a Rally's end before its last Shot, with a warning.
  - **Shots.** A pin per Shot in the hitter's Team color (dimmed when the hitter is Inferred), labeled with its Shot Number (`?` after an Observation Gap). The current Shot has a white ring. Click a pin to select the Shot, click the selected pin again to deselect it (keeping the Rally selected), or drag it to move its contact frame (Shots re-sort if it passes another; dragging never deselects). Observation Gaps appear as hatched dashed pills ("odd gap" / "even gap") halfway between the Shots around them; click one to select or deselect it.
  - **Ball.** Shown when ball tracking has detected events on tracked Main View Play Segments. Displays ticks for contacts (**C**, amber, with hitter name when resolved), bounces (**B**, green, with court coordinates), and net crossings (**N**, accent, with direction). Click any tick to seek to that frame.
  - **Issues.** In Calibrate, clickable amber bars for unmapped Camera Motion ranges (#10). In Annotate and Review, clickable merged markers for rule checks (#13): one triangle per offending Shot at its contact frame and one bar per offending framed or open-ended Rally (Unseen Rallies are omitted from the Timeline). Red takes precedence over amber when mixed; hovering lists every message on that Shot or Rally, and clicking selects the offending Rally/Shot, switches to its Inspector tab, and focuses its first offending field (red before amber).
  - Space is reserved for an audio waveform track later (#26).
- Entering a Rally zooms to it with 8% padding. During playback the view pages along with the playhead.

## Rule checks (#13)

Live, non-blocking rule checks use the Match's Games and Roster in Annotate and Review (ADR 0003). They evaluate Observed and Inferred facts across every Rally regardless of status (`empty`, `in_progress`, or `done`) and skip Unknown facts (except that an Unknown-hitter Shot mid-Rally counts as one Team flip in alternation, and an Unknown landing on a Serve or Return raises an amber warning).

Choose **Flag** on a rule check, enter an optional one-line note, and choose **Save flag**. The result stays visible in grey with a **false positive** tag and the note. A Timeline marker is grey when every check on it is flagged. Flagged checks are excluded from the red and amber counts and **Next issue**. Choose **Unflag** to restore the active result. The Rally Log saves flags across reloads and clears them when a checked input changes.

Each check appears in four linked places:

1. a merged clickable marker on the Timeline **Issues** track (triangle on a Shot with a known contact frame; bar across a framed or open-ended Rally; Unseen Rallies are omitted from the Timeline)
2. an inline `.badge.red` / `.badge.amber` message under the offending Inspector field (plus clickable **Shot issues in this Rally** rows at the bottom of the Rally tab)
3. compact red and amber count pills on each Rally row in the **Rallies** panel
4. clickable Match-wide counts in the **Status bar** (`● <red> ● <amber> issues` or `No issues`), synced with `F8` / `Shift+F8` chronological cycling across all Games (including Unseen Rallies)

- **Red** means a rule is definitely broken:
  - **Team alternation & Observation Gaps** (`Hitter`): Teams must alternate across Shots, starting from the Serving Team on Shot 1, accounting for leading and mid-Rally odd/even Observation Gaps and counting each Unknown-hitter Shot as one Team flip; re-anchors after a wrong-Team Shot so one mistake does not cascade.
  - **Two-bounce rule** (`Contact Kind`): Shot 2 or Shot 3 is a Volley (skipped on Shot 1, Unknown Contact Kind, or Shots after an Observation Gap).
  - **Volley inside the kitchen** (`Contact Kind`): Volley with the hitter's foot position inside the sidelines (`|x| ≤ 10.0 ft`) and strictly closer than `6.5 ft` to the net (0.5 ft inside the 7.0 ft kitchen line). Exempt when `Erne` is true or when the hitter committed a `Kitchen Fault` (or `Kitchen Fault` with Unknown Player).
  - **Error on a non-final Shot** (`Error`): an Error recorded on a Shot followed by another Shot or Observation Gap.
  - **Intra-rally roster & score impossibilities** (`Score called`, `Server`, `Returner`): negative score, Server not on the Serving Team, or Returner on the Serving Team.
- **Amber** means likely wrong:
  - **Serve / Return hitter mismatch** (`Hitter`): Shot 1's hitter differs from the Rally's Server, or Shot 2's hitter differs from the Returner (suppressed when Team alternation already flagged the Shot in red).
  - **Volley at the kitchen line** (`Contact Kind`): Volley inside the sidelines (`|x| ≤ 10.0 ft`) in the `6.5–7.0 ft` kitchen-line margin (same `Erne` and hitter `Kitchen Fault` exemptions).
  - **Missing Serve / Return landing** (`Landing`): Shot 1 (Serve) or Shot 2 (Return) has an Unknown landing, so Shot Outcome (#17) cannot judge its depth (skipped when the Shot ends the Rally with an Error, and when Shot Number is Unknown).
  - **Last-Shot Error vs Rally winner** (`Error`): final Shot's Error implies a different winner than `Rally.winner_id` (exempt when a Challenge was overturned).
  - **Referee Call vs server number** (`Referee Call`): `Side out` called with Server 1, or `Second server` called with Server 2.
  - **Winner agreement** (`Winner`): post-Challenge official ruling (flipped Referee Call or last-Shot Error when overturned, else Referee Call) disagrees with the scoreboard reading, or `Rally.winner_id` disagrees with the official ruling or scoreboard (without duplicating the same conflict).
  - **Side-out sequence** (`Score called`, `Serving Team`, `Server`, `Returner`, always flagged on Rally `k + 1` only):
    - Game opening score other than `0-0-2`.
    - Adjacent `k → k + 1` score & Serving Team transition (exact match when Rally `k`'s winner is known; 2-outcome Point vs loss check when Unknown).
    - Adjacent `k → k + 1` Serving Team continuity when either score is Unknown.
    - Server and Returner continuity within a service turn (Point keeps Server and flips Returner; Second server flips both).
    - Stacking-safe `even_right[Team]` parity across the Game, reusing the side-out legal serving box tracking.
    - Cross-gap score monotonicity across intermediate Unknown-score Rallies (flags backwards scores or jumps exceeding the Rally span).
- **Game bounds** (`Frames`, ADR 0017): a framed Rally that straddles a Game boundary or falls outside every Game is **Red**. A Game with no bounds yet is **Amber**, flagged on its first Rally.

Checks never block autosaving, `Enter` (Mark Done), or navigation.

## Saving and undo

Every change autosaves at once through the API. There is no Save button. The status bar shows `Saved`, `Saving…` or `Save failed, retrying`.

`⌘Z` / `⇧⌘Z` undo and redo from an in-memory history for the session. Undo is not in the prototype.

## Keymap

The shortcuts below are defaults. Rebind shortcuts in **Settings → Keyboard**. `Esc`, `Tab`, `Shift+Tab`, `?`, and undo and redo are locked. Mouse and trackpad gestures are fixed. The default playback bindings avoid plain letters and digits. Settings warns if you bind playback to a plain letter or digit or move a Shot-entry action off one. You can keep the change once any conflict is resolved.

This is the Annotate and Review keymap. **Today** marks the inputs that work in the current app (✓). The remaining shortcuts are planned with the Assisted Annotation review (#30). Calibrate's own keys are under [Workspaces](#workspaces). The in-app `?` sheet lists live bindings, Court and Timeline gestures, and the Soft/Hard checklist. Context menus and tooltips also show live bindings. In the Settings keymap, bindings without Shift match the character (`event.key`). Bindings with Shift match the physical key (`event.code`), so `Shift+2` works on any layout. Calibrate's `Shift+I` and `Shift+O` move from character matching to physical keys when they join the keymap registry. See [ADR 0019](adr/0019-settings-are-per-browser.md).

| Action | Input | Today |
|---|---|---|
| Play / pause (stops at the Rally's end; again replays it until Done) | `Space` | ✓ |
| One frame back / forward | `←` / `→` | ✓ |
| ±1 s / ±10 s | `Shift+←/→` / `Alt+←/→` | ✓ |
| Slower / faster / back to 1× | `[` / `]` / `\` | ✓ |
| Go to frame or time | `/` | ✓ |
| Previous / next Shot (seek to contact) | `↑` / `↓` | ✓ |
| Previous / next Rally (fit and seek to it) | `PgUp` / `PgDn` | ✓ |
| Previous / next Game's start in a Franchise Match | `Shift+PgUp` / `Shift+PgDn` | ✓ (all workspaces and Report) |
| Next / previous rule issue (chronological across Games, wraps around) | `F8` / `Shift+F8` | ✓ (Annotate and Review) |
| Zoom the Timeline | `-` / `=`, vertical scroll or pinch | ✓ |
| Pan the Timeline | Horizontal swipe, `Shift`+scroll, middle-button drag, or scroll on the Overview bar | ✓ |
| Swap Court and Monitor | Backtick (`` ` ``) or **⇄** in either header | ✓ (Annotate and Review) |
| Zoom the Court around the pointer | Scroll or trackpad pinch | ✓ |
| Pan the Court | `Space`+drag or middle-button drag | ✓ |
| Fit the whole playing area | **Fit** or double-click the Court surround | ✓ |
| Move a Rally's start or end (start only when open-ended) | Drag a clip edge on the Rallies track | ✓ in Annotate and Review |
| Move a Play Segment's start or end | Drag a clip edge on the Segments track | ✓ in all workspaces |
| Split Play Segment at playhead | `⌘K`, `Ctrl+K`, or the Play Segment clip menu | ✓ in Calibrate, after the Play Segment's first frame |
| Move field cursor | `Tab` / `Shift+Tab` | ✓ (in Calibrate, `Tab` skips to the next Landmark) |
| Rally start / end at playhead (starts a new open-ended Rally when none is selected or past its end) | `Shift+I` / `Shift+O` | ✓ (in Calibrate: Play Segment start / end) |
| Split Rally at playhead (`start < T ≤ end`) | `⌘K`, `Ctrl+K`, or the Rally clip / row menu | ✓ in Annotate (in Calibrate: Split Play Segment) |
| Edit Score called in the Score picker (then `P` / `S` / `X` picks a chip, `Enter` accepts the shown score) | `Shift+S` | ✓ |
| Insert an Unseen Rally after this one | `Shift+U` | ✓ |
| Delete the Rally | `Shift+Backspace` | ✓ |
| Start Game N + 1 at the playhead (not inside a Rally) | `Shift+Enter` or the Games lane menu | ✓ |
| Move a Game's start or end | Drag a span edge on the Games track | ✓ in Annotate and Review |
| Merge into previous Game / Delete an empty Game | The Game span menu | ✓ |
| Add an Adjustment after a Rally / before Rally 1 | The Rally row or clip menu / the Game header or span menu | ✓ |
| Add Shot at playhead (snapshots tracked positions and Settled) | `M` | ✓ |
| Shot Class: Soft / Hard / Lob / Overhead | `S` `H` `L` `O` | ✓ |
| Set the selected Shot's first bounce at the playhead | `Shift+B` | ✓ |
| Contact Kind: Volley / Bounce | `V` `B` | ✓ |
| Swap hitter to partner / to the other Team | `X` / `Shift+H` | ✓ (in Calibrate, `X` clears the selected Landmark) |
| Toggle Erne / ATP | `E` / `T` | ✓ |
| Set or clear Net Cord | Click the Net Cord chip | ✓ |
| Set the selected Shot's landing (ground-plane bounce on mapped frames) | Click Court or Monitor (`Alt`+click Monitor over a Player) | ✓ |
| Error: Net, Out, Kitchen Fault, Double Hit, Body Hit / clear (repeat `5` / `3` cycles the Player) | `1`–`5` / `0` | ✓ (in Calibrate, `1` / `2` set Main / Sideline View) |
| Error: Net Touch, Net Plane, Service Fault, Two-Bounce | `6`–`9` | ✓ |
| Observation Gap after current Shot (a leading gap before any Shot): odd / even; again removes, the other key flips | `G` / `Shift+G` | ✓ |
| Delete Shot or Observation Gap | `Backspace` | ✓ (in Calibrate: remove the Play Segment) |
| Cycle certainty of focused field | `C` | ✓ (in Calibrate, `C` confirms a Landmark) |
| Accept the focused field's Inferred value as Observed | `A` | ✓ (in Calibrate, `A` auto-detects Landmarks) |
| Referee Call: point / second server / side out (again clears) | `Shift+P` / `Shift+2` / `Shift+X` | ✓ |
| Expand or collapse Challenge | `Shift+C` | ✓ |
| Mark Rally Done (Review: accept), go to next | `Enter` | ✓ in Annotate |
| Close a popup or inline form; otherwise cancel Player placement (Annotate), then deselect the Shot, then the Rally | `Esc` | ✓ |
| Next / previous low-confidence field (Review) | `N` / `Shift+N` | planned (in Calibrate, `N` starts a new Calibration) |
| Undo / redo (Rally Log, anchors and Team ends alike) | `⌘Z` / `⇧⌘Z` | ✓ in all workspaces |
| Shortcut sheet | `?` | ✓ |

Label ball has its own fixed keys, listed under [Label ball](#label-ball). Its `O`, `X`, `C`, `B`, `N`, `1`–`5` and `Backspace` act on ball labels there.

Premiere's `J/K/L` shuttle is deliberately left out: `L` is Lob, and `Space` plus `[ ]` cover shuttling. Premiere's `I`/`O` move to `Shift+I`/`Shift+O` because `O` is Overhead.

New Shots alternate Teams. Shot 1's hitter defaults to the Rally's Server (else the Serving Team's first Player), Shot 2's to the Returner (else the Receiving Team's first Player), and later Shots' to the first Player of the Team expected to hit, counting odd and even Observation Gaps; all Inferred. `X` picks the partner. Shots 2 and 3 are Inferred to Bounce (the two-bounce rule); the Serve's Contact Kind starts Unknown. New Shots start with no Error, Erne and ATP Observed off, and Net Cord Unknown. Shot Numbers count 1, 2, ... up to the first Observation Gap and are Unknown after it.

A new Shot snapshots all four Players' positions and Settled facts from Player Tracking (#11) at its contact frame, keeping their certainties, and its Contact Zone follows the hitter's position. Where Tracking hasn't been run, or the frame is unmapped or outside a Play Segment, they stay Unknown: nothing is copied from the previous Shot.

## Visual tokens

The table shows the Dark theme with the Default palette. Default, High contrast, and Colour-blind safe each have light and dark token values. Choose a palette independently of the theme. Team A, Team B, and the accent color can each be overridden in Settings.

| Token | Value | Use |
|---|---|---|
| `--app` | `#1a1a1a` | App background, gutters |
| `--panel` | `#232323` | Panel body |
| `--header` | `#2b2b2b` | Panel headers, track headers, table headers |
| `--raised` / `--hover` | `#333333` / `#3b3b3b` | Controls, row hover |
| `--line` / `--line-2` | `#383838` / `#4a4a4a` | Dividers, control borders |
| `--text` / `--dim` / `--faint` | `#e2e2e2` / `#a2a2a2` / `#6c6c6c` | Text levels |
| `--accent` | `#2d8ceb` | Selection, playhead, focus, active workspace, timecode |
| `--team-a` | `#2bb3a3` (teal) | Team A everywhere |
| `--team-b` | `#9b7cf6` (violet) | Team B everywhere |
| `--warn` | `#e8a33d` (amber) | Only low confidence and likely-wrong checks |
| `--fail` | `#ec4c56` (red) | Only broken rules and save failure |
| `--ok` | `#4cb26b` | Saved, Done, within budget |

Type:

- System UI font (SF Pro on macOS), 12 px base, 11 px labels, 10 px uppercase section labels with letter-spacing.
- `ui-monospace` / SF Mono with tabular numbers for frames, timecodes, scores and coordinates.
- No web fonts.

## Out of scope for this design

- Drag-docking panels and saved custom workspaces.
- A laptop or responsive layout.
- The dashboard pages (#19, #20). They are a separate product surface and only share the tokens.
