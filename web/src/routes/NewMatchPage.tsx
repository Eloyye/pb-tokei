import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { type FormEvent, useState, useSyncExternalStore } from "react";
import {
  ApiError,
  createFranchiseMatch,
  type CreateFranchiseMatchIn,
  createMatch,
  type CreateMatchIn,
  type Discipline,
  type FranchisePosition,
  type Gender,
  getRallyLog,
  getRoster,
  getTabRallyLog,
  isRetryable,
  type Roster,
  subscribeTabRallyLog,
} from "../api/client";
import { useOpenRallyLogPicker } from "../shell/rallyLog";
import {
  deriveMatchDiscipline,
  DISCIPLINE_LIST,
  DISCIPLINES,
  genderShort,
  requiredGenderForSlot,
} from "./discipline";
import { type EditableRecord, EditRecordDialog } from "./EditRecordDialog";
import { FranchiseLineupFields } from "./FranchiseLineupFields";
import {
  EMPTY_LINEUP,
  franchiseMatchPlayers,
  franchisePositions,
  type Lineup,
  LINEUP_ROLE_KEYS,
  LINEUP_ROLES,
  lineupAssignments,
  lineupSlotNeedsValidation,
  lineupUsage,
  type MatchupAssignment,
  type MatchupAssignments,
  matchupUsage,
  type Overrides,
  resolveMatchup,
  seatGender,
  seatOf,
  type Side,
  SIDES,
} from "./franchiseLineup";
import { isValidMatchDate } from "./matchDate";
import { NameField } from "./NameField";
import { RulebookField } from "./RulebookField";
import { EMPTY_PLAYER_SLOT, PlayerField, type PlayerSlotState } from "./PlayerField";
import type { OtherSlotUsage, RosterPlayerOption } from "./playerMatching";
import {
  effectiveSlotGender,
  otherSlotUsage,
  type PlayerChoice,
  slotProblem,
  slotToPayload,
} from "./playerSlots";

type Tour = CreateMatchIn["tour"];
type FourSlots = [PlayerSlotState, PlayerSlotState, PlayerSlotState, PlayerSlotState];
type FourNotices = [string | null, string | null, string | null, string | null];
type FourForced = [Gender | null, Gender | null, Gender | null, Gender | null];
type PlayerRecord = Extract<EditableRecord, { kind: "player" }>;

const TOURS: Tour[] = ["ppa", "app", "mlp"];
const EMPTY_SLOTS: FourSlots = [
  EMPTY_PLAYER_SLOT,
  EMPTY_PLAYER_SLOT,
  EMPTY_PLAYER_SLOT,
  EMPTY_PLAYER_SLOT,
];
const EMPTY_NOTICES: FourNotices = [null, null, null, null];

function slotTeamLabel(index: number): "Team A" | "Team B" {
  return index < 2 ? "Team A" : "Team B";
}

function otherSlotsFor(slots: FourSlots, selfIndex: number): OtherSlotUsage {
  return otherSlotUsage(
    slots.flatMap((slot, index) =>
      index === selfIndex ? [] : [{ slot, label: slotTeamLabel(index) }],
    ),
  );
}

function unconfirmNearMatch(slot: PlayerSlotState): PlayerSlotState {
  return slot.kind === "new" ? { ...slot, confirmedNearMatch: false } : slot;
}

function resetNearMatchConfirmations(slots: FourSlots): FourSlots {
  return slots.map(unconfirmNearMatch) as FourSlots;
}

function mapLineups(
  lineups: Record<Side, Lineup>,
  update: (slot: PlayerSlotState) => PlayerSlotState,
): Record<Side, Lineup> {
  function mapLineup(lineup: Lineup): Lineup {
    const slots = { ...lineup.slots };
    for (const role of LINEUP_ROLE_KEYS) slots[role] = update(slots[role]);
    return { ...lineup, slots };
  }
  return { a: mapLineup(lineups.a), b: mapLineup(lineups.b) };
}

