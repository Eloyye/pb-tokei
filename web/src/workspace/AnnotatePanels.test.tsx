// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { type ComponentProps, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FranchisePosition, Game, MatchDetail, ShotPosition } from "../api/client";
import {
  acceptInferred,
  type AnnotateContext,
  type AnnotateEdit,
  addAdjustment,
  addShot,
  EMPTY_CHALLENGE,
  editAdjustment,
  markRallyEnd,
  markRallyStart,
  NO_SELECTION,
  type Selection,
  selectedRally,
  selectedShot,
  setChallenge,
  setRallyField,
} from "../lib/annotate";
import { FIT_COURT } from "../lib/courtView";
import { inferred, newRally, newShot, numberShots, observed, UNKNOWN } from "../lib/rallyLog";
import { checkMatch, type RuleIssue } from "../lib/ruleChecks";
import { ROSTER } from "../lib/testRoster";
import { wheelEvent } from "../test/wheelEvent";
import { InspectorPanel, type InspectorTab, type RallyEditor } from "./Inspector";
import { gameStatusKind, isFinishedGame, RalliesPanel } from "./RalliesPanel";
import { CourtPanel } from "./SidePanels";
import { Timeline } from "./Timeline";

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

const MATCH: MatchDetail = {
  id: "match-1",
  date: "2026-04-12",
  tournament: "PPA Atlanta Open 2026",
  team_a: ["Anna Bright", "Ben Johns"],
  team_b: ["Cara Lee", "Dan Kim"],
  discipline: "mixed_doubles",
  franchise_a: null,
  franchise_b: null,
  franchise_position: null,
  video_status: "ready",
  annotation_mode: "gold",
  assisted_ratio_budget: 0.25,
  broadcast_seconds: null,
  operator_time_ratio: null,
  operator_time: {
    active_seconds: 0,
    calibrate_seconds: 0,
    annotate_seconds: 0,
    review_seconds: 0,
  },
  footage_job: null,
  done_rallies: 0,
  total_rallies: 0,
  games: [],
  total_segments: 0,
  mapped_segments: 0,
  tracked_segments: 0,
  in_progress_rallies: 0,
  last_worked_at: null,
  reviewed: false,
  gold_set: false,
  fix_command: null,
  source_url: null,
  original_present: true,
  footage_dir: "/data/footage",
  source_video_path: null,
  video_frames: null,
  tournament_id: "t-1",
  tour: "ppa",
  rulebook: "ppa-2026",
  rules: null,
  franchise_match_id: null,
  positions: [],
  franchise_a_id: null,
  franchise_b_id: null,
  team_a_id: "A",
  team_b_id: "B",
  players: [...ROSTER.players],
};

const at = (x: number, y: number): ShotPosition => ({
  position: observed({ x, y }),
  settled: inferred(false),
});

/** Game 1: Rally 1 (frames 100–400) with two Shots, and an open Rally 2 from 600. */
function annotated(): AnnotateEdit {
  let state: AnnotateEdit = { games: [], selection: NO_SELECTION, message: "" };
  const step = (frame: number, edit: (c: AnnotateContext) => AnnotateEdit) => {
    state = edit({ games: state.games, selection: state.selection, roster: ROSTER, frame });
  };
  const snapshot = { a1: at(-5, -21), a2: at(5, -20), b1: at(4, 21), b2: at(-3, 4) };
  step(100, markRallyStart);
  step(120, (c) => addShot(c, snapshot));
  step(170, (c) => addShot(c, snapshot));
  step(400, markRallyEnd);
  step(600, markRallyStart);
  return state;
}

/** The score called cell of the Rallies panel row labelled `label` (e.g. "R2"). */
function rallyScoreCell(label: string): Element {
  const num = [...document.querySelectorAll(".r-row .num")].find((n) => n.textContent === label)!;
  return num.closest(".r-row")!.querySelector(".sc")!;
}

/** The Rallies panel for `games` with no-op handlers. */
function renderedRalliesPanel(
  games: AnnotateEdit["games"],
  selection: Selection = NO_SELECTION,
  franchise?: ComponentProps<typeof RalliesPanel>["franchise"],
) {
  return (
    <RalliesPanel
      focused={false}
      games={games}
      franchise={franchise}
      selection={selection}
      roster={ROSTER}
      onSelectRally={vi.fn<(game: number, rally: number) => void>()}
      onSelectGame={vi.fn<() => void>()}
      onAddUnseen={vi.fn<() => void>()}
      onAddGame={vi.fn<() => void>()}
      onDeleteGame={vi.fn<() => void>()}
    />
  );
}

