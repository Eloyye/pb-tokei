# pb-tokei

[![checks](https://github.com/Eloyye/pb-tokei/actions/workflows/checks.yml/badge.svg?branch=main)](https://github.com/Eloyye/pb-tokei/actions/workflows/checks.yml)
[![Python 3.15](https://img.shields.io/badge/python-3.15-blue.svg)](.python-version)
[![License](https://img.shields.io/github/license/Eloyye/pb-tokei)](LICENSE)

Statistics on professional side-out-scored doubles pickleball (PPA, APP, MLP), derived from recorded broadcast footage, for understanding how pros win and lose rallies.

![The annotation app's Home: the Match list on the left, and the Continue Match on the right with its Players, Pipeline, operator time and Game progress](docs/images/annotation-app.png)

Create a Match in the local annotation app, fetch its broadcast, and annotate it Rally by Rally. Every Rally ends up in a Rally Log (a DuckDB file), and stats are derived from the Rally Log by rule. The words used throughout (Match, Rally, Play Segment, Calibration…) are defined in the [Glossary](GLOSSARY.md).

## What's new in v0.4.0

- **Desktop app and macOS DMG.** Run the annotation app in an Electron desktop shell (`uv run pb-tokei desktop`), build a Dock-launchable macOS app, or install the standalone signed and notarised macOS DMG with no source checkout, `uv`, or Bun required. Includes native file dialogs for the Rally Log picker, window state, menu bar logs, and safe quit handling. [Desktop app](#desktop-app)
- **Cloud GPU Player Tracking.** Queue Play Segments for Player Tracking on a serverless Modal GPU worker backed by private Cloudflare R2 storage, configured from **Settings**, with batch cost estimates and spending guardrails. [Cloud GPU worker](docs/cloud-gpu.md)
- **Settings, themes, and accessibility.** Customise workspace layout, Light / Dark / Follow system themes, accessible colour palettes and overrides, and UI scaling from the Settings dialog.
- **Ball labeling and Vision Tasks.** Label the ball frame by frame in the **Label ball** workspace, flag Gold Set Matches, and export finished Label Clips with `pb-tokei ball-labels export`, alongside the `ball` Vision Task kind.

After updating the checkout, run `uv run pb-tokei dev update` to rebuild the app. If you use the standalone macOS DMG, replace `pb-tokei.app` in `/Applications`; your Rally Logs and settings persist across upgrades.

## Status

Works today:

- **Footage**: download a broadcast with `yt-dlp` and convert it to constant 60 fps for frame-exact seeking.
- **Matches**: create, edit or delete Matches in the app, or create them from a Roster File. Record the Tournament, Teams, MLP Franchises, Match date, Player handedness, and Player gender. The app derives the Discipline from the Players.
- **Home**: a Match list you can filter by Match Stage, beside the Continue Match: where you left off, what's next in its Pipeline, operator time and Game progress.
- **Workspace**: a Premiere-style workspace (Calibrate, Annotate, Review) with frame-by-frame playback, a zoomable Timeline with draggable edges, context menus, and keyboard controls throughout.
- **Calibrate**: mark and split Play Segments and their Camera View, fit the court from up to 12 Landmarks, and follow Camera Motion through each Play Segment.
- **Annotate**: enter Rallies and Shots from the keyboard, set Shot landings by clicking the Monitor, split Rallies at the playhead, and place Players on a Court diagram fed by Player Tracking. Rule checks flag problems as you go, and operator time is tracked per Stage.
- **Stats**: Derived facts and Shot Outcome rules turn the Rally Log into Team and Player stats with 90% Wilson intervals.
- **Dashboard**: a Match report, Player and Team pages with Match filters, a Leaderboard, and Compare for two Players or two Teams.

Progress by milestone:

| Milestone | What it delivers | Status |
|---|---|---|
| [1: Ingest](https://github.com/Eloyye/pb-tokei/issues/3) | Footage download, 60 fps conversion, Match setup, the Rally Log | ✅ Done |
| [2: Manual Gold Annotation](https://github.com/Eloyye/pb-tokei/issues/8) | Calibration, Play Segments, Player positions, Rally and Shot entry, rule checks | ✅ Done |
| [3: Event Processing and the first dashboard page](https://github.com/Eloyye/pb-tokei/issues/15) | Derived facts, Shot Outcome rules, Team and Player stats, the Match report, the rest of the dashboard | ✅ Done |
| [4: Benchmarks](https://github.com/Eloyye/pb-tokei/issues/21) | An annotated Gold Set and a benchmark harness | Planned |
| [5: Assisted pre-fill](https://github.com/Eloyye/pb-tokei/issues/24) | Models that pre-fill the Rally Log for an operator to review | Planned |
| [Later](https://github.com/Eloyye/pb-tokei/issues/31) | Ball tracking, Player movement, deferred decisions | Planned |

## Quick start

Runs on macOS and Linux (CI runs on Ubuntu). Windows is untested.

### Prerequisites

- [uv](https://docs.astral.sh/uv/getting-started/installation/). It installs Python 3.15 for you, so you don't need to install Python.
- [Bun](https://bun.sh), to build the annotation app's front end.
- [yt-dlp](https://github.com/yt-dlp/yt-dlp#installation) and [ffmpeg](https://ffmpeg.org/download.html), both on your `PATH`.
- [Chrome](https://www.google.com/chrome/), the only browser the annotation app supports. You can skip Chrome if you run the [Desktop app](#desktop-app) instead.

### From clone to an open Match

```bash
git clone https://github.com/Eloyye/pb-tokei.git
cd pb-tokei
uv run pb-tokei dev update
```

Run `uv run pb-tokei dev update` again after `git pull` or `git switch`.

Start the annotation app.

```bash
uv run pb-tokei annotate
```

On macOS, you can run `uv run pb-tokei desktop` instead to open the [Desktop app](#desktop-app) without Chrome.

1. If the Rally Log picker opens, enter `rally_log.duckdb` and click **New Rally Log**. In the desktop app, click **New Rally Log…**, choose a folder, and confirm the suggested `rally_log.duckdb`.
2. Click **New Match**. Enter the Tournament and paste the YouTube broadcast URL into **Footage URL**. For PPA or APP, enter the four Players. For MLP, enter two women and two men as starters for each Franchise, plus optional backups. Drag and drop Players from each Franchise's roster into Games 1 to 4, or click to place or swap them. Game 1 is Women's Doubles, Game 2 is Men's Doubles, and Games 3 and 4 are Mixed Doubles.
3. Click **Create Match** or **Create Franchise Match**. A Franchise Match creates Games 1 to 3 and includes Game 4 by default. All Games share the footage. The Workspace shows download and conversion progress. Once the footage is ready, it plays at a constant 60 fps. See [ADR 0024](docs/adr/0024-franchise-matches-are-set-up-from-lineups-in-fixed-positions.md) for MLP setup details.

`annotate` remembers the Rally Log for the next session.

## Usage

Commands that read or write the Rally Log (`annotate`, `match add`, `match list`, `match set-date`, `player set-gender`, `track`, `ball-labels export`, `download --match`) take `--db <path>`. When `--db` is omitted, they use the last Rally Log opened in `annotate`, then try `./databases/rally_log.duckdb` in a source checkout and the legacy `./rally_log.duckdb`. They print the path they use to stderr. Pass `--db <path>` to `match add` when creating a Rally Log.

New databases within a source checkout go into its ignored `databases/` directory. For example, `--db season.duckdb` creates `databases/season.duckdb`. Explicit paths outside the checkout are supported.

To move existing databases, close pb-tokei and any other programs using the files, then run this from the checkout:

```bash
uv run pb-tokei dev move-databases
```

The command moves root-level SQLite and DuckDB files with their sidecars and stops if a destination already exists. Old `--db` paths and recent entries still find moved Rally Logs. Recorded footage and caches still use their original locations.

### Footage

For scripting or terminal use, `download` saves a broadcast and converts it to a constant 60 fps MP4, and `convert` re-runs the conversion on a file already on disk (the annotation app runs the same code):

```bash
uv run pb-tokei download <url>
uv run pb-tokei download <url> --match <match-id> [--db <path>]
uv run pb-tokei download <url> --cookies-from-browser chrome   # or --cookies path/to/cookies.txt
uv run pb-tokei convert <path-to-original> [--force]
```

With `--match`, `--footage-dir` defaults to `<Rally Log dir>/footage` (otherwise `./footage`), and the video path is recorded relative to the Rally Log's directory when inside it, or absolute otherwise ([ADR 0007](docs/adr/0007-relative-video-paths-follow-the-rally-log.md)).

YouTube sometimes asks you to sign in to confirm you're not a bot. If it does, pass `--cookies-from-browser <browser>` (for example `chrome`, `firefox` or `safari`) or `--cookies <path>`. To set a default instead, add a line such as `--cookies-from-browser chrome` to `~/.config/yt-dlp/config`.

### Matches and Roster Files

A Roster File is a TOML file that sets up one Match: its Tournament, its two Teams and, for MLP, its Franchises. By convention they are kept in `rosters/`. `match new` writes a template with a fresh Match id, `match add` creates the Match it describes, and `match list` shows the Matches in the Rally Log:

```bash
uv run pb-tokei match new rosters/<tournament>/<match>.toml
uv run pb-tokei match add rosters/<tournament>/<match>.toml [--db <path>]
uv run pb-tokei match list [--tournament <name>] [--db <path>]
uv run pb-tokei match set-date <match-id> <YYYY-MM-DD> [--db <path>]
uv run pb-tokei player set-gender <player-id-or-name> <male|female> [--db <path>]
```

Set `rulebook = "ppa-2025"` in `[tournament]` to choose a Rulebook when creating a Tournament.
Omitting it uses the latest Rulebook for that Tour. The Rally Log stores the choice on the
Tournament, and every Match at that Tournament uses it. To change a stored Rulebook, open
**Edit Match**, then **Edit** next to the Tournament.

### Player Tracking

The annotation app tracks Players on demand. To track all four Players across every calibrated Play Segment of a Match ahead of time and cache the results, run:

```bash
uv run pb-tokei track <match-id> [--db <path>] [--device auto|mps|cuda|cpu]
```

To run Player Tracking on a serverless GPU, set it up in **Settings > Cloud GPU**, or deploy the worker with `uv run pb-tokei cloud deploy`. See [Cloud GPU worker](docs/cloud-gpu.md).

Add `--ball` to find the ball on every Main View and Sideline View Play Segment instead. Ball tracking runs the chosen ball model, `wasb-sbdt/pickleball-v1` unless you choose another ([why](docs/ball-model-choice.md)). List the registered models, then choose one:

```bash
uv run pb-tokei ball-model list
uv run pb-tokei ball-model use <id>
```

The choice applies to the annotation app and the CLI; restart the app after you change it. Add `--ball-model <id>` to `track --ball` to override it for one run. See [ADR 0028](docs/adr/0028-ball-model-versions-are-pinned-in-a-registry-and-served-from-private-r2.md).

### Ball labels

The annotation app's **Label ball** workspace labels the ball frame by frame in Label Clips, to train and test the ball model. Labels live in `ball_labels.sqlite` beside the Rally Log in `databases/`, or beside an external Rally Log. To export every finished Label Clip, run:

```bash
uv run pb-tokei ball-labels export <out-dir> [--db <path>]
```

The export follows TrackNet's CSV layout. `<out-dir>/clips.csv` lists each clip with its video's sha256, path and frame size. `<out-dir>/<clip>/Label.csv` has one row per frame: the frame's file name (frame 12345 is `0012345.jpg`; frames are referenced, not extracted), the visibility (1 visible, 3 occluded, 0 absent) and the ball's pixel coordinates. Unfinished clips and every video of a Gold Set Match are skipped, and stderr says so. Export into a new or empty directory.

Contact and bounce marks on Keyframes, in clips whose events are checked, are the ground truth for comparing ball models' event detection:

```bash
uv run pb-tokei ball-events eval [--ball-model <id>] [--db <path>]
```

Add `--source shots` to score Rally Log Shots instead, with hitter agreement and landing error.

To train the contact and bounce networks on the same clips, see [Train the event network](docs/cloud-gpu.md#train-the-event-network).

#### Import reviewed ball keyframes

In a checkout with Bun, put one object per Label Clip in a JSON array. Use the Match ID and the converted video's SHA-256 from the Rally Log. Use absolute frame numbers and coordinates between 0 and 1, measured from the top left.

```json
[
  {
    "match_id": "12345678-1234-1234-1234-123456789abc",
    "video_sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "camera_view": "sideline",
    "keyframes": [
      {"frame": 120, "x": 0.32, "y": 0.41},
      {"frame": 126, "x": 0.36, "y": 0.38}
    ]
  }
]
```

Choose live play in one view, `main` or `sideline`. Split clips at cuts or when the ball disappears. Place visible keyframes one to six frames apart, closer at turns. Label ball's fill runs between the first and last points, inclusive, and gives a [Repeated Frame](GLOSSARY.md) the label of the picture it repeats. The import records no model proposals.

Keep each Match's converted video in place, because the importer reads it to find the Repeated Frames. It refuses the whole import if a video is missing, isn't the one recorded in the Rally Log or can't be read to the end of the clip's Play Segment. The first run on a large manifest can take a minute or more. Later runs reuse what it found.

Close the annotation app. Preview the added frames by video and view. Matches that share a video share one total.

```bash
uv run python scripts/import_ball_keyframes.py clips.json --db databases/ball_training.duckdb
```

Repeat with `--apply` to save. The importer adds a matching Play Segment if needed, skips identical clips and refuses conflicts, Gold Set videos and the test video. It never overwrites a saved clip: if any differ from the manifest, it lists them and saves nothing. Clips imported from footage with Repeated Frames before the importer took them into account differ in their filled labels. Leave saved clips out of the manifest to keep them. Deleting a clip in Label ball and importing it again replaces it, and loses its marks, tags and other edits. An interrupted import can leave new Play Segments. Repeat the same command to reuse them. Imported clips can be edited in the app without tracking the ball; run **Track ball** for a segment only to see its proposals.

### Annotation app

A local web app for Chrome. Home lists Matches and puts the one you were last working on first, as the Continue Match. Each Match opens in a Premiere-style workspace (Calibrate, Annotate, Review), with the Match's 60 fps video, a Timeline and keyboard playback:

```bash
uv run pb-tokei annotate [--db <path>] [--port 8000] [--no-browser]
```

The app serves on `127.0.0.1` only, opens your browser, and shows the open Rally Log's filename in the header (full path on hover). `annotate` remembers the Rally Log it opens, so `uv run pb-tokei annotate` reopens it from any directory. Relative video paths use the Rally Log's workspace, which is the checkout root for Rally Logs directly in `databases/` and the containing directory for external Rally Logs. If a Match has no playable video, you can fetch and convert it from the app or run the equivalent terminal command shown underneath. See [ADR 0007](docs/adr/0007-relative-video-paths-follow-the-rally-log.md) and [ADR 0009](docs/adr/0009-the-annotation-app-may-fetch-footage.md).

Click the Rally Log's name in the header to switch Rally Log without restarting. Pick one of the last 10 opened, type a path and click **Open**, or type a path and click **New Rally Log**. The app adds `.duckdb` if needed when creating a file and puts checkout-local files under `databases/`. The desktop app offers **Open…** and **New Rally Log…** native dialogs. Relative paths start in the open Rally Log's folder. Unsaved edits are saved before the switch, which is refused while a save is failing. The app then goes Home and remembers the new selection. If `annotate` finds no remembered or default Rally Log, it opens the picker. An explicit `--db` path must resolve to a file. See [ADR 0020](docs/adr/0020-a-narrow-preload-bridge-for-native-file-dialogs.md).

The server has one Rally Log open at a time ([ADR 0008](docs/adr/0008-one-rally-log-per-annotation-server.md)). Other tabs still on the old Rally Log can't save to it any more. Their header shows **Rally Log switched elsewhere: reload**.

Press `?` in the app for every key that works. The full layout and keymap, including planned keys, are in [docs/annotation-ui.md](docs/annotation-ui.md).

### Desktop app

Run the annotation app in an Electron window instead of Chrome ([ADR 0019](docs/adr/0019-the-desktop-app-owns-the-annotation-servers-lifetime.md)). Tested on macOS. Windows and Linux are untested.

Prerequisites are the same as [Quick start](#quick-start) (`uv`, Bun, `yt-dlp`, and `ffmpeg`), without Chrome. Run `uv run pb-tokei dev update` after cloning or pulling to install dependencies and build the front end.

```bash
uv run pb-tokei desktop [--db <path>]
```

To pull, update, and open the app in one step, run `./start [--db <path>]`. A relative `--db` path resolves from the repository root.

To open pb-tokei from Finder, the Dock, or Spotlight, build the local macOS app after running `uv run pb-tokei dev update`.

```bash
cd desktop
bun run package:mac
```

Open `desktop/out/pb-tokei-darwin-<arch>/pb-tokei.app` in Finder. You can move the unsigned app to `~/Applications` to find it in Spotlight or add it to the Dock. The app uses the checkout that built it and recovers `PATH` from your login shell. Build the app again if you move the checkout or change the Electron shell.

To build a standalone macOS `.app` and `.dmg` that needs no source checkout, `uv`, or Bun ([ADR 0023](docs/adr/0023-standalone-signed-and-notarised-macos-dmg.md)), run:

```bash
cd desktop
bun run package:dmg
```

This bundles CPython 3.15, the locked `pb-tokei` package, and the built front end into `desktop/out/pb-tokei-<version>-darwin-<arch>.dmg`. Opening Rally Logs, viewing reports, and annotating already-converted videos work out of the box. Downloading or converting broadcast footage uses `ffmpeg`, `ffprobe`, and `yt-dlp` from your `PATH` (install with `brew install ffmpeg yt-dlp`); if any are missing, the app offers a guided install prompt on launch and under **View > Check Footage Tools...**. For Apple Developer ID signing, notarisation, and GitHub Actions releases, see [docs/macos-release.md](docs/macos-release.md).

The desktop app starts its own annotation server on `127.0.0.1:8765`, separate from `annotate` on port 8000, and reopens the last Rally Log unless you pass `--db <path>`.

Closing the window quits the app, stops the annotation server, and releases the Rally Log's DuckDB lock. If a job would lose its progress, such as a Play Segment that is being tracked, a bar at the bottom of the window says **Quitting after this segment**, with **Quit now** and **Don't quit**. Queued jobs are suspended, and they resume when you next open the Rally Log. The app waits up to 5 seconds for pending saves to land, prompts if a save is failing, and then stops the backend.

The desktop app writes backend stdout and stderr to a rotating log file in Electron's per-user log directory (`~/Library/Logs/pb-tokei/` on macOS, or `app.getPath("logs")` on other platforms). You can open the log file from **View**, then **Show Logs** in the menu bar.

### Match report and dashboard

![The Match report: Game scores, and Serve & Return and Third Shot stats for both Teams and all four Players, with 90% interval bars](docs/images/match-report.png)

Open **Report** from Home or a Match to see Team and Player stats for the whole Match. **Break down by** selects a Shot breakdown and keeps it in the URL. The report reflects the saved Rally Log each time it opens.

To try it with a synthetic Match, run these commands and select **Report** on Home.

```bash
uv run pb-tokei demo-match
uv run pb-tokei annotate --db demo-match.duckdb
```

Open **Players** or **Teams** in the top bar for profiles, stats and Match history across the Rally Log, filtered by Tournament, Tour, Discipline and date range. **Leaderboard** ranks Players or Teams on one stat across selected Matches. **Compare** puts two Players or two Teams side by side and marks the rates whose 90% intervals don't overlap as **Clearly different**. Run `uv run pb-tokei demo-match --many` to try the dashboard with four synthetic Matches, including an MLP Franchise Match and a Match with no Rallies. Lower the Leaderboard's minimum attempts to see rankings from this small sample.

## Project layout

```
src/pb_tokei/      the Python package: CLI, Rally Log, footage, Calibration, Camera Motion, Player Tracking
  events/          Derived facts, Shot Outcome rules and stats
  annotate/        the annotation app's API server (it also serves the built front end)
  rally_log/       the Rally Log's DuckDB schema and queries
web/               the annotation app's front end (React, TypeScript, Vite, Bun)
desktop/           the Electron desktop shell and backend supervisor (TypeScript, Electron Forge, Bun)
tests/             pytest suite
docs/
  adr/             architecture decision records
  annotation-ui.md the annotation app's layout, keys and interaction model
  cloud-storage.md the private R2 bucket that Track on cloud uploads footage to
  cloud-gpu.md     setting up and deploying the Modal GPU worker for Track on cloud
  macos-release.md building, signing, notarising, and releasing the standalone macOS DMG
  design/          clickable UI prototypes
scripts/           developer check pages
GLOSSARY.md        the project's vocabulary
rosters/           your Roster Files (by convention; not in the repository)
footage/           downloaded broadcasts (local only, gitignored)
```

## Contributing

Issues are welcome. Setup, checks, the front-end dev loop and how to propose changes are in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Licensed under the [Apache License 2.0](LICENSE).