function mapOverrides(
  overrides: Overrides,
  update: (slot: PlayerSlotState) => PlayerSlotState,
): Overrides {
  function mapAssignment(assignment: MatchupAssignment): MatchupAssignment {
    return typeof assignment === "string" ? assignment : update(assignment);
  }
  const next: Overrides = {};
  for (const [position, [a1, a2, b1, b2]] of Object.entries(overrides)) {
    next[Number(position) as FranchisePosition] = [
      mapAssignment(a1),
      mapAssignment(a2),
      mapAssignment(b1),
      mapAssignment(b2),
    ];
  }
  return next;
}

function clearSlotDraftGenders(slots: FourSlots): FourSlots {
  return slots.map((slot) => {
    if (slot.kind === "new") return { ...slot, gender: "" };
    if (slot.kind === "existing") return { ...slot, backfillGender: "" };
    return slot;
  }) as FourSlots;
}

function intrinsicSlotGender(
  slot: PlayerSlotState,
  players: readonly RosterPlayerOption[],
): Gender | "" {
  if (slot.kind === "existing") {
    const known = players.find((player) => player.id === slot.id);
    return known?.gender ?? slot.backfillGender ?? "";
  }
  if (slot.kind === "new") return slot.gender;
  return "";
}

function forcedGendersFor(
  slots: FourSlots,
  players: readonly RosterPlayerOption[],
  disciplineHelper: Discipline | "",
): FourForced {
  const intrinsic = slots.map((slot) => intrinsicSlotGender(slot, players));
  return [
    requiredGenderForSlot(disciplineHelper, intrinsic[1]!),
    requiredGenderForSlot(disciplineHelper, intrinsic[0]!),
    requiredGenderForSlot(disciplineHelper, intrinsic[3]!),
    requiredGenderForSlot(disciplineHelper, intrinsic[2]!),
  ];
}

function helperConflict(
  helper: Discipline | "",
  slots: FourSlots,
  players: readonly RosterPlayerOption[],
  forced: FourForced,
  derivedDiscipline: Discipline | null,
): string | null {
  if (!helper) return null;
  if (derivedDiscipline && derivedDiscipline !== helper) {
    return `Selected Players form ${DISCIPLINES[derivedDiscipline]}, not ${DISCIPLINES[helper]}.`;
  }
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]!;
    if (slot.kind !== "existing") continue;
    const known = players.find((player) => player.id === slot.id);
    const required = forced[i];
    if (known?.gender && required && known.gender !== required) {
      return `${known.name} (${genderShort(known.gender)}) does not fit ${DISCIPLINES[helper]}.`;
    }
  }
  return null;
}

export function NewMatchPage() {
  const openPicker = useOpenRallyLogPicker();
  const rallyLog = useQuery({ queryKey: ["rally-log"], queryFn: getRallyLog });
  // Bind the tab before loading the options so the roster and submission use the same Rally Log.
  const path = useSyncExternalStore(subscribeTabRallyLog, getTabRallyLog);
  const roster = useQuery({
    queryKey: ["roster", path],
    queryFn: path === null ? skipToken : () => getRoster(path),
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: (failures, error) => failures < 3 && isRetryable(error),
  });

  if (path === null && rallyLog.isError) {
    return <p className="notice error">{rallyLog.error.message}</p>;
  }
  if (path === null && !rallyLog.isPending) {
    return (
      <p className="notice">
        <button type="button" className="button" onClick={openPicker}>
          Choose a Rally Log
        </button>
      </p>
    );
  }
  if (path === null || roster.isPending) return <p className="notice">Loading roster…</p>;
  if (roster.isError && roster.data === undefined) {
    const stale = roster.error instanceof ApiError && roster.error.status === 409;
    return (
      <p className="notice error" role="alert">
        {roster.error.message}{" "}
        <button
          type="button"
          className="button"
          onClick={() => (stale ? openPicker() : void roster.refetch())}
        >
          {stale ? "Choose a Rally Log" : "Retry"}
        </button>
      </p>
    );
  }

  return (
    <NewMatchForm key={path} roster={roster.data} rosterFetching={roster.isFetching} path={path} />
  );
}