describe("RalliesPanel", () => {
  it("lists Rallies by Game with status, score and Done count, and selects on click", () => {
    const { games } = annotated();
    const onSelectRally = vi.fn<(game: number, rally: number) => void>();
    render(
      <RalliesPanel
        focused={false}
        games={games}
        selection={{ game: 0, rally: 1, entry: null }}
        roster={ROSTER}
        onSelectRally={onSelectRally}
        onSelectGame={vi.fn<() => void>()}
        onAddUnseen={vi.fn<() => void>()}
        onAddGame={vi.fn<() => void>()}
        onDeleteGame={vi.fn<() => void>()}
      />,
    );
    expect(screen.getByText("0 / 2")).toBeTruthy();
    const rows = screen.getAllByRole("button", { pressed: false });
    const first = rows.find((r) => r.textContent?.includes("R1"))!;
    expect(first.textContent).toContain("0-0-2");
    expect(first.textContent).toContain("100–400");
    expect(screen.getByRole("button", { pressed: true }).textContent).toContain("600–…");
    fireEvent.click(first);
    expect(onSelectRally).toHaveBeenCalledWith(0, 0);
  });

  it("lists a Franchise Match's Games still to start, and stops after the last", () => {
    const onStart = vi.fn<(position: FranchisePosition) => void>();
    const third = { ...annotated().games[0]!, number: 3 };
    const { rerender } = render(
      renderedRalliesPanel([third], NO_SELECTION, {
        unstarted: [4],
        next: { ok: true, number: 4, games: {}, message: "" },
        onStart,
      }),
    );
    expect(screen.getByRole("region", { name: "Game 3" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "+ Game 4" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Start here" }));
    expect(onStart).toHaveBeenCalledExactlyOnceWith(4);

    rerender(
      renderedRalliesPanel([third], NO_SELECTION, {
        unstarted: [],
        next: { ok: false, number: null, reason: "Game 4 is the last Game on this video" },
        onStart,
      }),
    );
    const add = screen.getByRole("button", { name: "+ Game" });
    expect(add.getAttribute("aria-disabled")).toBe("true");
    expect(add.title).toBe("Game 4 is the last Game on this video");
    expect(screen.queryByRole("button", { name: "Start here" })).toBeNull();
  });

  it("shows an Inferred score called dimmed and italic until it is confirmed as Observed", () => {
    const state = annotated();
    state.games[0]!.rallies[1]!.score = inferred({ serving: 0, receiving: 0, server_number: 2 });
    const { rerender } = render(renderedRalliesPanel(state.games, state.selection));
    expect(rallyScoreCell("R2").classList.contains("cert-inferred")).toBe(true);
    expect(rallyScoreCell("R2").textContent).toBe("0-0-2");

    const confirmed = acceptInferred(
      { ...state, selection: { game: 0, rally: 1, entry: null }, roster: ROSTER, frame: 600 },
      "rally",
      "score",
    );
    rerender(renderedRalliesPanel(confirmed.games, state.selection));
    expect(rallyScoreCell("R2").classList.contains("cert-inferred")).toBe(false);
    expect(rallyScoreCell("R2").classList.contains("cert-observed")).toBe(true);
    expect(rallyScoreCell("R2").textContent).toBe("0-0-2");
  });

  it("shows an Unknown score called as a dashed swatch and a dash", () => {
    const state = annotated();
    state.games[0]!.rallies[0]!.score = UNKNOWN;
    state.games[0]!.rallies[0]!.serving_team_id = UNKNOWN;
    render(renderedRalliesPanel(state.games, state.selection));
    const cell = rallyScoreCell("R1");
    expect(cell.classList.contains("cert-unknown")).toBe(true);
    expect(cell.textContent).toBe("—");
    expect(cell.querySelector(".swatch.unknown")).toBeTruthy();
  });
});

function RalliesHarness({ initial }: { initial: Game[] }) {
  const [games, setGames] = useState(initial);
  return (
    <RalliesPanel
      focused={false}
      games={games}
      selection={NO_SELECTION}
      roster={ROSTER}
      onSelectRally={vi.fn<() => void>()}
      onSelectGame={vi.fn<() => void>()}
      onAddUnseen={vi.fn<() => void>()}
      onAddGame={vi.fn<() => void>()}
      onDeleteGame={vi.fn<() => void>()}
      onEditAdjustment={(gi, index, change) =>
        setGames(
          (current) =>
            editAdjustment(
              { games: current, selection: NO_SELECTION, roster: ROSTER, frame: 0 },
              gi,
              index,
              change,
            ).games,
        )
      }
    />
  );
}

describe("RalliesPanel Adjustments", () => {
  it("shows Adjustment rows between Rallies and edits them in place", () => {
    const { games } = annotated();
    const withFoul = addAdjustment(
      { games, selection: NO_SELECTION, roster: ROSTER, frame: 0 },
      0,
      1,
    ).games;
    render(<RalliesHarness initial={withFoul} />);
    const list = screen.getByLabelText("Rallies");
    const row = screen.getByRole("group", { name: "Technical Foul after Rally 1" });
    // The row sits between R1 and R2.
    const order = Array.from(list.querySelectorAll(".r-row, .adj-row")).map((el) =>
      el.classList.contains("adj-row") ? "adj" : el.querySelector(".num")?.textContent,
    );
    expect(order).toEqual(["R1", "adj", "R2"]);

    fireEvent.click(within(row).getByRole("radio", { name: "Correction" }));
    const correction = screen.getByRole("group", { name: "Score Correction after Rally 1" });
    const input = within(correction).getByLabelText("Corrected score");
    fireEvent.change(input, { target: { value: "5-3-1" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect((within(correction).getByLabelText("Corrected score") as HTMLInputElement).value).toBe(
      "5-3-1",
    );

    fireEvent.click(within(correction).getByRole("radio", { name: /Lee/ }));
    fireEvent.click(within(correction).getByRole("radio", { name: "Kim" }));
    expect(
      within(correction).getByRole("radio", { name: "Kim" }).getAttribute("aria-checked"),
    ).toBe("true");

    fireEvent.click(within(correction).getByRole("button", { name: "Delete Score Correction" }));
    expect(screen.queryByRole("group", { name: /after Rally 1/ })).toBeNull();
  });
});

function InspectorHarness({
  initial,
  tab: initialTab = "shot",
  onEditSpy,
}: {
  initial: AnnotateEdit;
  tab?: InspectorTab;
  onEditSpy?: (edit: AnnotateEdit) => void;
}) {
  const [state, setState] = useState(initial);
  const [tab, setTab] = useState<InspectorTab>(initialTab);
  const [editor, setEditor] = useState<RallyEditor | null>(null);
  const [cursor, setCursor] = useState({ shot: 1, rally: 0 });
  const onEdit = (edit: (ctx: AnnotateContext) => AnnotateEdit) => {
    const next = edit({ ...state, roster: ROSTER, frame: 150 });
    onEditSpy?.(next);
    setState(next);
  };
  return (
    <InspectorPanel
      focused={false}
      tab={tab}
      onTabChange={setTab}
      games={state.games}
      selection={state.selection}
      roster={ROSTER}
      frame={150}
      cursor={cursor}
      onCursor={(activeTab, index) => setCursor((current) => ({ ...current, [activeTab]: index }))}
      editor={editor}
      onOpenEditor={setEditor}
      onCloseEditor={(field) => setEditor((active) => (active === field ? null : active))}
      onToggleChallenge={() => {
        if (editor === "challenge") return setEditor(null);
        if (!selectedRally(state.games, state.selection)?.challenge)
          onEdit((ctx) => setChallenge(ctx, EMPTY_CHALLENGE));
        setEditor("challenge");
      }}
      onEdit={onEdit}
      onMoveContactHere={vi.fn<() => void>()}
      onSyncFromTracking={vi.fn<() => void>()}
      onDeleteRally={vi.fn<() => void>()}
    />
  );
}

function onFirstShot(): AnnotateEdit {
  const state = annotated();
  return { ...state, selection: { game: 0, rally: 0, entry: 0 } as Selection };
}

/** Clicks like a browser: mousedown moves focus (unless prevented), then click. */
function clickLikeBrowser(element: HTMLElement) {
  if (fireEvent.mouseDown(element)) element.focus();
  fireEvent.click(element, { detail: 1 });
}

/** Two Rallies: the first at `previous` (Observed, or Unknown when null), the second selected. */
function afterScore(previous: { serving: number; receiving: number; server_number: 1 | 2 } | null) {
  const state = annotated();
  const games = structuredClone(state.games);
  const [first, second] = games[0]!.rallies;
  first!.score = previous === null ? UNKNOWN : observed(previous);
  // As side-out pre-fill would after a Point by the Serving Team.
  second!.score =
    previous === null ? UNKNOWN : inferred({ ...previous, serving: previous.serving + 1 });
  return { ...state, games, selection: { game: 0, rally: 1, entry: null } } as AnnotateEdit;
}

/** Opens the Score picker from its row label and returns queries scoped to it. */
function openScorePicker(trigger: HTMLElement) {
  fireEvent.click(trigger);
  return within(screen.getByRole("group", { name: "Score called" }));
}

/** Presses each key on whatever has focus, as typing does. */
function typeKeys(keys: readonly string[]) {
  for (const key of keys) fireEvent.keyDown(document.activeElement!, { key });
}

describe("InspectorPanel", () => {
  it("shows the Shot's facts by certainty, positions and a Derived preview", () => {
    render(<InspectorHarness initial={onFirstShot()} />);
    expect(screen.getByText("Shot 1")).toBeTruthy();
    // The playhead (150) is off the contact (120).
    expect(screen.getByText("+30 f")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Move contact here" })).toBeTruthy();
    const hitters = within(screen.getByRole("radiogroup", { name: "Hitter" }));
    expect(hitters.getAllByRole("radio")).toHaveLength(4);
    const bright = hitters.getByRole("radio", { name: "Bright", checked: true });
    expect(bright.classList.contains("cert-inferred")).toBe(true);
    expect(bright.querySelector(".swatch.team-a")).toBeTruthy();
    // The cursor row (index 1: Shot Class) is highlighted.
    expect(
      screen.getByRole("button", { name: "Shot Class" }).closest(".insp-row")!.className,
    ).toContain("cursor");
    expect(screen.getByRole("button", { name: "Shot Class help" })).toBeTruthy();
    expect(screen.getAllByText("Moving")).toHaveLength(4);
    expect(screen.getByText("Computed, never stored")).toBeTruthy();
    expect(screen.getAllByText("Serve").length).toBeGreaterThan(0);
  });

  it("opens and closes the Shot Class Soft/Hard help popover", () => {
    render(<InspectorHarness initial={onFirstShot()} />);
    const helpButton = screen.getByRole("button", { name: "Shot Class help" });
    expect(helpButton.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(helpButton);
    expect(helpButton.getAttribute("aria-expanded")).toBe("true");
    const popover = screen.getByRole("dialog", { name: "Soft or Hard?" });
    expect(popover.textContent).toContain(
      "Soft: descending as it crosses the net and landing (or, for a Volley, would land) in the opponent's Frontcourt.",
    );
    expect(popover.textContent).toContain("Hard: anything else that isn't a Lob or Overhead.");

    fireEvent.keyDown(popover, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(helpButton.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(helpButton);
  });

  it.each([
    ["Hitter", "hitter_id", "Kim", "b2"],
    ["Shot Class", "shot_class", "Hard H", "hard"],
    ["Contact Kind", "contact_kind", "Volley V", "volley"],
    ["Contact Zone", "contact_zone", "Midcourt", "midcourt"],
    ["Erne", "erne", "Erne E", true],
    ["ATP", "atp", "ATP T", true],
  ] as const)("sets and clears %s with one edit per click", (label, field, option, value) => {
    const edits: AnnotateEdit[] = [];
    render(<InspectorHarness initial={onFirstShot()} onEditSpy={(e) => edits.push(e)} />);
    const trigger = screen.getByRole("button", { name: label });
    const group = within(screen.getByRole("radiogroup", { name: label }));
    const chip = group.getByRole("radio", { name: option, checked: false });

    clickLikeBrowser(trigger);
    expect(trigger.getAttribute("aria-pressed")).toBe("true");
    expect(edits).toHaveLength(0);

    clickLikeBrowser(chip);
    expect(edits).toHaveLength(1);
    expect(selectedShot(edits[0]!.games, edits[0]!.selection)?.[field]).toEqual(observed(value));
    expect(chip.getAttribute("aria-checked")).toBe("true");
    expect(chip.classList.contains("cert-observed")).toBe(true);
    expect(document.activeElement).toBe(document.body);

    clickLikeBrowser(chip);
    expect(edits).toHaveLength(2);
    expect(selectedShot(edits[1]!.games, edits[1]!.selection)?.[field]).toEqual(UNKNOWN);
    expect(group.queryByRole("radio", { checked: true })).toBeNull();
  });

  it("updates the position-derived Contact Zone when the Hitter chip changes", () => {
    render(<InspectorHarness initial={onFirstShot()} />);
    const hitters = within(screen.getByRole("radiogroup", { name: "Hitter" }));
    const zones = within(screen.getByRole("radiogroup", { name: "Contact Zone" }));
    const kim = hitters.getByRole("radio", { name: "Kim" });
    expect(zones.getByRole("radio", { name: "Backcourt", checked: true })).toBeTruthy();

    clickLikeBrowser(kim);
    expect(zones.getByRole("radio", { name: "Frontcourt", checked: true })).toBeTruthy();

    clickLikeBrowser(kim);
    expect(zones.queryByRole("radio", { checked: true })).toBeNull();
  });

  it.each([
    ["Erne", "E"],
    ["ATP", "T"],
  ])("shows Observed No and Unknown separately for %s", (label, key) => {
    render(<InspectorHarness initial={onFirstShot()} />);
    const trigger = screen.getByRole("button", { name: label });
    const row = within(trigger.closest<HTMLElement>(".insp-row")!);
    const chip = row.getByRole("radio", { name: `${label} ${key}`, checked: false });
    expect(row.getByText("No").classList.contains("cert-observed")).toBe(true);

    clickLikeBrowser(chip);
    expect(row.queryByText("No")).toBeNull();
    clickLikeBrowser(chip);
    expect(row.getByText("Unknown").classList.contains("cert-unknown")).toBe(true);
  });

  it("cycles Settled by clicking", () => {
    const edits: AnnotateEdit[] = [];
    render(<InspectorHarness initial={onFirstShot()} onEditSpy={(e) => edits.push(e)} />);
    fireEvent.click(screen.getAllByRole("button", { name: "Moving" })[0]!);
    expect(edits.at(-1)!.message).toMatch(/Settled Unknown/);
  });

  it("opens Rally 1's Score picker with the Opening chip, accepts it on Enter, and cancels with Esc", () => {
    const edits: AnnotateEdit[] = [];
    const initial = { ...annotated(), selection: { game: 0, rally: 0, entry: null } };
    render(<InspectorHarness initial={initial} tab="rally" onEditSpy={(e) => edits.push(e)} />);
    const trigger = screen.getByRole("button", { name: "Score called" });
    const picker = openScorePicker(trigger);
    const serving = picker.getByRole<HTMLInputElement>("textbox", { name: "Serving score" });
    expect(document.activeElement).toBe(serving);
    expect([serving.value, serving.placeholder]).toEqual(["", "0"]);
    const chips = picker.getAllByRole("button");
    expect(chips.map((chip) => chip.textContent)).toEqual(["0-0-2 · OpeningO"]);
    expect(chips[0]!.classList.contains("current")).toBe(true);

    fireEvent.keyDown(serving, { key: "Escape" });
    expect(edits).toHaveLength(0);
    expect(screen.queryByRole("group", { name: "Score called" })).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Enter with empty slots records the Inferred 0-0-2 as Observed, in one edit.
    expect(edits).toHaveLength(0);
    openScorePicker(trigger);
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    expect(edits).toHaveLength(1);
    expect(edits[0]!.games[0]!.rallies[0]!.score).toEqual(
      observed({ serving: 0, receiving: 0, server_number: 2 }),
    );
    expect(document.activeElement).toBe(trigger);

    // Without a previous score, a slot waits for a second digit or a separator.
    openScorePicker(trigger);
    typeKeys(["4", " ", "2", "-", "1"]);
    expect(edits).toHaveLength(2);
    expect(edits[1]!.games[0]!.rallies[0]!.score).toEqual(
      observed({ serving: 4, receiving: 2, server_number: 1 }),
    );
  });

  it.each([
    {
      previous: { serving: 4, receiving: 2, server_number: 1 } as const,
      chips: ["5-2-1 · PointP", "4-2-2 · Second serverS"],
      key: "s",
      picked: { serving: 4, receiving: 2, server_number: 2 },
    },
    {
      previous: { serving: 4, receiving: 2, server_number: 2 } as const,
      chips: ["5-2-2 · PointP", "2-4-1 · Side outX"],
      key: "X",
      picked: { serving: 2, receiving: 4, server_number: 1 },
    },
  ])(
    "offers $chips after $previous and picks one by its key",
    ({ previous, chips, key, picked }) => {
      const edits: AnnotateEdit[] = [];
      render(
        <InspectorHarness
          initial={afterScore(previous)}
          tab="rally"
          onEditSpy={(e) => edits.push(e)}
        />,
      );
      const picker = openScorePicker(screen.getByRole("button", { name: "Score called" }));
      expect(picker.getAllByRole("button").map((chip) => chip.textContent)).toEqual(chips);
      expect(picker.getAllByRole("button")[0]!.classList.contains("current")).toBe(true);
      fireEvent.keyDown(document.activeElement!, { key });
      expect(edits).toHaveLength(1);
      expect(edits[0]!.games[0]!.rallies[1]!.score).toEqual(observed(picked));
    },
  );

  it("picks a Score called chip with the mouse without saving the slots first", () => {
    const edits: AnnotateEdit[] = [];
    const initial = afterScore({ serving: 4, receiving: 2, server_number: 1 });
    render(<InspectorHarness initial={initial} tab="rally" onEditSpy={(e) => edits.push(e)} />);
    const picker = openScorePicker(screen.getByRole("button", { name: "Score called" }));
    typeKeys(["7"]);
    clickLikeBrowser(picker.getByRole("button", { name: /Second server/ }));
    expect(edits).toHaveLength(1);
    expect(edits[0]!.games[0]!.rallies[1]!.score).toEqual(
      observed({ serving: 4, receiving: 2, server_number: 2 }),
    );
  });

  it("types a score into the slots, moving on once no two-digit score is reachable", () => {
    const edits: AnnotateEdit[] = [];
    const initial = afterScore({ serving: 4, receiving: 2, server_number: 1 });
    render(<InspectorHarness initial={initial} tab="rally" onEditSpy={(e) => edits.push(e)} />);
    const trigger = screen.getByRole("button", { name: "Score called" });
    const picker = openScorePicker(trigger);
    const slot = (name: string) => picker.getByRole<HTMLInputElement>("textbox", { name });

    // The server number accepts only 1 or 2, and filling it saves.
    typeKeys(["5", "2", "3"]);
    expect(edits).toHaveLength(0);
    expect(slot("Server number").value).toBe("");
    expect(document.activeElement).toBe(slot("Server number"));

    // Backspace in an empty slot and ← go back a slot.
    fireEvent.keyDown(document.activeElement!, { key: "Backspace" });
    expect(document.activeElement).toBe(slot("Receiving score"));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(slot("Serving score"));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    typeKeys(["1"]);
    expect(edits).toHaveLength(1);
    expect(edits[0]!.games[0]!.rallies[1]!.score).toEqual(
      observed({ serving: 5, receiving: 2, server_number: 1 }),
    );
    expect(document.activeElement).toBe(trigger);
  });

  it("moves on and saves for digits inserted without a keydown, as from an IME", () => {
    const edits: AnnotateEdit[] = [];
    const initial = afterScore({ serving: 4, receiving: 2, server_number: 1 });
    render(<InspectorHarness initial={initial} tab="rally" onEditSpy={(e) => edits.push(e)} />);
    const picker = openScorePicker(screen.getByRole("button", { name: "Score called" }));
    for (const digit of ["4", "2"]) {
      fireEvent.change(document.activeElement!, { target: { value: digit } });
    }
    expect(document.activeElement).toBe(picker.getByRole("textbox", { name: "Server number" }));
    fireEvent.change(document.activeElement!, { target: { value: "2" } });
    expect(edits).toHaveLength(1);
    expect(edits[0]!.games[0]!.rallies[1]!.score).toEqual(
      observed({ serving: 4, receiving: 2, server_number: 2 }),
    );
  });

  it("picks the Opening chip with O over a miscalled Observed score on Rally 1", () => {
    const edits: AnnotateEdit[] = [];
    const initial = { ...annotated(), selection: { game: 0, rally: 0, entry: null } };
    initial.games[0]!.rallies[0]!.score = observed({ serving: 1, receiving: 0, server_number: 2 });
    render(<InspectorHarness initial={initial} tab="rally" onEditSpy={(e) => edits.push(e)} />);
    openScorePicker(screen.getByRole("button", { name: "Score called" }));
    fireEvent.keyDown(document.activeElement!, { key: "o" });
    expect(edits).toHaveLength(1);
    expect(edits[0]!.games[0]!.rallies[0]!.score).toEqual(
      observed({ serving: 0, receiving: 0, server_number: 2 }),
    );
  });

  it("ignores a separator typed right after a slot moved on by itself", () => {
    const edits: AnnotateEdit[] = [];
    const initial = afterScore({ serving: 4, receiving: 2, server_number: 1 });
    render(<InspectorHarness initial={initial} tab="rally" onEditSpy={(e) => edits.push(e)} />);
    openScorePicker(screen.getByRole("button", { name: "Score called" }));
    typeKeys(["4", "-", "2", "-", "2"]);
    expect(edits).toHaveLength(1);
    expect(edits[0]!.games[0]!.rallies[1]!.score).toEqual(
      observed({ serving: 4, receiving: 2, server_number: 2 }),
    );
  });

  it("waits for a second digit, even after 0, when the previous score is Unknown", () => {
    const edits: AnnotateEdit[] = [];
    render(
      <InspectorHarness initial={afterScore(null)} tab="rally" onEditSpy={(e) => edits.push(e)} />,
    );
    const picker = openScorePicker(screen.getByRole("button", { name: "Score called" }));
    typeKeys(["0"]);
    expect(document.activeElement).toBe(picker.getByRole("textbox", { name: "Serving score" }));
    typeKeys(["-", "4", "-", "2"]);
    expect(edits).toHaveLength(1);
    expect(edits[0]!.games[0]!.rallies[1]!.score).toEqual(
      observed({ serving: 0, receiving: 4, server_number: 2 }),
    );
  });

  it("accepts only an exact 1 or 2 pasted into the server number", () => {
    const edits: AnnotateEdit[] = [];
    const initial = afterScore({ serving: 4, receiving: 2, server_number: 1 });
    render(<InspectorHarness initial={initial} tab="rally" onEditSpy={(e) => edits.push(e)} />);
    const picker = openScorePicker(screen.getByRole("button", { name: "Score called" }));
    typeKeys(["4", "2"]);
    const server = picker.getByRole<HTMLInputElement>("textbox", { name: "Server number" });
    fireEvent.change(server, { target: { value: "12" } });
    expect(edits).toHaveLength(0);
    expect(server.value).toBe("");
    fireEvent.change(server, { target: { value: "2" } });
    expect(edits).toHaveLength(1);
  });

  it("drops an invalid draft once its digits are erased, keeping the saved score", () => {
    const edits: AnnotateEdit[] = [];
    const initial = afterScore({ serving: 4, receiving: 2, server_number: 1 });
    render(<InspectorHarness initial={initial} tab="rally" onEditSpy={(e) => edits.push(e)} />);
    const trigger = screen.getByRole("button", { name: "Score called" });
    let picker = openScorePicker(trigger);
    fireEvent.change(document.activeElement!, { target: { value: "7" } });
    fireEvent.blur(document.activeElement!);
    expect(screen.getByTitle("Invalid score").textContent).toBe("7-?-?");

    picker = openScorePicker(trigger);
    const serving = picker.getByRole<HTMLInputElement>("textbox", { name: "Serving score" });
    fireEvent.change(serving, { target: { value: "" } });
    fireEvent.blur(document.activeElement!);
    expect(edits).toHaveLength(0);
    expect(screen.queryByTitle("Invalid score")).toBeNull();
    const row = trigger.closest<HTMLElement>(".insp-row")!;
    expect(row.querySelector(".val")?.textContent).toBe("5-2-1");
  });

  it("waits for a second digit only when a two-digit score is reachable", () => {
    const edits: AnnotateEdit[] = [];
    const initial = afterScore({ serving: 9, receiving: 3, server_number: 1 });
    render(<InspectorHarness initial={initial} tab="rally" onEditSpy={(e) => edits.push(e)} />);
    const picker = openScorePicker(screen.getByRole("button", { name: "Score called" }));
    typeKeys(["1"]);
    expect(document.activeElement).toBe(picker.getByRole("textbox", { name: "Serving score" }));
    typeKeys(["0", "3", "1"]);
    expect(edits).toHaveLength(1);
    expect(edits[0]!.games[0]!.rallies[1]!.score).toEqual(
      observed({ serving: 10, receiving: 3, server_number: 1 }),
    );
  });

  it("notes an illegal score beside the saved value when the server number made it illegal", () => {
    const edits: AnnotateEdit[] = [];
    const initial = afterScore({ serving: 4, receiving: 2, server_number: 1 });
    render(<InspectorHarness initial={initial} tab="rally" onEditSpy={(e) => edits.push(e)} />);
    const trigger = screen.getByRole("button", { name: "Score called" });
    const row = trigger.closest<HTMLElement>(".insp-row")!;
    expect(within(row).queryByText(/Not a legal next score/)).toBeNull();
    openScorePicker(trigger);
    typeKeys(["5", "2", "2"]);
    expect(edits).toHaveLength(1);
    expect(screen.queryByRole("group", { name: "Score called" })).toBeNull();
    expect(within(row).getByText("Not a legal next score after 4-2-1")).toBeTruthy();
  });

  it("notes a score that isn't a legal next score but still saves it", () => {
    const edits: AnnotateEdit[] = [];
    const initial = afterScore({ serving: 4, receiving: 2, server_number: 1 });
    render(<InspectorHarness initial={initial} tab="rally" onEditSpy={(e) => edits.push(e)} />);
    const picker = openScorePicker(screen.getByRole("button", { name: "Score called" }));
    typeKeys(["5"]);
    expect(picker.queryByText(/Not a legal next score/)).toBeNull();
    typeKeys(["3"]);
    expect(picker.getByText("Not a legal next score after 4-2-1")).toBeTruthy();
    typeKeys(["1"]);
    expect(edits).toHaveLength(1);
    expect(edits[0]!.games[0]!.rallies[1]!.score).toEqual(
      observed({ serving: 5, receiving: 3, server_number: 1 }),
    );
  });

  it("offers no chips after an Unknown score, keeps a partial score as an invalid draft, and saves a pasted one on blur", () => {
    const edits: AnnotateEdit[] = [];
    const initial = afterScore(null);
    render(<InspectorHarness initial={initial} tab="rally" onEditSpy={(e) => edits.push(e)} />);
    const trigger = screen.getByRole("button", { name: "Score called" });
    let picker = openScorePicker(trigger);
    expect(picker.queryAllByRole("button")).toHaveLength(0);
    let serving = picker.getByRole<HTMLInputElement>("textbox", { name: "Serving score" });
    expect(document.activeElement).toBe(serving);

    // Enter with nothing typed and nothing to accept just closes.
    fireEvent.keyDown(serving, { key: "Enter" });
    expect(screen.queryByRole("group", { name: "Score called" })).toBeNull();
    expect(edits).toHaveLength(0);

    picker = openScorePicker(trigger);
    typeKeys(["4", " "]);
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    expect(edits).toHaveLength(0);
    const receiving = picker.getByRole("textbox", { name: "Receiving score" });
    expect(receiving.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(receiving);
    fireEvent.blur(receiving);
    expect(screen.queryByRole("group", { name: "Score called" })).toBeNull();
    expect(screen.getByTitle("Invalid score").textContent).toBe("4-?-?");

    picker = openScorePicker(trigger);
    serving = picker.getByRole<HTMLInputElement>("textbox", { name: "Serving score" });
    expect(serving.value).toBe("4");
    fireEvent.change(serving, { target: { value: "6-2-1" } });
    fireEvent.blur(document.activeElement!);
    expect(edits).toHaveLength(1);
    expect(edits[0]!.games[0]!.rallies[1]!.score).toEqual(
      observed({ serving: 6, receiving: 2, server_number: 1 }),
    );
    expect(screen.queryByTitle("Invalid score")).toBeNull();
  });

  it.each([
    { label: "Serving Team", field: "serving_team_id", option: "Lee / Kim", id: "B" },
    { label: "Server", field: "server_id", option: "Johns", id: "a2" },
    { label: "Returner", field: "returner_id", option: "Kim", id: "b2" },
    { label: "Winner", field: "winner_id", option: "Bright / Johns", id: "A" },
    { label: "Scoreboard", field: "scoreboard_winner_id", option: "Lee / Kim", id: "B" },
    { label: "Referee Call", field: "referee_call", option: "Point ⇧P", id: "point" },
  ] as const)(
    "$label edits and clears on one click, while its label only moves the cursor",
    ({ label, field, option, id }) => {
      const edits: AnnotateEdit[] = [];
      const initial = { ...annotated(), selection: { game: 0, rally: 0, entry: null } };
      render(<InspectorHarness initial={initial} tab="rally" onEditSpy={(e) => edits.push(e)} />);
      const trigger = screen.getByRole("button", { name: label });
      const group = screen.getByRole("radiogroup", {
        name: label === "Winner" ? "Winner in play" : label,
      });
      expect(within(group).queryByRole("radio", { name: "Unknown" })).toBeNull();
      const chip = within(group).getByRole("radio", { name: option, checked: false });

      clickLikeBrowser(trigger);
      expect(trigger.getAttribute("aria-pressed")).toBe("true");
      expect(edits).toHaveLength(0);

      clickLikeBrowser(chip);
      expect(edits).toHaveLength(1);
      const rally = edits[0]!.games[0]!.rallies[0]!;
      expect(rally[field]).toEqual(observed(id));
      expect(rally.score).toEqual(inferred({ serving: 0, receiving: 0, server_number: 2 }));
      expect(chip.getAttribute("aria-checked")).toBe("true");
      expect(chip.classList.contains("cert-observed")).toBe(true);
      expect(document.activeElement).toBe(document.body);

      clickLikeBrowser(chip);
      expect(edits).toHaveLength(2);
      expect(edits[1]!.games[0]!.rallies[0]![field]).toEqual(UNKNOWN);
      expect(within(group).queryByRole("radio", { checked: true })).toBeNull();
    },
  );

  it.each([
    {
      score: observed({ serving: 4, receiving: 2, server_number: 1 } as const),
      dimmed: "Side out ⇧X",
    },
    {
      score: inferred({ serving: 0, receiving: 0, server_number: 2 } as const),
      dimmed: "Second server ⇧2",
    },
    { score: UNKNOWN, dimmed: null },
  ])("dims only the Referee Call ruled out by the score ($dimmed)", ({ score, dimmed }) => {
    const initial = { ...annotated(), selection: { game: 0, rally: 0, entry: null } };
    initial.games[0]!.rallies[0]!.score = score;
    initial.games[0]!.rallies[0]!.referee_call = inferred("point");
    render(<InspectorHarness initial={initial} tab="rally" />);
    const group = screen.getByRole("radiogroup", { name: "Referee Call" });
    const point = within(group).getByRole("radio", { name: "Point ⇧P", checked: true });
    expect(point.classList.contains("cert-inferred")).toBe(true);
    const dimmedChips = within(group)
      .getAllByRole("radio")
      .filter((chip) => chip.classList.contains("dimmed"));
    expect(dimmedChips).toEqual(
      dimmed === null ? [] : [within(group).getByRole("radio", { name: dimmed })],
    );
    const choice = dimmedChips[0] ?? within(group).getByRole("radio", { name: "Side out ⇧X" });
    clickLikeBrowser(choice);
    expect(choice.getAttribute("aria-checked")).toBe("true");
  });

  it("clears a lit Server even when the observed Serve would infer the same Player", () => {
    const initial = { ...annotated(), selection: { game: 0, rally: 0, entry: null } };
    const rally = initial.games[0]!.rallies[0]!;
    rally.entries[0] = { ...newShot(120), hitter_id: observed("a2") };
    rally.server_id = inferred("a2");
    render(<InspectorHarness initial={initial} tab="rally" />);
    const group = screen.getByRole("radiogroup", { name: "Server" });
    clickLikeBrowser(within(group).getByRole("radio", { name: "Johns", checked: true }));
    expect(within(group).queryByRole("radio", { checked: true })).toBeNull();
  });

  it("saves Score called on blur when its row is clicked again, then reopens it", () => {
    const edits: AnnotateEdit[] = [];
    const initial = { ...annotated(), selection: { game: 0, rally: 0, entry: null } };
    render(<InspectorHarness initial={initial} tab="rally" onEditSpy={(e) => edits.push(e)} />);
    const trigger = screen.getByRole("button", { name: "Score called" });
    clickLikeBrowser(trigger);
    // A pasted score fills every slot without saving yet.
    fireEvent.change(document.activeElement!, { target: { value: "3-1-2" } });
    expect(edits).toHaveLength(0);

    clickLikeBrowser(trigger);
    expect(edits).toHaveLength(1);
    expect(edits[0]!.games[0]!.rallies[0]!.score).toEqual(
      observed({ serving: 3, receiving: 1, server_number: 2 }),
    );
    const serving = screen.getByRole<HTMLInputElement>("textbox", { name: "Serving score" });
    expect(serving.placeholder).toBe("3");
  });

  it("creates, edits, collapses and clears a Challenge with one edit per change", () => {
    const edits: AnnotateEdit[] = [];
    const initial = { ...annotated(), selection: { game: 0, rally: 0, entry: null } };
    initial.games[0]!.rallies[0]!.manual_winner_id = "A";
    render(<InspectorHarness initial={initial} tab="rally" onEditSpy={(e) => edits.push(e)} />);
    const latest = () => edits.at(-1)!.games[0]!.rallies[0]!;
    const panel = within(screen.getByRole("tabpanel"));
    const chip = (group: string, name: string) =>
      within(panel.getByRole("radiogroup", { name: group })).getByRole("radio", { name });
    const trigger = screen.getByRole("button", { name: "Challenge", expanded: false });
    const row = within(trigger.closest<HTMLElement>(".insp-row")!);
    expect(row.getByText("None")).toBeTruthy();
    clickLikeBrowser(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(edits).toHaveLength(1);
    expect(latest().challenge).toEqual(EMPTY_CHALLENGE);
    expect(
      within(screen.getByRole("radiogroup", { name: "Challenger" })).getAllByRole("radio"),
    ).toHaveLength(4);

    clickLikeBrowser(chip("Challenger", "Lee"));
    expect(edits).toHaveLength(2);
    expect(latest().challenge?.challenger_id).toEqual(observed("b1"));
    clickLikeBrowser(chip("Original call", "Out"));
    expect(edits).toHaveLength(3);
    expect(latest().challenge?.original_call).toEqual(observed("Out"));
    clickLikeBrowser(chip("Ruling", "Overturned"));
    expect(edits).toHaveLength(4);
    expect(latest()).toMatchObject({
      challenge: {
        ...EMPTY_CHALLENGE,
        challenger_id: observed("b1"),
        original_call: observed("Out"),
        ruling: observed("overturned"),
      },
      winner_id: observed("B"),
      winner_source: "challenge",
    });

    clickLikeBrowser(chip("Original call", "Other…"));
    const custom = screen.getByRole<HTMLInputElement>("textbox", { name: "Other original call" });
    expect(document.activeElement).toBe(custom);
    expect(edits).toHaveLength(4);
    fireEvent.input(custom, { target: { value: "  Double bounce  " } });
    fireEvent.keyDown(custom, { key: "Enter" });
    expect(edits).toHaveLength(5);
    expect(latest().challenge?.original_call).toEqual(observed("Double bounce"));

    const committedInput = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Other original call",
    });
    committedInput.focus();
    fireEvent.input(committedInput, { target: { value: "Foot fault" } });
    clickLikeBrowser(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("radiogroup", { name: "Challenger" })).toBeNull();
    expect(row.getByText("Cara Lee · Foot fault · overturned")).toBeTruthy();
    expect(edits).toHaveLength(6);
    clickLikeBrowser(trigger);
    expect(chip("Original call", "Other…").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("textbox", { name: "Other original call" })).toHaveProperty(
      "value",
      "Foot fault",
    );
    expect(edits).toHaveLength(6);

    clickLikeBrowser(screen.getByRole("button", { name: "Clear Challenge" }));
    expect(edits).toHaveLength(7);
    expect(latest()).toMatchObject({
      challenge: null,
      winner_id: observed("A"),
      winner_source: "play",
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(row.getByText("None")).toBeTruthy();
  });

  it("sets and clears an Error and its Player with chips", () => {
    const edits: AnnotateEdit[] = [];
    render(<InspectorHarness initial={onFirstShot()} onEditSpy={(e) => edits.push(e)} />);
    const shot = () => edits.at(-1)!.games[0]!.rallies[0]!.entries[0]!;
    const error = screen.getByRole("radiogroup", { name: "Error" });
    expect(
      within(error)
        .getAllByRole("radio")
        .map((radio) => radio.textContent),
    ).toEqual([
      "Net1",
      "Out2",
      "Kitchen3",
      "Double4",
      "Body5",
      "Touch6",
      "Plane7",
      "Serve8",
      "Two-bounce9",
    ]);
    const playerGroup = "Error's Player";
    expect(screen.queryByRole("radiogroup", { name: playerGroup })).toBeNull();
    const net = within(error).getByRole("radio", { name: "Net 1" });
    clickLikeBrowser(net);
    expect(edits).toHaveLength(1);
    expect(shot()).toMatchObject({ error: { kind: observed("net"), player_id: inferred("a1") } });
    const players = within(screen.getByRole("radiogroup", { name: playerGroup }));
    expect(players.getAllByRole("radio")).toHaveLength(4);
    expect(
      players
        .getByRole("radio", { name: "Bright", checked: true })
        .classList.contains("cert-inferred"),
    ).toBe(true);

    const johns = players.getByRole("radio", { name: "Johns" });
    clickLikeBrowser(johns);
    expect(edits).toHaveLength(2);
    expect(shot()).toMatchObject({ error: { kind: observed("net"), player_id: observed("a2") } });
    clickLikeBrowser(johns);
    expect(edits).toHaveLength(3);
    expect(shot()).toMatchObject({ error: { kind: observed("net"), player_id: UNKNOWN } });
    clickLikeBrowser(net);
    expect(edits).toHaveLength(4);
    expect(shot()).toMatchObject({ error: null });
    expect(screen.queryByRole("radiogroup", { name: playerGroup })).toBeNull();
    expect(within(error).queryByRole("radio", { checked: true })).toBeNull();
  });

  it("keeps a saved preset when Other is left blank, clicked again, or escaped", () => {
    const onEdit = vi.fn<(edit: AnnotateEdit) => void>();
    const initial = { ...annotated(), selection: { game: 0, rally: 0, entry: null } };
    initial.games[0]!.rallies[0]!.challenge = {
      ...EMPTY_CHALLENGE,
      original_call: observed("Out"),
    };
    render(<InspectorHarness initial={initial} tab="rally" onEditSpy={onEdit} />);
    clickLikeBrowser(screen.getByRole("button", { name: "Challenge" }));
    const group = within(screen.getByRole("radiogroup", { name: "Original call" }));
    const other = group.getByRole("radio", { name: "Other…" });
    const challenger = within(screen.getByRole("radiogroup", { name: "Challenger" })).getByRole(
      "radio",
      { name: "Bright" },
    );
    const inputName = { name: "Other original call" };

    clickLikeBrowser(other);
    act(() => challenger.focus());
    expect(group.getByRole("radio", { name: "Out", checked: true })).toBeTruthy();
    expect(screen.queryByRole("textbox", inputName)).toBeNull();

    clickLikeBrowser(other);
    clickLikeBrowser(other);
    expect(group.getByRole("radio", { name: "Out", checked: true })).toBeTruthy();
    expect(screen.queryByRole("textbox", inputName)).toBeNull();

    clickLikeBrowser(other);
    const input = screen.getByRole("textbox", inputName);
    fireEvent.input(input, { target: { value: "Double bounce" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(group.getByRole("radio", { name: "Out", checked: true })).toBeTruthy();
    expect(screen.queryByRole("textbox", inputName)).toBeNull();
    expect(onEdit).not.toHaveBeenCalled();
  });

  it.each(["clear", "replace"] as const)("can %s a saved custom call", (action) => {
    const edits: AnnotateEdit[] = [];
    const initial = { ...annotated(), selection: { game: 0, rally: 0, entry: null } };
    initial.games[0]!.rallies[0]!.challenge = {
      ...EMPTY_CHALLENGE,
      original_call: observed("Double bounce"),
    };
    render(<InspectorHarness initial={initial} tab="rally" onEditSpy={(e) => edits.push(e)} />);
    clickLikeBrowser(screen.getByRole("button", { name: "Challenge" }));
    const inputName = { name: "Other original call" };
    const input = screen.getByRole("textbox", inputName);
    const call = within(screen.getByRole("radiogroup", { name: "Original call" }));
    expect(call.getByRole("radio", { name: "Other…", checked: true })).toBeTruthy();
    if (action === "clear") {
      input.focus();
      fireEvent.input(input, { target: { value: "  " } });
      fireEvent.keyDown(input, { key: "Enter" });
    } else {
      clickLikeBrowser(call.getByRole("radio", { name: "Out" }));
    }
    expect(screen.queryByRole("textbox", inputName)).toBeNull();
    expect(edits).toHaveLength(1);
    expect(edits[0]!.games[0]!.rallies[0]!.challenge?.original_call).toEqual(
      action === "clear" ? UNKNOWN : observed("Out"),
    );
  });

  it("keeps the Winner in play visible when the Referee Call takes precedence", () => {
    const state = annotated();
    const selection = { game: 0, rally: 0, entry: null };
    state.games[0]!.rallies[0]!.serving_team_id = observed("A");
    state.games[0]!.rallies[0]!.referee_call = observed("side_out");
    const withWinner = setRallyField(
      { ...state, selection, roster: ROSTER, frame: 0 },
      { field: "scoreboard_winner_id", value: "B" },
    );
    render(<InspectorHarness initial={withWinner} tab="rally" />);
    const group = screen.getByRole("radiogroup", { name: "Winner in play" });
    const manual = within(group).getByRole("radio", { name: "Bright / Johns" });
    const caption = screen.getByText(/→ Lee \/ Kim/);
    expect(caption.textContent).toContain("Referee Call");
    expect(within(group).queryByRole("radio", { checked: true })).toBeNull();
    clickLikeBrowser(manual);
    expect(manual.getAttribute("aria-checked")).toBe("true");
    expect(caption.textContent).toContain("Referee Call");
    clickLikeBrowser(manual);
    expect(within(group).queryByRole("radio", { checked: true })).toBeNull();
    expect(caption.textContent).toContain("Referee Call");
  });
});

function renderTracks() {
  const { games } = annotated();
  const rallyLog = {
    games,
    selection: { game: 0, rally: 0, entry: 0 },
    roster: ROSTER,
    onSelectRally: vi.fn<(game: number, rally: number) => void>(),
    onMoveRallyEdge: vi.fn<() => void>(),
    onSelectEntry: vi.fn<(game: number, rally: number, entry: number) => void>(),
    onMoveContact: vi.fn<(game: number, rally: number, entry: number, frame: number) => void>(),
    onFitRally: vi.fn<() => void>(),
  };
  const result = render(
    <Timeline
      view={{ start: 0, end: 1000 }}
      onViewChange={vi.fn<() => void>()}
      frame={0}
      totalFrames={3000}
      playing={false}
      onSeek={vi.fn<() => void>()}
      onZoom={vi.fn<() => void>()}
      focused={false}
      segments={[]}
      pending={null}
      onMoveEdge={vi.fn<() => void>()}
      onPreviewEdge={vi.fn<() => void>()}
      rallyLog={rallyLog}
    />,
  );
  const ruler = result.container.querySelector<HTMLElement>(".ruler")!;
  vi.spyOn(ruler, "getBoundingClientRect").mockReturnValue(
    DOMRect.fromRect({ x: 0, width: 1000, height: 22 }),
  );
  return { ...result, rallyLog };
}

describe("Timeline Rallies and Shots tracks", () => {
  it("draws Rally clips and Shot pins, and selects them on click", () => {
    const { container, rallyLog } = renderTracks();
    const clips = container.querySelectorAll<HTMLElement>(".clip");
    expect(clips).toHaveLength(2);
    expect(clips[0]!.className).toContain("on");
    fireEvent.click(clips[1]!);
    expect(rallyLog.onSelectRally).toHaveBeenCalledWith(0, 1);

    const pins = screen.getAllByRole("button", { name: /^Shot \d at frame/ });
    expect(pins.map((p) => p.textContent)).toEqual(["1", "2"]);
    fireEvent.pointerDown(pins[1]!, { pointerId: 1, clientX: 170 });
    fireEvent.pointerUp(pins[1]!, { pointerId: 1, clientX: 170 });
    expect(rallyLog.onSelectEntry).toHaveBeenCalledWith(0, 0, 1);
    expect(container.querySelectorAll(".ov-block")).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "Fit Rally" }));
    expect(rallyLog.onFitRally).toHaveBeenCalled();
  });

  it("drags a Shot pin to move its contact", () => {
    const { rallyLog } = renderTracks();
    const pin = screen.getByRole("button", { name: "Shot 2 at frame 170" });
    fireEvent.pointerDown(pin, { pointerId: 1, clientX: 170 });
    fireEvent.pointerMove(pin, { pointerId: 1, clientX: 210 });
    fireEvent.pointerUp(pin, { pointerId: 1, clientX: 210 });
    expect(rallyLog.onMoveContact).toHaveBeenCalledWith(0, 0, 1, 210);
  });
});

describe("CourtPanel with a Shot selected", () => {
  it("shows the Shot's positions with the hitter ringed, ghosts and the landing", () => {
    const { games } = annotated();
    const rally = games[0]!.rallies[0]!;
    const [serve, ret] = rally.entries;
    if (serve?.type !== "shot" || ret?.type !== "shot") throw new Error("expected Shots");
    const shot = { ...ret, landing: observed({ x: 2, y: -12 }) };
    const onSetLanding = vi.fn<(point: { x: number; y: number }) => void>();
    const { container } = render(
      <CourtPanel
        match={MATCH}
        focused={false}
        roster={ROSTER}
        shot={shot}
        previousShot={serve}
        onSetLanding={onSetLanding}
        onMoveShotPlayer={vi.fn<() => void>()}
      />,
    );
    expect(container.querySelector(".court-player.hitter")?.getAttribute("data-player-id")).toBe(
      "b1",
    );
    expect(container.querySelectorAll(".ghost")).toHaveLength(4);
    expect(container.querySelector(".landing.team-b")).toBeTruthy();
    expect(container.querySelector(".traj")).toBeTruthy();

    const svg = container.querySelector<SVGSVGElement>("svg.court")!;
    vi.spyOn(svg, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 0, y: 0, width: 280, height: 500 }),
    );
    // The centre of the SVG is the centre of the net.
    fireEvent.pointerDown(svg, { pointerId: 1, clientX: 140, clientY: 250 });
    expect(onSetLanding).toHaveBeenCalledWith({ x: 0, y: -0 });
  });

  it("maps a click on the diagram to court feet, clamped to the playing area", () => {
    const { games } = annotated();
    const ret = games[0]!.rallies[0]!.entries[1];
    if (ret?.type !== "shot") throw new Error("expected a Shot");
    const onSetLanding = vi.fn<(point: { x: number; y: number }) => void>();
    const { container } = render(
      <CourtPanel
        match={MATCH}
        focused={false}
        roster={ROSTER}
        shot={ret}
        onSetLanding={onSetLanding}
      />,
    );
    const svg = container.querySelector<SVGSVGElement>("svg.court")!;
    // Twice as wide as the 320 × 672 diagram at 1 px per unit, so it is letterboxed 160 px in.
    vi.spyOn(svg, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 0, y: 0, width: 640, height: 672 }),
    );
    fireEvent.pointerDown(svg, { pointerId: 1, clientX: 400, clientY: 456 });
    expect(onSetLanding).toHaveBeenLastCalledWith({ x: 8, y: -12 });
    // Inside the far Team name's strip, beyond the playing area: clamped to its edge.
    fireEvent.pointerDown(svg, { pointerId: 2, clientX: 320, clientY: 5 });
    expect(onSetLanding).toHaveBeenLastCalledWith({ x: 0, y: 32 });
  });

  it("places a landing in court feet in the horizontal diagram", () => {
    const { games } = annotated();
    const shot = games[0]!.rallies[0]!.entries[1];
    if (shot?.type !== "shot") throw new Error("expected a Shot");
    const onSetLanding = vi.fn<(point: { x: number; y: number }) => void>();
    const { container } = render(
      <CourtPanel
        match={MATCH}
        focused={false}
        shot={shot}
        onSetLanding={onSetLanding}
        navigation={{
          orientation: "horizontal",
          view: FIT_COURT,
          setView: () => {},
          consumeSpaceForPan: () => false,
          toggleOrientation: () => {},
        }}
      />,
    );
    const svg = container.querySelector<SVGSVGElement>("svg.court")!;
    // At 1 px per SVG unit, the letterboxed diagram is centered at (448, 330).
    vi.spyOn(svg, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 20, y: 10, width: 856, height: 640 }),
    );
    fireEvent.pointerDown(svg.querySelector(".zone-mc")!, {
      pointerId: 1,
      clientX: 568,
      clientY: 250,
    });
    expect(onSetLanding).toHaveBeenCalledExactlyOnceWith({ x: 8, y: -12 });
  });

  it("pans over an Unknown dot, then lets a plain drag place that dot in the zoomed view", () => {
    const onSetLanding = vi.fn<(point: { x: number; y: number }) => void>();
    const onMoveShotPlayer = vi.fn<(id: string, point: { x: number; y: number }) => void>();
    const onSelectPlayer = vi.fn<(id: string) => void>();
    function ZoomableCourt() {
      const [view, setView] = useState(FIT_COURT);
      return (
        <CourtPanel
          match={MATCH}
          focused={false}
          shot={newShot(100)}
          onSetLanding={onSetLanding}
          onMoveShotPlayer={onMoveShotPlayer}
          onSelectPlayer={onSelectPlayer}
          navigation={{
            orientation: "horizontal",
            view,
            setView,
            consumeSpaceForPan: () => false,
            toggleOrientation: () => {},
          }}
        />
      );
    }
    const { container } = render(<ZoomableCourt />);
    const svg = container.querySelector<SVGSVGElement>("svg.court")!;
    vi.spyOn(svg, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ width: 856, height: 640 }),
    );
    svg.setPointerCapture = vi.fn<(pointerId: number) => void>();
    // A large trackpad pinch is still capped at one zoom step.
    const pinch = wheelEvent({ clientX: 428, clientY: 320, ctrlKey: true, deltaY: -10_000 });
    fireEvent(svg, pinch);
    expect(pinch.defaultPrevented).toBe(true);
    const unknown = svg.querySelector('[data-player-id="a1"] circle')!;
    fireEvent.pointerDown(unknown, { pointerId: 1, button: 1, clientX: 661, clientY: 137 });
    fireEvent.pointerMove(svg, { pointerId: 1, clientX: 691, clientY: 149 });
    fireEvent.pointerUp(svg, { pointerId: 1, button: 1, clientX: 691, clientY: 149 });
    expect(onSetLanding).not.toHaveBeenCalled();
    expect(onSelectPlayer).not.toHaveBeenCalled();
    expect(onMoveShotPlayer).not.toHaveBeenCalled();
    expect(unknown.getAttribute("r")).toBe("11");

    fireEvent.pointerDown(unknown, { pointerId: 2, button: 0, clientX: 691, clientY: 149 });
    fireEvent.pointerMove(svg, { pointerId: 2, clientX: 548, clientY: 242 });
    fireEvent.pointerUp(svg, { pointerId: 2, clientX: 548, clientY: 242 });
    expect(onSelectPlayer).toHaveBeenCalledExactlyOnceWith("a1");
    expect(onMoveShotPlayer).toHaveBeenCalledExactlyOnceWith("a1", { x: 6, y: -6 });
    expect(onSetLanding).not.toHaveBeenCalled();
  });

  it("fits on a surround double-click and saves a landing on a single surround click", () => {
    vi.useFakeTimers();
    try {
      const onSetLanding = vi.fn<(point: { x: number; y: number }) => void>();
      const shot = newShot(100);
      function ZoomableCourt() {
        const [view, setView] = useState({ zoom: 2, center: { x: 0, y: 0 } });
        return (
          <CourtPanel
            match={MATCH}
            focused={false}
            shot={shot}
            onSetLanding={onSetLanding}
            navigation={{
              orientation: "vertical",
              view,
              setView,
              consumeSpaceForPan: () => false,
              toggleOrientation: () => {},
            }}
          />
        );
      }
      const { container } = render(<ZoomableCourt />);
      const svg = container.querySelector<SVGSVGElement>("svg.court")!;
      vi.spyOn(svg, "getBoundingClientRect").mockReturnValue(
        DOMRect.fromRect({ width: 640, height: 672 }),
      );
      const surround = svg.querySelector(".surround")!;
      const drawing = surround.parentElement!;
      const click = { button: 0, clientX: 560, clientY: 336 };
      expect(drawing.getAttribute("transform")).toBe("matrix(2 0 0 2 0 0)");
      fireEvent.pointerDown(surround, { pointerId: 1, ...click });
      fireEvent.pointerDown(surround, { pointerId: 2, ...click });
      fireEvent.doubleClick(surround, click);
      act(() => vi.runOnlyPendingTimers());
      expect(drawing.getAttribute("transform")).toBe("matrix(1 0 0 1 0 0)");
      expect(onSetLanding).not.toHaveBeenCalled();

      fireEvent.pointerDown(surround, { pointerId: 3, button: 0, clientX: 440, clientY: 336 });
      act(() => vi.runOnlyPendingTimers());
      expect(onSetLanding).toHaveBeenCalledExactlyOnceWith({ x: 12, y: -0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("places an Unknown Player at the live frame clicked even if playback moves on", () => {
    vi.useFakeTimers();
    try {
      const placePlayer = vi.fn<(frame: number, point: { x: number; y: number }) => void>();
      const liveCourt = (frame: number) => (
        <CourtPanel
          match={MATCH}
          focused={false}
          frame={frame}
          selectedPlayerId="a1"
          onMovePlayer={() => {}}
          onPlaceOnCourt={(point) => placePlayer(frame, point)}
          navigation={{
            orientation: "vertical",
            view: FIT_COURT,
            setView: () => {},
            consumeSpaceForPan: () => false,
            toggleOrientation: () => {},
          }}
        />
      );
      const { container, rerender } = render(liveCourt(120));
      const svg = container.querySelector<SVGSVGElement>("svg.court")!;
      vi.spyOn(svg, "getBoundingClientRect").mockReturnValue(
        DOMRect.fromRect({ width: 320, height: 672 }),
      );
      fireEvent.pointerDown(svg.querySelector(".surround")!, {
        pointerId: 1,
        clientX: 280,
        clientY: 216,
      });
      rerender(liveCourt(150));
      act(() => vi.runOnlyPendingTimers());
      expect(placePlayer).toHaveBeenCalledExactlyOnceWith(120, { x: 12, y: 12 });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    "Player change",
    "Shot change",
    "orientation change",
    "pointer cancel",
    "unmount",
  ] as const)("discards a pending surround click after %s", (cause) => {
    vi.useFakeTimers();
    try {
      const onSetLanding = vi.fn<(point: { x: number; y: number }) => void>();
      const props = {
        match: MATCH,
        focused: false,
        shot: newShot(100),
        selectedPlayerId: "a1",
        onSetLanding,
        navigation: {
          orientation: "vertical" as const,
          view: FIT_COURT,
          setView: () => {},
          consumeSpaceForPan: () => false,
          toggleOrientation: () => {},
        },
      };
      const { container, rerender, unmount } = render(<CourtPanel {...props} />);
      const svg = container.querySelector<SVGSVGElement>("svg.court")!;
      vi.spyOn(svg, "getBoundingClientRect").mockReturnValue(
        DOMRect.fromRect({ width: 320, height: 672 }),
      );
      fireEvent.pointerDown(svg.querySelector(".surround")!, {
        pointerId: 1,
        clientX: 280,
        clientY: 216,
      });

      switch (cause) {
        case "Player change":
          rerender(<CourtPanel {...props} selectedPlayerId="a2" />);
          break;
        case "Shot change":
          rerender(<CourtPanel {...props} shot={newShot(101)} />);
          break;
        case "orientation change":
          rerender(
            <CourtPanel
              {...props}
              navigation={{ ...props.navigation, orientation: "horizontal" }}
            />,
          );
          break;
        case "pointer cancel":
          fireEvent.pointerCancel(svg, { pointerId: 1 });
          break;
        case "unmount":
          unmount();
          break;
      }
      act(() => vi.runOnlyPendingTimers());
      expect(onSetLanding).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("draws a Player standing well behind the baseline where they are", () => {
    const { games } = annotated();
    const serve = games[0]!.rallies[0]!.entries[0];
    if (serve?.type !== "shot") throw new Error("expected a Shot");
    const deep = {
      ...serve,
      positions: { ...serve.positions, a1: at(8, -28), b1: at(14, 28) },
    };
    const { container } = render(
      <CourtPanel match={MATCH} focused={false} roster={ROSTER} shot={deep} />,
    );
    // 6 ft behind either baseline and wide of the sideline is inside the playing area.
    const near = container.querySelector<SVGGElement>('[data-player-id="a1"]')!;
    expect(near.getAttribute("transform")).toBe("translate(80, 280)");
    const far = container.querySelector<SVGGElement>('[data-player-id="b1"]')!;
    expect(far.getAttribute("transform")).toBe("translate(140, -280)");
  });

  it("pins a Player beyond the playing area to its edge, keeping the real position", () => {
    const { games } = annotated();
    const serve = games[0]!.rallies[0]!.entries[0];
    if (serve?.type !== "shot") throw new Error("expected a Shot");
    const behind = { ...serve, positions: { ...serve.positions, a1: at(8, -36) } };
    const { container } = render(
      <CourtPanel match={MATCH} focused={false} roster={ROSTER} shot={behind} />,
    );
    const dot = container.querySelector<SVGGElement>('[data-player-id="a1"]')!;
    // 36 ft back is drawn at the bottom edge (30.8 ft, a dot's radius in), not off the diagram.
    expect(dot.getAttribute("transform")).toBe("translate(80, 308)");
    expect(dot.querySelector("title")!.textContent).toContain("(8.0, -36.0 ft");
  });

  it("shows the Shot header with a Live button when selected, and Live with timecode otherwise", () => {
    const { games } = annotated();
    const ret = games[0]!.rallies[0]!.entries[1];
    if (ret?.type !== "shot") throw new Error("expected a Shot");
    const onDeselectShot = vi.fn<() => void>();
    const { container, rerender } = render(
      <CourtPanel
        match={MATCH}
        focused={false}
        frame={240}
        roster={ROSTER}
        shot={ret}
        onDeselectShot={onDeselectShot}
      />,
    );
    expect(container.querySelector(".court-mode")?.textContent).toBe(
      "Shot 2 · contact 00:00:02:50",
    );
    const liveButton = screen.getByRole("button", { name: "Live" });
    fireEvent.click(liveButton);
    expect(onDeselectShot).toHaveBeenCalledTimes(1);

    // Unknown Shot number and contact frame render gracefully.
    rerender(
      <CourtPanel
        match={MATCH}
        focused={false}
        frame={240}
        roster={ROSTER}
        shot={{
          ...ret,
          shot_number: { value: null, certainty: "unknown" },
          contact_frame: { value: null, certainty: "unknown" },
        }}
        onDeselectShot={onDeselectShot}
      />,
    );
    expect(container.querySelector(".court-mode")?.textContent).toBe("Shot ? · contact Unknown");

    // Without a Shot selected, shows Live + playhead timecode and hides the Live button.
    rerender(<CourtPanel match={MATCH} focused={false} frame={240} roster={ROSTER} />);
    expect(container.querySelector(".court-mode")?.textContent).toBe("Live · 00:00:04:00");
    expect(screen.queryByRole("button", { name: "Live" })).toBeNull();
  });
});

function gamesWithIssues() {
  const r1 = numberShots({
    ...newRally(1, 100),
    end_frame: 400,
    status: "in_progress",
    score: observed({ serving: 0, receiving: 0, server_number: 1 }), // Amber 11a
    serving_team_id: observed("A"),
    server_id: observed("b1"), // Red Check 8
    entries: [
      { ...newShot(120), landing: observed({ x: 0, y: 15 }) }, // Unknown hitter -> no incidental Check 2
      {
        ...newShot(170),
        hitter_id: observed("b1"),
        contact_kind: observed("volley"), // Red Check 4
        landing: observed({ x: 0, y: -18 }),
        positions: { b1: at(0, 6.8) }, // Amber Check 5
      },
    ],
  });
  const r2Open = numberShots({
    ...newRally(2, 500),
    end_frame: null,
    status: "in_progress",
    score: observed({ serving: 0, receiving: 0, server_number: 2 }),
    serving_team_id: observed("A"),
    server_id: observed("b2"), // Red Check 8
    entries: [{ ...newShot(560), landing: observed({ x: 0, y: 15 }) }],
  });
  const r3Unseen = numberShots({
    ...newRally(3, null),
    end_frame: null,
    score: observed({ serving: -1, receiving: 0, server_number: 2 }), // Red Check 8
    serving_team_id: observed("A"),
  });
  const games = [
    { number: 1, start_frame: 0, end_frame: 1_000_000, rallies: [r1, r2Open, r3Unseen] },
  ];
  return { games, issues: checkMatch(games, ROSTER) };
}

describe("rule check UI surfaces", () => {
  it("shows compact per-Rally red and amber count pills in RalliesPanel, omitting zeroes", () => {
    const { games, issues } = gamesWithIssues();
    const { container } = render(
      <RalliesPanel
        focused={false}
        games={games}
        selection={{ game: 0, rally: 0, entry: 0 }}
        roster={ROSTER}
        issues={issues}
        onSelectRally={vi.fn<() => void>()}
        onSelectGame={vi.fn<() => void>()}
        onAddUnseen={vi.fn<() => void>()}
        onAddGame={vi.fn<() => void>()}
        onDeleteGame={vi.fn<() => void>()}
      />,
    );
    const rows = container.querySelectorAll(".r-row");
    // Rally 1: 2 red (server wrong team, two-bounce), 2 amber (opening score, kitchen line)
    expect(rows[0]!.querySelector(".iss .red")?.textContent).toBe("2");
    expect(rows[0]!.querySelector(".iss .amber")?.textContent).toBe("2");
    // Rally 3 (Unseen): 1 red, 0 amber (amber omitted)
    expect(rows[2]!.querySelector(".iss .red")?.textContent).toBe("1");
    expect(rows[2]!.querySelector(".iss .amber")).toBeNull();
  });

  it("renders inline Shot and Rally badges and clickable 'Shot issues in this Rally' rows in InspectorPanel", () => {
    const { games, issues } = gamesWithIssues();
    const onSelectIssue = vi.fn<(issue: RuleIssue) => void>();
    const { unmount } = render(
      <InspectorPanel
        focused={false}
        tab="shot"
        onTabChange={vi.fn<() => void>()}
        games={games}
        selection={{ game: 0, rally: 0, entry: 1 }}
        roster={ROSTER}
        frame={170}
        cursor={{ shot: 0, rally: 0 }}
        onCursor={vi.fn<() => void>()}
        editor={null}
        onOpenEditor={vi.fn<() => void>()}
        onCloseEditor={vi.fn<() => void>()}
        onToggleChallenge={vi.fn<() => void>()}
        onEdit={vi.fn<() => void>()}
        onMoveContactHere={vi.fn<() => void>()}
        onSyncFromTracking={vi.fn<() => void>()}
        onDeleteRally={vi.fn<() => void>()}
        issues={issues}
        onSelectIssue={onSelectIssue}
      />,
    );
    const kindRow = screen.getByRole("button", { name: "Contact Kind" }).closest(".insp-row")!;
    expect(kindRow.querySelector(".badge.red")?.textContent).toContain("two-bounce rule");
    expect(kindRow.querySelector(".badge.amber")?.textContent).toContain("kitchen line");
    unmount();

    render(
      <InspectorPanel
        focused={false}
        tab="rally"
        onTabChange={vi.fn<() => void>()}
        games={games}
        selection={{ game: 0, rally: 0, entry: 1 }}
        roster={ROSTER}
        frame={170}
        cursor={{ shot: 0, rally: 0 }}
        onCursor={vi.fn<() => void>()}
        editor={null}
        onOpenEditor={vi.fn<() => void>()}
        onCloseEditor={vi.fn<() => void>()}
        onToggleChallenge={vi.fn<() => void>()}
        onEdit={vi.fn<() => void>()}
        onMoveContactHere={vi.fn<() => void>()}
        onSyncFromTracking={vi.fn<() => void>()}
        onDeleteRally={vi.fn<() => void>()}
        issues={issues}
        onSelectIssue={onSelectIssue}
      />,
    );
    const serverRow = screen.getByRole("button", { name: "Server" }).closest(".insp-row")!;
    expect(serverRow.querySelector(".badge.red")?.textContent).toContain("not on the Serving Team");
    expect(screen.getByText("Shot issues in this Rally")).toBeTruthy();
    const shotIssueBtn = screen.getByRole("button", { name: /Shot 2:.*two-bounce rule/ });
    fireEvent.click(shotIssueBtn);
    expect(onSelectIssue).toHaveBeenCalledWith(
      expect.objectContaining({ code: "two_bounce_rule", entryIndex: 1 }),
    );
  });

  it("draws merged clickable Issue markers on the Timeline without scrubbing", () => {
    const { games, issues } = gamesWithIssues();
    const onSelectIssue = vi.fn<(issue: RuleIssue) => void>();
    const onSeek = vi.fn<(frame: number) => void>();
    const { container } = render(
      <Timeline
        view={{ start: 0, end: 1000 }}
        onViewChange={vi.fn<() => void>()}
        frame={0}
        totalFrames={3000}
        playing={false}
        onSeek={onSeek}
        onZoom={vi.fn<() => void>()}
        focused={false}
        segments={[]}
        pending={null}
        onMoveEdge={vi.fn<() => void>()}
        onPreviewEdge={vi.fn<() => void>()}
        rallyLog={{
          games,
          selection: { game: 0, rally: 0, entry: 0 },
          roster: ROSTER,
          issues,
          onSelectRally: vi.fn<() => void>(),
          onMoveRallyEdge: vi.fn<() => void>(),
          onSelectEntry: vi.fn<() => void>(),
          onMoveContact: vi.fn<() => void>(),
          onSelectIssue,
          onFitRally: vi.fn<() => void>(),
        }}
      />,
    );
    // 1 merged Shot triangle (Shot 2, Red > Amber, 2 lines in tooltip)
    const tris = container.querySelectorAll<HTMLButtonElement>(".issue-tri");
    expect(tris).toHaveLength(1);
    expect(tris[0]!.className).toContain("red");
    expect(tris[0]!.title.split("\n")).toHaveLength(2);
    // 2 Rally bars (framed Rally 1 + open-ended Rally 2; Unseen Rally 3 omitted)
    const bars = container.querySelectorAll<HTMLButtonElement>(".issue-bar");
    expect(bars).toHaveLength(2);
    expect(bars[0]!.className).toContain("red");
    // Clicking stops pointerDown propagation (no scrub) and jumps to primaryIssue (Red before Amber).
    fireEvent.pointerDown(tris[0]!, { pointerId: 1, clientX: 170 });
    fireEvent.click(tris[0]!);
    expect(onSeek).not.toHaveBeenCalled();
    expect(onSelectIssue).toHaveBeenCalledWith(
      expect.objectContaining({ code: "two_bounce_rule", severity: "red" }),
    );
    fireEvent.click(bars[0]!);
    expect(onSelectIssue).toHaveBeenLastCalledWith(
      expect.objectContaining({ code: "server_wrong_team", severity: "red", entryIndex: null }),
    );
  });

  it("seeks to an unmapped Camera Motion range from the Segments lane", () => {
    const onSeek = vi.fn<(frame: number) => void>();
    const { container } = render(
      <Timeline
        view={{ start: 0, end: 1000 }}
        onViewChange={vi.fn<() => void>()}
        frame={0}
        totalFrames={3000}
        playing={false}
        onSeek={onSeek}
        onZoom={vi.fn<() => void>()}
        focused={false}
        segments={[]}
        unmappedRanges={[{ camera_view: "main", start_frame: 10, end_frame: 50 }]}
        pending={null}
        onMoveEdge={vi.fn<() => void>()}
        onPreviewEdge={vi.fn<() => void>()}
      />,
    );
    const segments = within(container.querySelector<HTMLElement>(".lane.segments")!);
    fireEvent.click(segments.getByRole("button", { name: "Unmapped frames 10 to 50" }));
    expect(onSeek).toHaveBeenCalledExactlyOnceWith(10);
    expect(screen.queryByText("Issues")).toBeNull();
  });

  it("shows missing_landing on the Shot Inspector Landing row, Rally tab, RalliesPanel, and Timeline", () => {
    const r1 = numberShots({
      ...newRally(1, 100),
      end_frame: 300,
      status: "in_progress",
      score: observed({ serving: 0, receiving: 0, server_number: 2 }),
      serving_team_id: observed("A"),
      server_id: observed("a1"),
      returner_id: observed("b1"),
      entries: [
        { ...newShot(120), hitter_id: observed("a1") },
        { ...newShot(170), hitter_id: observed("b1"), contact_kind: observed("bounce") },
      ],
    });
    const games = [{ number: 1, start_frame: 0, end_frame: 1_000_000, rallies: [r1] }];
    const issues = checkMatch(games, ROSTER);
    const onSelectIssue = vi.fn<(issue: RuleIssue) => void>();

    const { unmount } = render(
      <InspectorPanel
        focused={false}
        tab="shot"
        onTabChange={vi.fn<() => void>()}
        games={games}
        selection={{ game: 0, rally: 0, entry: 0 }}
        roster={ROSTER}
        frame={120}
        cursor={{ shot: 0, rally: 0 }}
        onCursor={vi.fn<() => void>()}
        editor={null}
        onOpenEditor={vi.fn<() => void>()}
        onCloseEditor={vi.fn<() => void>()}
        onToggleChallenge={vi.fn<() => void>()}
        onEdit={vi.fn<() => void>()}
        onMoveContactHere={vi.fn<() => void>()}
        onSyncFromTracking={vi.fn<() => void>()}
        onDeleteRally={vi.fn<() => void>()}
        issues={issues}
        onSelectIssue={onSelectIssue}
      />,
    );
    const landingRow = screen.getByRole("button", { name: "Landing" }).closest(".insp-row")!;
    expect(landingRow.querySelector(".badge.amber")?.textContent).toContain("Serve has no landing");
    unmount();

    const rallyView = render(
      <InspectorPanel
        focused={false}
        tab="rally"
        onTabChange={vi.fn<() => void>()}
        games={games}
        selection={{ game: 0, rally: 0, entry: 0 }}
        roster={ROSTER}
        frame={120}
        cursor={{ shot: 0, rally: 0 }}
        onCursor={vi.fn<() => void>()}
        editor={null}
        onOpenEditor={vi.fn<() => void>()}
        onCloseEditor={vi.fn<() => void>()}
        onToggleChallenge={vi.fn<() => void>()}
        onEdit={vi.fn<() => void>()}
        onMoveContactHere={vi.fn<() => void>()}
        onSyncFromTracking={vi.fn<() => void>()}
        onDeleteRally={vi.fn<() => void>()}
        issues={issues}
        onSelectIssue={onSelectIssue}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Shot 2:.*Return has no landing/ }));
    expect(onSelectIssue).toHaveBeenCalledWith(
      expect.objectContaining({ code: "missing_landing", entryIndex: 1, field: "landing" }),
    );
    rallyView.unmount();

    const tl = render(
      <Timeline
        view={{ start: 0, end: 500 }}
        onViewChange={vi.fn<() => void>()}
        frame={120}
        totalFrames={1000}
        playing={false}
        onSeek={vi.fn<() => void>()}
        onZoom={vi.fn<() => void>()}
        focused={false}
        segments={[]}
        pending={null}
        onMoveEdge={vi.fn<() => void>()}
        onPreviewEdge={vi.fn<() => void>()}
        rallyLog={{
          games,
          selection: { game: 0, rally: 0, entry: 0 },
          roster: ROSTER,
          issues,
          onSelectRally: vi.fn<() => void>(),
          onMoveRallyEdge: vi.fn<() => void>(),
          onSelectEntry: vi.fn<() => void>(),
          onMoveContact: vi.fn<() => void>(),
          onSelectIssue,
          onFitRally: vi.fn<() => void>(),
        }}
      />,
    );
    const tris = tl.container.querySelectorAll<HTMLButtonElement>(".issue-tri.amber");
    expect(tris).toHaveLength(2);
    expect(tris[0]!.title).toContain("Serve has no landing");
    expect(tris[1]!.title).toContain("Return has no landing");
    tl.unmount();

    const ralliesPanel = render(
      <RalliesPanel
        focused={false}
        games={games}
        selection={{ game: 0, rally: 0, entry: 0 }}
        roster={ROSTER}
        issues={issues}
        onSelectRally={vi.fn<() => void>()}
        onSelectGame={vi.fn<() => void>()}
        onAddUnseen={vi.fn<() => void>()}
        onAddGame={vi.fn<() => void>()}
        onDeleteGame={vi.fn<() => void>()}
      />,
    );
    const row = ralliesPanel.container.querySelector(".r-row")!;
    expect(row.querySelector(".iss .red")).toBeNull();
    expect(row.querySelector(".iss .amber")?.textContent).toBe("2");
  });
});

function makeGame(number: number, statuses: ("empty" | "in_progress" | "done")[]): Game {
  return {
    number,
    start_frame: null,
    end_frame: null,
    rallies: statuses.map((status, idx) => ({
      ...newRally(idx + 1, 100 * (idx + 1)),
      end_frame: 100 * (idx + 1) + 50,
      status,
    })),
  };
}

describe("RalliesPanel Game cards", () => {
  it("classifies finished Games and roll-up status kinds", () => {
    const emptyGame = makeGame(1, []);
    const pendingGame = makeGame(2, ["empty", "empty"]);
    const activeGame = makeGame(3, ["done", "empty"]);
    const inProgressGame = makeGame(4, ["in_progress"]);
    const finishedGame = makeGame(5, ["done", "done"]);

    expect(isFinishedGame(emptyGame)).toBe(false);
    expect(isFinishedGame(pendingGame)).toBe(false);
    expect(isFinishedGame(activeGame)).toBe(false);
    expect(isFinishedGame(finishedGame)).toBe(true);

    expect(gameStatusKind(emptyGame)).toBe("pending");
    expect(gameStatusKind(pendingGame)).toBe("pending");
    expect(gameStatusKind(activeGame)).toBe("in_progress");
    expect(gameStatusKind(inProgressGame)).toBe("in_progress");
    expect(gameStatusKind(finishedGame)).toBe("done");
  });

  it("folds finished Games by default, keeps unfinished Games open, supports manual toggles, and auto-unfolds when a Rally inside becomes selected", () => {
    const games = [makeGame(1, ["done", "done"]), makeGame(2, ["in_progress", "empty"])];
    const renderPanel = (selection: Selection) => (
      <RalliesPanel
        focused={false}
        games={games}
        selection={selection}
        roster={ROSTER}
        onSelectRally={vi.fn<() => void>()}
        onSelectGame={vi.fn<() => void>()}
        onAddUnseen={vi.fn<() => void>()}
        onAddGame={vi.fn<() => void>()}
        onDeleteGame={vi.fn<() => void>()}
      />
    );

    const { rerender } = render(renderPanel({ game: 1, rally: 0, entry: null }));

    const game1Card = screen.getByRole("region", { name: "Game 1" });
    const game2Card = screen.getByRole("region", { name: "Game 2" });
    const game1Toggle = within(game1Card).getByRole("button", { name: "Toggle Game 1" });
    const game2Toggle = within(game2Card).getByRole("button", { name: "Toggle Game 2" });

    expect(game1Card.classList.contains("finished")).toBe(true);
    expect(game1Card.classList.contains("active")).toBe(false);
    expect(game1Card.querySelector(".card-head .status-mark.done")).toBeTruthy();
    expect(within(game1Card).getByText("2/2 done")).toBeTruthy();
    expect(game1Toggle.getAttribute("aria-expanded")).toBe("false");

    expect(game2Card.classList.contains("active")).toBe(true);
    expect(game2Card.querySelector(".card-head .status-mark.in_progress")).toBeTruthy();
    expect(within(game2Card).getByText("0/2 done")).toBeTruthy();
    expect(game2Toggle.getAttribute("aria-expanded")).toBe("true");

    // Rally rows render StatusMark glyphs instead of raw unicode.
    const game2Rows = game2Card.querySelectorAll(".r-row");
    expect(game2Rows[0]!.querySelector(".status-mark.in_progress")).toBeTruthy();
    expect(game2Rows[1]!.querySelector(".status-mark.pending")).toBeTruthy();

    // Manual chevron toggle unfolds Game 1 and folds it back.
    fireEvent.click(game1Toggle);
    expect(game1Toggle.getAttribute("aria-expanded")).toBe("true");
    expect(game1Card.querySelectorAll(".r-row .status-mark.done")).toHaveLength(2);
    fireEvent.click(game1Toggle);
    expect(game1Toggle.getAttribute("aria-expanded")).toBe("false");

    // Selecting a Rally in Game 1 clears the folded override and automatically unfolds Game 1.
    rerender(renderPanel({ game: 0, rally: 1, entry: null }));
    expect(game1Toggle.getAttribute("aria-expanded")).toBe("true");
    expect(game1Card.classList.contains("active")).toBe(true);

    // Explicit chevron click still folds Game 1 while staying on the same Rally.
    fireEvent.click(game1Toggle);
    expect(game1Toggle.getAttribute("aria-expanded")).toBe("false");

    // Navigating away to Game 2 and back to Game 1 unfolds Game 1 again.
    rerender(renderPanel({ game: 1, rally: 0, entry: null }));
    rerender(renderPanel({ game: 0, rally: 0, entry: null }));
    expect(game1Toggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("shows the Empty summary and delete action on an empty Game card", () => {
    const games = [makeGame(1, [])];
    const onDeleteGame = vi.fn<(gi: number) => void>();
    render(
      <RalliesPanel
        focused={false}
        games={games}
        selection={{ game: 0, rally: null, entry: null }}
        roster={ROSTER}
        onSelectRally={vi.fn<() => void>()}
        onSelectGame={vi.fn<() => void>()}
        onAddUnseen={vi.fn<() => void>()}
        onAddGame={vi.fn<() => void>()}
        onDeleteGame={onDeleteGame}
      />,
    );
    const card = screen.getByRole("region", { name: "Game 1" });
    expect(within(card).getByText("Empty")).toBeTruthy();
    expect(card.querySelector(".card-head .status-mark.pending")).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "Delete Game 1" }));
    expect(onDeleteGame).toHaveBeenCalledWith(0);
  });
});

describe("InspectorPanel cards", () => {
  it("renders Shot, Positions at contact, and Derived as Cards and persists fold state in sessionStorage", () => {
    const { unmount } = render(<InspectorHarness initial={onFirstShot()} />);

    const shotCard = screen.getByRole("region", { name: "Shot 1" });
    const positionsCard = screen.getByRole("region", { name: "Positions at contact" });
    const derivedCard = screen.getByRole("region", { name: "Derived" });

    // Shot card is non-collapsible so the field cursor stays visible.
    expect(within(shotCard).queryByRole("button", { name: /Toggle/ })).toBeNull();
    expect(
      within(shotCard).getByRole("button", { name: "Shot Class" }).closest(".insp-row")?.className,
    ).toContain("cursor");

    // Positions and Derived cards are collapsible and start open.
    expect(within(positionsCard).getByText("4/4 known")).toBeTruthy();
    const posToggle = within(positionsCard).getByRole("button", {
      name: "Toggle Positions at contact",
    });
    const derivedToggle = within(derivedCard).getByRole("button", { name: "Toggle Derived" });
    expect(posToggle.getAttribute("aria-expanded")).toBe("true");
    expect(derivedToggle.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(posToggle);
    fireEvent.click(derivedToggle);
    expect(posToggle.getAttribute("aria-expanded")).toBe("false");
    expect(derivedToggle.getAttribute("aria-expanded")).toBe("false");
    expect(JSON.parse(sessionStorage.getItem("pb-tokei:inspector-card-open")!)).toEqual({
      positions: false,
      derived: false,
    });

    // Remounting restores the folded state from sessionStorage.
    unmount();
    render(<InspectorHarness initial={onFirstShot()} />);
    expect(
      screen
        .getByRole("button", { name: "Toggle Positions at contact" })
        .getAttribute("aria-expanded"),
    ).toBe("false");
    expect(
      screen.getByRole("button", { name: "Toggle Derived" }).getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("renders an Observation Gap inside a Card", () => {
    const state = annotated();
    const games = structuredClone(state.games);
    games[0]!.rallies[0]!.entries.splice(1, 0, { type: "gap", missing: "odd" });
    render(
      <InspectorHarness
        initial={{ ...state, games, selection: { game: 0, rally: 0, entry: 1 } }}
      />,
    );
    const gapCard = screen.getByRole("region", { name: "Observation Gap (odd)" });
    expect(within(gapCard).getByText("Unseen Shots")).toBeTruthy();
    expect(gapCard.textContent).toContain("An odd number of Shots happened unseen.");
  });

  it("renders Rally card with StatusMark and optional Shot issues Card", () => {
    const state = annotated();
    const games = structuredClone(state.games);
    games[0]!.rallies[0]!.status = "done";
    const issues = checkMatch(games, ROSTER);
    const onSelectIssue = vi.fn<(issue: RuleIssue) => void>();

    render(
      <InspectorPanel
        focused={false}
        tab="rally"
        onTabChange={vi.fn<() => void>()}
        games={games}
        selection={{ game: 0, rally: 0, entry: null }}
        roster={ROSTER}
        frame={150}
        cursor={{ shot: 0, rally: 0 }}
        onCursor={vi.fn<() => void>()}
        editor={null}
        onOpenEditor={vi.fn<() => void>()}
        onCloseEditor={vi.fn<() => void>()}
        onToggleChallenge={vi.fn<() => void>()}
        onEdit={vi.fn<() => void>()}
        onMoveContactHere={vi.fn<() => void>()}
        onSyncFromTracking={vi.fn<() => void>()}
        onDeleteRally={vi.fn<() => void>()}
        issues={issues}
        onSelectIssue={onSelectIssue}
      />,
    );

    const rallyCard = screen.getByRole("region", { name: "Game 1 · Rally 1" });
    expect(rallyCard.querySelector(".card-head .status-mark.done")).toBeTruthy();
    expect(within(rallyCard).queryByRole("button", { name: /Toggle/ })).toBeNull();
    expect(
      within(rallyCard).getByRole("button", { name: "Frames" }).closest(".insp-row")?.className,
    ).toContain("cursor");
    const statusVal = within(rallyCard).getByText("Done");
    expect(statusVal.querySelector(".status-mark.done")).toBeTruthy();

    const issuesCard = screen.getByRole("region", { name: "Shot issues in this Rally" });
    expect(within(issuesCard).getByText(/\d+ issues?/)).toBeTruthy();
    fireEvent.click(within(issuesCard).getAllByRole("button")[0]!);
    expect(onSelectIssue).toHaveBeenCalledOnce();
  });
});
