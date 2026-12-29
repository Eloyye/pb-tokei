# Contributing to pb-tokei

Issues are welcome: bug reports, questions about a stat, footage that breaks something. For anything beyond a small fix, open an issue before a pull request so we can agree on the approach first.

There is no CLA and no sign-off. Under section 5 of the [Apache License 2.0](LICENSE), anything you submit is licensed under the same terms as the project.

## Language and decisions

- Use the [Glossary](GLOSSARY.md)'s terms in code, issues and pull requests: a Rally, not an "exchange"; a Team, not a "pair". Each entry lists the words to avoid.
- Record decisions that should outlast one pull request as an ADR in [docs/adr/](docs/adr/).
- Coding agents start from [AGENTS.md](AGENTS.md), which links the issue-tracker and triage conventions.

## Setup

You need everything in the README's [Prerequisites](README.md#prerequisites). Then:

```bash
uv run pb-tokei dev update
```

CI also runs `dev update` twice to verify that the first run builds the front end and the second skips the build.

## Updating Poteto agent skills

From the repository root, use uv and Git to preview or apply changes from
[backnotprop/pstack](https://github.com/backnotprop/pstack) on `main`.

```bash
./update-skills --check
./update-skills
```

The shortcut runs `uv run scripts/update_agent_skills.py` with no project dependencies.

The updater uses the source revision in `docs/agents/pstack-models.md` to compute
changes to shared skills, Claude Code links, and the license. It skips unrelated
upstream commits and leaves project settings and custom skills such as `deliver`
in place. If a patch conflicts, review the reported paths and reconcile local
edits before retrying. Review `git status` for new files before committing.

## Checks

The same checks run in CI (the `checks` workflow) on every pull request and on every push to `main`.

Python:

```bash
uv run ruff format --check
uv run ruff check
uv run ty check
uv run pytest
```

Add `-n auto` to run pytest on all your cores. Tests marked `ffmpeg` run the real ffmpeg and ffprobe, and they skip when either is missing from your `PATH`. CI runs those tests in their own job and splits the rest across four jobs with `--shard K/4`.

Run the front-end checks from `web/`. `bun run build` requires `uv` on your `PATH` to hash the build inputs and stamp the bundle.

```bash
bun run typecheck
bun run lint
bun run fmt:check
bun run test
bun run build
```

Run the desktop shell checks from `desktop/`:

```bash
bun run typecheck
bun run lint
bun run fmt:check
bun run test
bun run build
```

## Working on the annotation app

Run the API and the Vite dev server side by side. Vite serves on port 5173 and forwards `/api` to the API on port 8000:

```bash
uv run pb-tokei annotate --no-browser
```

```bash
cd web && bun run dev
```

Then open <http://localhost:5173>. A stale-bundle warning from `annotate` is expected while Vite serves the current front end. The UI's layout, keys and interaction model are specified in [docs/annotation-ui.md](docs/annotation-ui.md).

## Changing the API

The web app uses TypeScript 6 because `openapi-typescript` 7.13 relies on compiler APIs removed in TypeScript 7. The desktop app uses TypeScript 7. When upgrading the web compiler, run `bun run gen:api` and check the generated diff.

The front end's API types in `web/src/api/schema.d.ts` are generated from the FastAPI app. After changing the API, regenerate them from `web/`:

```bash
bun run gen:api
```

CI fails if the committed types don't match the FastAPI schema.

## Pull requests

- Keep each pull request to one issue, and link it (`Closes #N`).
- Pull requests from branches of this repository get an automated Claude review covering correctness, security, maintainability and tests. Pull requests from forks don't, because the workflow needs a repository secret.

## The README screenshots

`docs/images/annotation-app.png` (Home) and `docs/images/match-report.png` (the Match report) are 1440×900 captures of the synthetic demo Rally Log, never broadcast footage. To retake them after a UI change:

1. Write the demo Rally Log with `uv run pb-tokei demo-match --many --db <scratch>/demo.duckdb`.
2. Start the app on it with `PB_TOKEI_STATE_DIR=<scratch>/state uv run pb-tokei annotate --db <scratch>/demo.duckdb --no-browser`, so your remembered Rally Log isn't replaced.
3. Capture each page with headless Chrome, for example:

   ```bash
   "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --hide-scrollbars \
     --window-size=1440,900 --virtual-time-budget=8000 \
     --screenshot=docs/images/annotation-app.png http://127.0.0.1:8000/
   ```

   For the report, use `http://127.0.0.1:8000/matches/<match-id>/report` with the demo Match that has three Games.