function NewMatchForm({
  roster,
  rosterFetching,
  path,
}: {
  roster: Roster;
  rosterFetching: boolean;
  path: string;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [tournamentName, setTournamentName] = useState("");
  const [tourChoice, setTourChoice] = useState<Tour | "">("");
  const [rulebookChoice, setRulebookChoice] = useState<string>();
  const [date, setDate] = useState("");
  const [disciplineHelper, setDisciplineHelper] = useState<Discipline | "">("");
  const [slots, setSlots] = useState<FourSlots>(EMPTY_SLOTS);
  const [slotNotices, setSlotNotices] = useState<FourNotices>(EMPTY_NOTICES);
  const [franchiseA, setFranchiseA] = useState("");
  const [franchiseB, setFranchiseB] = useState("");
  const [lineups, setLineups] = useState<Record<Side, Lineup>>({
    a: EMPTY_LINEUP,
    b: EMPTY_LINEUP,
  });
  const [overrides, setOverrides] = useState<Overrides>({});
  // Game 4 is set up unless the operator knows it wasn't played: adding it later needs Edit Match.
  const [includeFourth, setIncludeFourth] = useState(true);
  const [footage, setFootage] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  // The slot whose Player is being edited; null for an MLP lineup or Game slot.
  const [editingTarget, setEditingTarget] = useState<{
    slotIndex: number | null;
    record: PlayerRecord;
  } | null>(null);

  function invalidateCreated() {
    void queryClient.invalidateQueries({ queryKey: ["matches"], exact: true });
    void queryClient.invalidateQueries({ queryKey: ["roster", path], exact: true });
    void queryClient.invalidateQueries({ queryKey: ["players"] });
    void queryClient.invalidateQueries({ queryKey: ["teams"] });
  }

  function refreshAfterRejection(error: Error) {
    // A Player may have changed since this form opened.
    if (error instanceof ApiError && error.status === 422) {
      setSlots((current) => resetNearMatchConfirmations(current));
      setLineups((current) => mapLineups(current, unconfirmNearMatch));
      setOverrides((current) => mapOverrides(current, unconfirmNearMatch));
      void queryClient.invalidateQueries({ queryKey: ["roster", path], exact: true });
    }
  }

  const create = useMutation({
    mutationFn: (body: CreateMatchIn) => createMatch(body, path),
    onSuccess: invalidateCreated,
    onError: refreshAfterRejection,
  });
  const createFranchise = useMutation({
    mutationFn: (body: CreateFranchiseMatchIn) => createFranchiseMatch(body, path),
    onSuccess: invalidateCreated,
    onError: refreshAfterRejection,
  });
  const pending = create.isPending || createFranchise.isPending;

  const tournamentText = tournamentName.trim();
  const franchiseAText = franchiseA.trim();
  const franchiseBText = franchiseB.trim();
  const namedTournaments = roster.tournaments.filter(({ name }) => name === tournamentText);
  const firstTournament = namedTournaments[0];
  const tournament =
    namedTournaments.find(({ tour }) => tour === tourChoice) ??
    (namedTournaments.every(({ tour }) => tour === firstTournament?.tour)
      ? firstTournament
      : undefined);
  const tour = tournament?.tour ?? tourChoice;
  const positions = franchisePositions(includeFourth);
  const matchups = positions.map((position) => ({
    position,
    slots: resolveMatchup(overrides[position] ?? lineupAssignments(position, lineups), lineups),
  }));

  const forcedGenders = forcedGendersFor(slots, roster.players, disciplineHelper);
  const effectiveGenders = slots.map((slot, index) =>
    effectiveSlotGender(slot, roster.players, forcedGenders[index]!),
  ) as [Gender | "", Gender | "", Gender | "", Gender | ""];
  const derived = deriveMatchDiscipline(
    [effectiveGenders[0], effectiveGenders[1]],
    [effectiveGenders[2], effectiveGenders[3]],
  );
  const helperMismatch = helperConflict(
    disciplineHelper,
    slots,
    roster.players,
    forcedGenders,
    derived.discipline,
  );

  function changeTournament(name: string, selectedTour?: Tour) {
    setTournamentName(name);
    setTourChoice(selectedTour ?? (tournament ? "" : tourChoice));
    setRulebookChoice(undefined);
  }

  function changeDisciplineHelper(next: Discipline | "") {
    setDisciplineHelper(next);
    setValidationError(null);
    setSlots(clearSlotDraftGenders);
  }

  function updateSlot(index: number, next: PlayerSlotState) {
    setValidationError(null);
    setSlots((current) => {
      const copy: FourSlots = [...current];
      copy[index] = next;
      return copy;
    });
    setSlotNotices((current) => {
      if (current[index] === null) return current;
      const copy: FourNotices = [...current];
      copy[index] = null;
      return copy;
    });
  }

  function changeOverride(position: FranchisePosition, next: MatchupAssignments | null) {
    setValidationError(null);
    setOverrides((current) => {
      const copy = { ...current };
      if (next) copy[position] = next;
      else delete copy[position];
      return copy;
    });
  }

  function openEditPlayer(slotIndex: number | null, player: RosterPlayerOption) {
    setEditingTarget({
      slotIndex,
      record: {
        kind: "player",
        id: player.id,
        name: player.name,
        handedness: player.handedness,
        gender: player.gender,
      },
    });
  }

  function handlePlayerSaved(
    target: { slotIndex: number | null; record: PlayerRecord },
    message: string,
    savedId: string,
    savedName: string,
  ) {
    setEditingTarget(null);
    setStatusMessage(message);

    const slotIndex = target.slotIndex;
    if (savedId !== target.record.id && slotIndex === null) {
      // Merged: the lineups and Games hold the Player it was merged into.
      const merged = (slot: PlayerSlotState): PlayerSlotState =>
        slot.kind === "existing" && slot.id === target.record.id
          ? { kind: "existing", id: savedId, backfillGender: "" }
          : slot;
      setLineups((current) => mapLineups(current, merged));
      setOverrides((current) => mapOverrides(current, merged));
    } else if (savedId !== target.record.id && slotIndex !== null) {
      const conflictIndex = slots.findIndex(
        (slot, index) => index !== slotIndex && slot.kind === "existing" && slot.id === savedId,
      );
      if (conflictIndex >= 0) {
        const mergedName =
          savedName ||
          roster.players.find((player) => player.id === savedId)?.name ||
          "that Player";
        setSlots((current) => {
          const copy: FourSlots = [...current];
          copy[slotIndex] = EMPTY_PLAYER_SLOT;
          return copy;
        });
        setSlotNotices((current) => {
          const copy: FourNotices = [...current];
          copy[slotIndex] =
            `Merged into ${mergedName}, who is already in ${slotTeamLabel(conflictIndex)}. Choose another Player.`;
          return copy;
        });
      } else {
        updateSlot(slotIndex, { kind: "existing", id: savedId, backfillGender: "" });
      }
    }

    void queryClient.invalidateQueries({ queryKey: ["roster", path], exact: true });
    void queryClient.invalidateQueries({ queryKey: ["matches"], exact: true });
    void queryClient.invalidateQueries({ queryKey: ["players"] });
    void queryClient.invalidateQueries({ queryKey: ["teams"] });
  }

  function validateSlots(): string | null {
    for (let i = 0; i < slots.length; i++) {
      const problem = slotProblem(slots[i]!, {
        players: roster.players,
        others: otherSlotsFor(slots, i),
        gender: effectiveGenders[i]!,
        missing: "Choose or create all four Players.",
      });
      if (problem) return problem;
    }
    if (derived.error) return derived.error;
    return null;
  }

  /** Why the lineups and Games can't be submitted yet, or null when they are ready. */
  function validateLineups(): string | null {
    for (const side of SIDES) {
      const lineup = lineups[side];
      for (const role of LINEUP_ROLE_KEYS) {
        const slot = lineup.slots[role];
        if (!lineupSlotNeedsValidation(role, slot)) continue;
        const problem = slotProblem(slot, {
          players: roster.players,
          others: lineupUsage(lineups, { side, role }),
          gender: effectiveSlotGender(slot, roster.players, LINEUP_ROLES[role].gender),
          missing: "Choose or create every Player in both lineups.",
          duplicate: "A Player can't be in a lineup twice.",
        });
        if (problem) return problem;
      }
    }
    for (const { position, slots: gameSlots } of matchups) {
      if (!overrides[position]) continue;
      for (let index = 0; index < gameSlots.length; index++) {
        const slot = gameSlots[index]!;
        const problem = slotProblem(slot, {
          players: roster.players,
          others: matchupUsage(gameSlots, index),
          gender: effectiveSlotGender(slot, roster.players, seatGender(position, seatOf(index))),
          missing: `Choose or create every Player of Game ${position}.`,
        });
        if (problem) return problem;
      }
    }
    return null;
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    create.reset();
    createFranchise.reset();
    setSubmitted(true);

    let error: string | null = null;
    if (!tournamentText) error = "Enter a Tournament name.";
    else if (!tour) error = "Choose a Tour.";
    else if (!date) error = "Enter a Match date.";
    else if (!isValidMatchDate(date)) error = "Enter a valid Match date (YYYY-MM-DD).";
    if (tour === "mlp") submitFranchiseMatch(error);
    else submitMatch(error);
  }

  function goToMatch(id: string) {
    if (getTabRallyLog() !== path) return;
    void navigate({
      to: "/matches/$matchId/$workspace",
      params: { matchId: id, workspace: "annotate" },
      replace: true,
    });
  }

  function submitMatch(fieldError: string | null) {
    const error = fieldError ?? validateSlots();
    const payloads = slots.map((slot, index) =>
      slotToPayload(slot, roster.players, forcedGenders[index]!),
    );
    setValidationError(error);
    if (error || !tour || payloads.some((item) => item === null)) return;

    const [a1, a2, b1, b2] = payloads as [PlayerChoice, PlayerChoice, PlayerChoice, PlayerChoice];
    create.mutate(
      {
        date,
        tournament: tournamentText,
        tour,
        ...(!tournament && rulebookChoice ? { rulebook: rulebookChoice } : {}),
        team_a: [a1, a2],
        team_b: [b1, b2],
        footage_url: footage.trim() || undefined,
      },
      { onSuccess: ({ id }) => goToMatch(id) },
    );
  }

  function submitFranchiseMatch(fieldError: string | null) {
    let error = fieldError;
    if (!error) {
      if (!franchiseAText || !franchiseBText) error = "Enter both Franchise names.";
      else if (franchiseAText === franchiseBText) error = "A Franchise can't play itself.";
      else error = validateLineups();
    }
    const built = error ? null : franchiseMatchPlayers(matchups, roster.players, lineups);
    if (built && "error" in built) error = built.error;
    setValidationError(error);
    if (error || !built || "error" in built) return;

    createFranchise.mutate(
      {
        date,
        tournament: tournamentText,
        ...(!tournament && rulebookChoice ? { rulebook: rulebookChoice } : {}),
        franchise_a: franchiseAText,
        franchise_b: franchiseBText,
        ...built.value,
        footage_url: footage.trim() || undefined,
      },
      { onSuccess: ({ match_ids }) => goToMatch(match_ids[0]!) },
    );
  }

  const error = validationError ?? create.error?.message ?? createFranchise.error?.message;
  return (
    <main className="new-match">
      <div className="new-match-content">
        <h1>New Match</h1>
        {statusMessage && <output className="edit-match-status">{statusMessage}</output>}
        {error && (
          <p className="new-match-error" role="alert">
            {error}
          </p>
        )}
        <form onSubmit={submit} noValidate>
          <fieldset className="new-match-fields" disabled={pending}>
            <div className="new-match-tournament">
              <NameField
                label="Tournament"
                name={tournamentName}
                choices={roster.tournaments}
                choiceLabel={(item) => `${item.name} · ${item.tour.toUpperCase()}`}
                onChange={changeTournament}
                onPick={(item) => changeTournament(item.name, item.tour)}
              />
              <label className="new-match-field">
                Tour
                <select
                  value={tour}
                  disabled={tournament !== undefined}
                  required
                  onChange={(event) => {
                    setTourChoice(event.target.value as Tour | "");
                    setRulebookChoice(undefined);
                  }}
                >
                  <option value="">Choose a Tour</option>
                  {TOURS.map((item) => (
                    <option key={item} value={item}>
                      {item.toUpperCase()}
                    </option>
                  ))}
                </select>
              </label>
              <RulebookField
                options={tour ? (roster.rulebooks[tour] ?? []) : []}
                value={tournament?.rulebook ?? rulebookChoice}
                onChange={tournament ? undefined : setRulebookChoice}
              />
              <label className="new-match-field">
                Date
                <input
                  type="date"
                  value={date}
                  required
                  onChange={(event) => setDate(event.target.value)}
                />
              </label>
              {tour !== "mlp" && (
                <label className="new-match-field">
                  <span>
                    Discipline <span className="new-match-optional">(optional)</span>
                  </span>
                  <select
                    aria-label="Discipline"
                    value={disciplineHelper}
                    onChange={(event) =>
                      changeDisciplineHelper(event.target.value as Discipline | "")
                    }
                  >
                    <option value="">Any</option>
                    {DISCIPLINE_LIST.map((item) => (
                      <option key={item} value={item}>
                        {DISCIPLINES[item]}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>

            {tour === "mlp" ? (
              <>
                <section className="new-match-franchises" aria-labelledby="franchise-match-heading">
                  <h2 id="franchise-match-heading">Franchise Match</h2>
                  <div className="new-match-teams">
                    <NameField
                      label="Franchise A (Team A)"
                      name={franchiseA}
                      choices={roster.franchises}
                      onChange={setFranchiseA}
                      onPick={({ name }) => setFranchiseA(name)}
                    />
                    <NameField
                      label="Franchise B (Team B)"
                      name={franchiseB}
                      choices={roster.franchises}
                      onChange={setFranchiseB}
                      onPick={({ name }) => setFranchiseB(name)}
                    />
                  </div>
                </section>
                <FranchiseLineupFields
                  franchiseNames={{ a: franchiseA, b: franchiseB }}
                  lineups={lineups}
                  overrides={overrides}
                  includeFourth={includeFourth}
                  players={roster.players}
                  showValidation={submitted}
                  rosterFetching={rosterFetching}
                  disabled={pending}
                  onChangeLineup={(side, next) => {
                    setValidationError(null);
                    setLineups((current) => ({ ...current, [side]: next }));
                  }}
                  onChangeOverride={changeOverride}
                  onIncludeFourthChange={setIncludeFourth}
                  onEditPlayer={(player) => openEditPlayer(null, player)}
                />
              </>
            ) : (
              <>
                <div className="new-match-teams">
                  <TeamFields
                    side="A"
                    slotOffset={0}
                    slots={slots}
                    slotNotices={slotNotices}
                    forcedGenders={forcedGenders}
                    disciplineHelper={disciplineHelper}
                    players={roster.players}
                    showValidation={submitted}
                    rosterFetching={rosterFetching}
                    disabled={pending}
                    onChangeSlot={updateSlot}
                    onEditPlayer={openEditPlayer}
                  />
                  <TeamFields
                    side="B"
                    slotOffset={2}
                    slots={slots}
                    slotNotices={slotNotices}
                    forcedGenders={forcedGenders}
                    disciplineHelper={disciplineHelper}
                    players={roster.players}
                    showValidation={submitted}
                    rosterFetching={rosterFetching}
                    disabled={pending}
                    onChangeSlot={updateSlot}
                    onEditPlayer={openEditPlayer}
                  />
                </div>

                {derived.discipline && (
                  <p className="new-match-discipline">
                    Discipline:{" "}
                    <span className="pill discipline-pill">{DISCIPLINES[derived.discipline]}</span>
                  </p>
                )}
                {derived.error && !error && (
                  <p className="new-match-error new-match-inline-error" role="alert">
                    {derived.error}
                  </p>
                )}
                {!derived.error && helperMismatch && (
                  <output className="new-match-warning">{helperMismatch}</output>
                )}
              </>
            )}

            <label className="new-match-field">
              <span>
                Footage URL <span className="new-match-optional">(optional)</span>
              </span>
              <input
                type="url"
                placeholder="https://www.youtube.com/watch?v=…"
                value={footage}
                autoComplete="off"
                onChange={(event) => setFootage(event.target.value)}
              />
            </label>
          </fieldset>

          <div className="new-match-actions">
            <button type="submit" className="button primary" disabled={pending}>
              {tour === "mlp"
                ? createFranchise.isPending
                  ? "Creating Franchise Match…"
                  : "Create Franchise Match"
                : create.isPending
                  ? "Creating Match…"
                  : "Create Match"}
            </button>
            <Link to="/" className="button">
              Cancel
            </Link>
          </div>
        </form>

        {editingTarget && (
          <EditRecordDialog
            key={`player:${editingTarget.record.id}`}
            record={editingTarget.record}
            rallyLog={path}
            scope="global"
            onClose={() => setEditingTarget(null)}
            onSaved={(message, savedId, savedName) =>
              handlePlayerSaved(editingTarget, message, savedId, savedName)
            }
          />
        )}
      </div>
    </main>
  );
}

function TeamFields({
  side,
  slotOffset,
  slots,
  slotNotices,
  forcedGenders,
  disciplineHelper,
  players,
  showValidation,
  rosterFetching,
  disabled,
  onChangeSlot,
  onEditPlayer,
}: {
  side: "A" | "B";
  slotOffset: 0 | 2;
  slots: FourSlots;
  slotNotices: FourNotices;
  forcedGenders: FourForced;
  disciplineHelper: Discipline | "";
  players: Roster["players"];
  showValidation: boolean;
  rosterFetching: boolean;
  disabled: boolean;
  onChangeSlot: (index: number, next: PlayerSlotState) => void;
  onEditPlayer: (index: number, player: RosterPlayerOption) => void;
}) {
  return (
    <fieldset className="new-match-team">
      <legend>
        <span className={`swatch team-${side.toLowerCase()}`} aria-hidden="true" /> Team {side}
      </legend>
      {[0, 1].map((offset) => {
        const index = slotOffset + offset;
        return (
          <div className="new-match-player-slot" key={index}>
            <PlayerField
              label={`Player ${offset + 1}`}
              value={slots[index]!}
              players={players}
              otherSlots={otherSlotsFor(slots, index)}
              forcedGender={forcedGenders[index]!}
              disciplineHelper={disciplineHelper}
              showValidation={showValidation}
              externalNotice={slotNotices[index]!}
              rosterFetching={rosterFetching}
              disabled={disabled}
              onChange={(next) => onChangeSlot(index, next)}
              onEditPlayer={(player) => onEditPlayer(index, player)}
            />
          </div>
        );
      })}
    </fieldset>
  );
}
