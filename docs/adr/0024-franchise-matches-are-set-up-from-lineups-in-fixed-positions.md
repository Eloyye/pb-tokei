# Franchise Matches are set up from lineups, with a fixed Discipline at each Position

An MLP 2025–2026 Franchise Match is up to four one-Game Matches played in a fixed order: Game 1 is Men's Doubles, Game 2 Women's Doubles, Games 3 and 4 Mixed Doubles. Players partner differently across them. Before this, the annotation app set up one Match at a time and attached it to a Franchise Match. Nothing recorded the order, and an operator typed the same eight Players again for every Game.

- **Position.** A Match in a Franchise Match may have a Position, 1 to 4 (`matches.franchise_position`). `FranchisePosition` in `rally_log/model.py` holds the one map from Position to Discipline, and `web/src/routes/discipline.ts` mirrors it. A Match whose Discipline doesn't fit its Position is refused when it is created, moved or given a Position. A gender edit that would change its Discipline is refused too; the existing lineup check already catches every such edit, because a Match with a Position has every Player's gender set. The schema enforces the rest: a CHECK keeps the Position between 1 and 4, another CHECK allows one only with a `franchise_match_id`, and `UNIQUE (franchise_match_id, franchise_position)` allows one Match per Position. DuckDB raises on a duplicate INSERT or UPDATE and allows any number of NULLs. The store checks the same thing first, under the set-up lock, so the API answers 422 instead of a database error.
- **Legacy Matches.** Matches set up earlier have no Position. They are not backfilled, because nothing recorded their order. Edit Match can give them one: it offers only Positions that are free in the chosen Franchise Match and fit the Match's Discipline. The same select moves a Match into an existing Franchise Match or adds a Game 4 later.
- **One submit, from lineups.** `POST /api/franchise-matches` creates a new Franchise Match with Games 1–3 and an optional Game 4 in one transaction. It lists every Player once and names each Match's Teams by index into that list, so a new Player who plays two Games is created once. In New Match, each Franchise enters two men and two women; the men play Game 1, the women Game 2, a chosen man-woman pair Game 3, and the other pair Game 4. Any Game can substitute Players, but its seats keep its Discipline's genders. Franchise A is Team A in every Game. The app opens Game 1 after creating.
- **Single-Match MLP creation is gone from the API.** `POST /api/matches` no longer takes `franchise_match` and refuses MLP. The Roster File still sets up one MLP Match into a new or existing Franchise Match, with an optional `position`.
- **One footage job.** A footage URL given at setup is fetched once by one footage job that serves every new Match. Cancelling it for one Match only detaches that Match.
- **The 3–0 warning doesn't block.** Game 4 is not played when one Franchise wins Games 1–3. When it did and a Game 4 Match exists, that Match's workspace status bar shows a warning, from `MatchDetailOut.swept_by`. A Match's winner counts only when it is settled: a Retirement or Forfeit gives the Match to the other Team; otherwise, once every Rally of its Game is Done, it is the effective winner of the last Rally. If any of Games 1–3 is unsettled, there is no warning. The warning sits in the status bar, not among the rule issues. Rule issues are tied to a Rally or Adjustment, and a Game 4 that should not exist may have none.

## Considered Options

- **Derive the order from creation time or Discipline:** rejected. Games 3 and 4 share a Discipline, and Matches can be created, moved and deleted in any order.
- **Keep creating MLP Matches one by one with a Position field:** rejected. It means typing eight Players three or four times, and the partner rotation is easy to get wrong.
- **Block or delete a Game 4 after a 3–0:** rejected. The Rally Log may be wrong about Games 1–3 while they are being annotated, and the operator knows what was played.
- **A rule issue for the 3–0 case:** rejected. Rule issues need a Rally or Adjustment to point at, and F8 would have nowhere to go.
- **One footage job per Match:** rejected. Downloads already reuse a file, but each job would still probe, hash and retry separately and show four progress bars for one video.

## Consequences

- `matches` gains `franchise_position`, two CHECKs and a UNIQUE constraint. Older Rally Logs are rebuilt once through the schema stamp (ADR 0021).
- Match lists order a Franchise Match's Matches by Position, and Home and Match details show it, for example "Game 3 · Mixed Doubles".
- Clearing a Match's Franchise Match, or moving its Tournament off MLP, clears its Position.
