import {
  type ComponentPropsWithRef,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import type {
  Challenge,
  ErrorKind,
  Game,
  Let,
  LetReason,
  Rally,
  RallyStatus,
  RefereeCall,
  Ruling,
  Shot,
  WinnerSource,
} from "../api/client";
import {
  type AnnotateContext,
  type AnnotateEdit,
  addLet,
  CONTACT_KIND_LABELS,
  cycleSettled,
  editLet,
  ERROR_LABELS,
  markRallyInProgress,
  RALLY_FIELDS,
  REFEREE_CALL_LABELS,
  type RallyChoiceField,
  type RallyField,
  type Selection,
  SHOT_CLASS_LABELS,
  SHOT_FIELDS,
  type ShotField,
  type ShotFlag,
  selectedEntry,
  selectedRally,
  setBounceFrame,
  setChallenge,
  setChallengeField,
  setContactKind,
  setContactZone,
  setError,
  setErrorPlayer,
  setFlag,
  setHitter,
  setRallyField,
  setShotClass,
  ZONE_LABELS,
} from "../lib/annotate";
import {
  RALLY_PHASE_LABELS,
  rallyPhase,
  SHOT_TYPE_LABELS,
  shotType,
  TEAM_STATUS_LABELS,
  teamStatuses,
} from "../lib/derived";
import { formatTimecode } from "../lib/frames";
import { ERROR_KEYS } from "../lib/keymap";
import { isAdjustmentIssue, type RuleIssue } from "../lib/ruleChecks";
import { RuleIssueBadge } from "./RuleIssueBadge";
import { type BetweenStep, manualWinner, scoreCandidates, stepsBefore } from "../lib/sideout";
import {
  type Fact,
  formatScore,
  isShot,
  known,
  letsOf,
  observed,
  playerName,
  RALLY_STATUS_LABEL,
  type Roster,
  teamKey,
  teamPlayers,
  UNKNOWN,
  zoneForPoint,
} from "../lib/rallyLog";
import { Card } from "./Card";
import { ChipGroup, type ChipOption } from "./ChipGroup";
import { HelpTip } from "./HelpTip";
import { Panel } from "./Panel";
import {
  EMPTY_SLOTS,
  formatSlots,
  ScorePicker,
  type ScoreSlots,
  savedScoreNote,
} from "./ScorePicker";
import { type StatusKind, StatusMark } from "./StatusMark";
import { useSessionFoldState } from "./useSessionFoldState";

export type InspectorTab = "shot" | "rally";
export type RallyEditor = "score" | "challenge";

const INSPECTOR_CARD_OPEN_KEY = "pb-tokei:inspector-card-open";
const DEFAULT_INSPECTOR_CARD_OPEN = { positions: true, derived: true } as const;

const RALLY_STATUS_MARK: Record<RallyStatus, StatusKind> = {
  empty: "pending",
  in_progress: "in_progress",
  done: "done",
};

const RALLY_EDITOR_TAB_ORDER: readonly ("score" | RallyChoiceField)[] = [
  "score",
  "serving_team_id",
  "server_id",
  "returner_id",
  "winner_id",
  "scoreboard_winner_id",
];

const REFEREE_CALL_SHORTCUTS: Record<RefereeCall, { hint: string; key: string }> = {
  point: { hint: "⇧P", key: "Shift+P" },
  second_server: { hint: "⇧2", key: "Shift+2" },
  side_out: { hint: "⇧X", key: "Shift+X" },
};

const SHOT_CLASS_CHIPS = (
  [
    ["soft", "S"],
    ["hard", "H"],
    ["lob", "L"],
    ["overhead", "O"],
  ] as const
).map(([value, key]) => ({ value, label: SHOT_CLASS_LABELS[value], shortcut: { hint: key, key } }));

const CONTACT_KIND_CHIPS = (
  [
    ["volley", "V"],
    ["bounce", "B"],
  ] as const
).map(([value, key]) => ({
  value,
  label: CONTACT_KIND_LABELS[value],
  shortcut: { hint: key, key },
}));

const CONTACT_ZONE_CHIPS = (["frontcourt", "midcourt", "backcourt"] as const).map((value) => ({
  value,
  label: ZONE_LABELS[value],
}));

const WINNER_SOURCE_LABELS: Record<WinnerSource, string> = {
  challenge: "Challenge",
  referee_call: "Referee Call",
  scoreboard: "scoreboard",
  next_serve: "next Serve",
  play: "seen in play",
};

const CALL_PRESETS = ["Out", "In", "Kitchen fault", "Fault on serve"];
const OTHER_CALL = "other";
const CALL_OPTIONS = CALL_PRESETS.map((value) => ({ value, label: value }));
const RULING_OPTIONS: readonly ChipOption<Ruling>[] = [
  { value: "upheld", label: "Upheld" },
  { value: "overturned", label: "Overturned" },
];
const LET_REASON_OPTIONS: readonly ChipOption<LetReason>[] = [
  { value: "service_net_cord", label: "Service net-cord" },
  { value: "obstruction", label: "Obstruction" },
  { value: "referee_stoppage", label: "Referee stoppage" },
  { value: "unknown", label: "Unknown" },
];
const ERROR_CHIP_LABELS: Record<ErrorKind, string> = {
  net: "Net",
  out: "Out",
  kitchen_fault: "Kitchen",
  double_hit: "Double",
  body_hit: "Body",
  net_touch: "Touch",
  net_plane: "Plane",
  service_fault: "Serve",
  two_bounce: "Two-bounce",
};
const ERROR_OPTIONS = Object.entries(ERROR_KEYS).map(([key, value]) => ({
  value,
  label: ERROR_CHIP_LABELS[value],
  title: ERROR_LABELS[value],
  shortcut: { hint: key, key },
}));

/** A fact shown by how we know it: Observed plain, Inferred italic with `inf`, Unknown dashed. */
export function FactValue<T>({ fact, format }: { fact: Fact<T>; format: (value: T) => ReactNode }) {
  return (
    <span className={`val cert-${fact.certainty}`}>
      {fact.value === null ? "Unknown" : format(fact.value)}
    </span>
  );
}

function Keys({ keys, lit = [] }: { keys: string[]; lit?: string[] }) {
  return (
    <span className="keys">
      {keys.map((k) => (
        <kbd key={k} className={lit.includes(k) ? "lit" : ""}>
          {k}
        </kbd>
      ))}
    </span>
  );
}

function allowNativeTab(event: KeyboardEvent) {
  if (event.key === "Tab") event.stopPropagation();
}

function inlineButtonKeys(event: KeyboardEvent) {
  allowNativeTab(event);
  if (!event.shiftKey && (event.key === "Enter" || event.key === " ")) event.stopPropagation();
}

function Row({
  label,
  help,
  cursor,
  onClick,
  children,
  keys,
  issues,
  triggerProps,
  readOnly = false,
  chips = false,
}: {
  label: string;
  help?: ReactNode;
  cursor: boolean;
  onClick?: () => void;
  children: ReactNode;
  keys?: ReactNode;
  issues?: readonly RuleIssue[];
  triggerProps?: Pick<
    ComponentPropsWithRef<"button">,
    "ref" | "onKeyDown" | "tabIndex" | "aria-expanded" | "aria-keyshortcuts"
  >;
  readOnly?: boolean;
  chips?: boolean;
}) {
  return (
    <div
      className={`insp-row ${cursor ? "cursor" : ""} ${readOnly ? "ro" : ""} ${chips ? "chip-row" : ""}`}
    >
      <span className="lbl-cell">
        {readOnly ? (
          <span className="lbl">{label}</span>
        ) : (
          <button
            type="button"
            className="lbl"
            aria-pressed={cursor}
            onClick={(event) => {
              if (chips && event.detail > 0) event.currentTarget.blur();
              onClick?.();
            }}
            {...triggerProps}
          >
            {label}
          </button>
        )}
        {help}
      </span>
      <span className={chips ? "chip-row-value" : undefined}>{children}</span>
      {!chips && (keys ?? <span />)}
      {issues?.map((issue) => (
        <RuleIssueBadge key={issue.id} issue={issue} />
      ))}
    </div>
  );
}

/**
 * The Inspector: the selected Shot's facts (and Positions at contact, and a Derived preview) or
 * the selected Rally's, each row with its keys. The blue row is the field cursor `C` and `A` act on.
 */
export function InspectorPanel({
  focused,
  tab,
  onTabChange,
  games,
  selection,
  roster,
  frame,
  cursor,
  onCursor,
  editor,
  onOpenEditor,
  onCloseEditor,
  onToggleChallenge,
  onEdit,
  onMoveContactHere,
  onSyncFromTracking,
  onDeleteRally,
  issues = [],
  onSelectIssue,
}: {
  focused: boolean;
  tab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  games: readonly Game[];
  selection: Selection;
  roster: Roster;
  frame: number;
  cursor: Record<InspectorTab, number>;
  onCursor: (tab: InspectorTab, index: number) => void;
  editor: RallyEditor | null;
  onOpenEditor: (editor: RallyEditor) => void;
  onCloseEditor: (editor: RallyEditor) => void;
  onToggleChallenge: () => void;
  onEdit: (edit: (ctx: AnnotateContext) => AnnotateEdit) => void;
  onMoveContactHere: () => void;
  onSyncFromTracking: () => void;
  onDeleteRally: () => void;
  issues?: readonly RuleIssue[];
  onSelectIssue?: (issue: RuleIssue) => void;
}) {
  const rally = selectedRally(games, selection);
  const entry = selectedEntry(games, selection);
  const rallyIssues =
    selection.rally === null
      ? []
      : issues.filter(
          (i) =>
            i.gameIndex === selection.game &&
            i.rallyIndex === selection.rally &&
            i.entryIndex === null &&
            !isAdjustmentIssue(i),
        );
  const rallyShotIssues =
    selection.rally === null
      ? []
      : issues.filter(
          (i) =>
            i.gameIndex === selection.game &&
            i.rallyIndex === selection.rally &&
            i.entryIndex !== null,
        );
  const currentShotIssues =
    selection.rally === null || selection.entry === null
      ? []
      : rallyShotIssues.filter((i) => i.entryIndex === selection.entry);
  return (
    <Panel
      id="inspector"
      focused={focused}
      tabs={
        <div role="tablist" aria-label="Inspector" style={{ display: "flex" }}>
          {(["shot", "rally"] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={tab === t}
              className={`panel-tab ${tab === t ? "active" : ""}`}
              onClick={() => onTabChange(t)}
            >
              {t === "shot" ? "Shot" : "Rally"}
            </button>
          ))}
        </div>
      }
    >
      <div className="insp-body" role="tabpanel">
        {tab === "shot" ? (
          !rally ? (
            <p className="empty">
              <strong>No Rally selected.</strong> Press <kbd>⇧I</kbd> at a Serve to start one, then{" "}
              <kbd>M</kbd> at each contact to add Shots.
            </p>
          ) : entry === undefined ? (
            <p className="empty">
              <strong>No Shot selected.</strong> Press <kbd>M</kbd> at a contact to add one, or{" "}
              <kbd>↑</kbd>/<kbd>↓</kbd> to move between Shots.
            </p>
          ) : entry.type === "gap" ? (
            <Card
              className="insp-card"
              header={`Observation Gap (${entry.missing})`}
              summary="Unseen Shots"
            >
              <div className="insp-card-note">
                An {entry.missing} number of Shots happened unseen. <kbd>G</kbd>/<kbd>⇧G</kbd> flip
                or remove it, <kbd>⌫</kbd> deletes it.
              </div>
            </Card>
          ) : (
            <ShotTab
              shot={entry}
              rally={rally}
              index={selection.entry!}
              roster={roster}
              frame={frame}
              cursor={cursor.shot}
              onCursor={(i) => onCursor("shot", i)}
              onEdit={onEdit}
              onMoveContactHere={onMoveContactHere}
              onSyncFromTracking={onSyncFromTracking}
              issues={currentShotIssues}
            />
          )
        ) : !rally ? (
          <p className="empty">
            <strong>No Rally selected.</strong> Press <kbd>⇧I</kbd> to start one at the playhead, or{" "}
            <kbd>⇧U</kbd> to add an Unseen Rally.
          </p>
        ) : (
          <RallyTab
            key={`${selection.game}:${selection.rally}`}
            rally={rally}
            previous={
              selection.rally === null || selection.rally === 0
                ? undefined
                : games[selection.game]?.rallies[selection.rally - 1]
            }
            between={
              selection.rally === null || !games[selection.game]
                ? []
                : stepsBefore(roster, games[selection.game]!, selection.rally)
            }
            gameNumber={games[selection.game]?.number ?? 1}
            roster={roster}
            cursor={cursor.rally}
            onCursor={(i) => onCursor("rally", i)}
            editor={editor}
            onOpenEditor={onOpenEditor}
            onCloseEditor={onCloseEditor}
            onToggleChallenge={onToggleChallenge}
            onEdit={onEdit}
            onDeleteRally={onDeleteRally}
            issues={rallyIssues}
            shotIssues={rallyShotIssues}
            onSelectIssue={onSelectIssue}
          />
        )}
      </div>
    </Panel>
  );
}

function playerChipOptions(roster: Roster): ChipOption<string>[] {
  return roster.players.map(({ id, name, team }) => ({
    value: id,
    title: name,
    label: (
      <>
        <span className={`swatch team-${team}`} />
        {surname(name)}
      </>
    ),
  }));
}

function teamLabel(roster: Roster, id: string): ReactNode {
  const team = teamKey(roster, id);
  const names = teamPlayers(roster, id).map((p) => surname(p.name));
  return (
    <>
      {team && <span className={`swatch team-${team}`} />}
      {names.join(" / ")}
    </>
  );
}

function surname(name: string): string {
  return name.trim().split(/\s+/).at(-1) || name;
}

function ShotTab({
  shot,
  rally,
  index,
  roster,
  frame,
  cursor,
  onCursor,
  onEdit,
  onMoveContactHere,
  onSyncFromTracking,
  issues,
}: {
  shot: Shot;
  rally: Rally;
  index: number;
  roster: Roster;
  frame: number;
  cursor: number;
  onCursor: (index: number) => void;
  onEdit: (edit: (ctx: AnnotateContext) => AnnotateEdit) => void;
  onMoveContactHere: () => void;
  onSyncFromTracking: () => void;
  issues: readonly RuleIssue[];
}) {
  const contact = shot.contact_frame.value;
  const number = shot.shot_number.value;
  const at = shotFieldIndex;
  const issuesFor = (field: ShotField) => issues.filter((i) => i.field === field);
  const row = (field: ShotField) => ({
    cursor: cursor === at(field),
    issues: issuesFor(field),
  });
  // The workspace handles Tab and Escape for these single-field Shot rows.
  const choiceRow = <T extends string | boolean>(
    field: ShotField,
    label: string,
    fact: Fact<T>,
    options: readonly ChipOption<T>[],
    setValue: (ctx: AnnotateContext, value: T | null) => AnnotateEdit,
    { help, caption }: { help?: ReactNode; caption?: ReactNode } = {},
  ) => (
    <Row label={label} {...row(field)} chips help={help} onClick={() => onCursor(at(field))}>
      <ChipGroup
        label={label}
        fact={fact}
        options={options}
        onChoose={(value) => {
          onCursor(at(field));
          onEdit((ctx) => setValue(ctx, value));
        }}
      />
      {caption}
    </Row>
  );
  const flagRow = (field: ShotFlag, label: string, key?: string) => {
    const fact = shot[field] ?? UNKNOWN;
    return choiceRow(
      field,
      label,
      fact,
      [{ value: true, label, shortcut: key === undefined ? undefined : { hint: key, key } }],
      (ctx, value) => setFlag(ctx, field, value),
      { caption: fact.value !== true && <FactValue fact={fact} format={() => "No"} /> },
    );
  };
  const [cardOpen, setCardOpen] = useSessionFoldState(
    INSPECTOR_CARD_OPEN_KEY,
    DEFAULT_INSPECTOR_CARD_OPEN,
  );
  const error = shot.error;
  const playerOptions = playerChipOptions(roster);
  const statuses = teamStatuses(roster, rally).get(index);
  const type = shotType(roster, rally, index);
  const phase = rallyPhase(roster, rally, index);
  const knownPositions = roster.players.filter(
    (p) => (shot.positions[p.id]?.position.value ?? null) !== null,
  ).length;
  const shotHeader = number === null ? "Shot ?" : `Shot ${number}`;
  return (
    <>
      <Card
        className="insp-card"
        label={shotHeader}
        header={shotHeader}
        summary={
          <span className="insp-card-meta">
            <span>
              {contact === null
                ? "contact Unknown"
                : `frame ${contact} · ${formatTimecode(contact)}`}
            </span>
            {contact !== null && contact !== frame && (
              <span className="insp-offset" title="The playhead isn't on this Shot's contact">
                {frame > contact ? "+" : "−"}
                {Math.abs(frame - contact)} f
              </span>
            )}
            {number === null && (
              <span className="dimmed">number unknown after an Observation Gap</span>
            )}
          </span>
        }
        actions={
          contact !== frame && (
            <button
              type="button"
              className="button insp-card-action"
              onClick={() => {
                onCursor(at("contact_frame"));
                onMoveContactHere();
              }}
            >
              {contact === null ? "Set contact here" : "Move contact here"}
            </button>
          )
        }
      >
        <div className="insp-card-rows">
          {choiceRow("hitter_id", "Hitter", shot.hitter_id, playerOptions, setHitter, {
            caption: <Keys keys={["X", "⇧H"]} />,
          })}
          {choiceRow("shot_class", "Shot Class", shot.shot_class, SHOT_CLASS_CHIPS, setShotClass, {
            help: (
              <HelpTip label="Shot Class help" title="Soft or Hard?">
                <p>
                  <b>Soft:</b> descending as it crosses the net and landing (or, for a Volley, would
                  land) in the opponent's Frontcourt.
                </p>
                <p>
                  <b>Hard:</b> anything else that isn't a Lob or Overhead.
                </p>
              </HelpTip>
            ),
          })}
          {choiceRow(
            "contact_kind",
            "Contact Kind",
            shot.contact_kind,
            CONTACT_KIND_CHIPS,
            setContactKind,
          )}
          {choiceRow(
            "contact_zone",
            "Contact Zone",
            shot.contact_zone,
            CONTACT_ZONE_CHIPS,
            setContactZone,
          )}
          {flagRow("erne", "Erne", "E")}
          {flagRow("atp", "ATP", "T")}
          {flagRow("net_cord", "Net Cord")}
          <Row
            label="Contact frame"
            {...row("contact_frame")}
            onClick={() => onCursor(at("contact_frame"))}
          >
            <FactValue fact={shot.contact_frame} format={String} />
          </Row>
          <Row
            label="Bounce frame"
            {...row("bounce_frame")}
            onClick={() => onCursor(at("bounce_frame"))}
            keys={
              <span className="keys">
                <button
                  type="button"
                  className="button"
                  aria-keyshortcuts="Shift+B"
                  onClick={() => {
                    onCursor(at("bounce_frame"));
                    onEdit(setBounceFrame);
                  }}
                >
                  Set bounce here <kbd aria-hidden="true">⇧B</kbd>
                </button>
              </span>
            }
          >
            <FactValue fact={shot.bounce_frame ?? UNKNOWN} format={String} />
          </Row>
          <Row
            label="Landing"
            {...row("landing")}
            onClick={() => onCursor(at("landing"))}
            keys={
              <span className="keys">
                <span className="hint">click court / video</span>
              </span>
            }
          >
            <FactValue
              fact={shot.landing}
              format={(p) => `${p.x.toFixed(1)}, ${p.y.toFixed(1)} ft`}
            />
          </Row>
          <Row
            label="Error"
            {...row("error")}
            onClick={() => onCursor(at("error"))}
            triggerProps={{ onKeyDown: inlineButtonKeys }}
            chips
          >
            <ChipGroup
              label="Error"
              fact={error?.kind ?? UNKNOWN}
              options={ERROR_OPTIONS}
              onChoose={(value) => {
                onCursor(at("error"));
                onEdit((c) => setError(c, value));
              }}
              onKeyDown={allowNativeTab}
            />
            <kbd title="Clear Error">0</kbd>
          </Row>
          {error && error.kind.value !== null && (
            <div className="insp-subrows">
              <Row label="Player" cursor={false} readOnly chips>
                <ChipGroup
                  label="Error's Player"
                  fact={error.player_id}
                  options={playerOptions}
                  onChoose={(id) => {
                    onCursor(at("error"));
                    onEdit((c) => setErrorPlayer(c, id));
                  }}
                  onKeyDown={allowNativeTab}
                />
              </Row>
            </div>
          )}
        </div>
      </Card>
      <Card
        className="insp-card"
        header="Positions at contact"
        summary={`${knownPositions}/${roster.players.length} known`}
        actions={
          <button
            type="button"
            className="button insp-card-action"
            title="Re-pull positions and Settled from Player Tracking (⌘Z undoes)"
            onClick={onSyncFromTracking}
          >
            Sync from tracking
          </button>
        }
        open={cardOpen.positions}
        onOpenChange={(open) => setCardOpen("positions", open)}
      >
        <div className="insp-positions">
          {roster.players.map((p) => {
            const pos = shot.positions[p.id] ?? { position: UNKNOWN, settled: UNKNOWN };
            const point = pos.position.value;
            const settled = pos.settled;
            return (
              <div key={p.id} className="insp-position">
                <span className={`swatch team-${p.team}`} />
                <button
                  type="button"
                  className="name"
                  title="Make this Player the hitter"
                  onClick={() => onEdit((c) => setHitter(c, p.id))}
                  style={{ fontWeight: shot.hitter_id.value === p.id ? 600 : 400 }}
                >
                  {p.name}
                </button>
                <FactValue
                  fact={pos.position}
                  format={() =>
                    point &&
                    `${point.x.toFixed(1)}, ${Math.abs(point.y).toFixed(1)} ft · ${ZONE_LABELS[zoneForPoint(point)]}`
                  }
                />
                <button
                  type="button"
                  className={`settled-badge cert-${settled.certainty}`}
                  title="Settled: in the Frontcourt and no longer moving toward the net (click to change)"
                  onClick={() => onEdit((c) => cycleSettled(c, p.id))}
                >
                  {settled.value === null ? "Unknown" : settled.value ? "Settled" : "Moving"}
                </button>
              </div>
            );
          })}
        </div>
      </Card>
      <Card
        className="insp-card"
        header="Derived"
        summary="Computed, never stored"
        open={cardOpen.derived}
        onOpenChange={(open) => setCardOpen("derived", open)}
      >
        <div className="insp-card-rows">
          <Row label="Shot Type" cursor={false} readOnly>
            <span className="val derived">{type === null ? "—" : SHOT_TYPE_LABELS[type]}</span>
          </Row>
          <Row label="Rally Phase" cursor={false} readOnly>
            <span className="val derived">{phase === null ? "—" : RALLY_PHASE_LABELS[phase]}</span>
          </Row>
          {[roster.teamA, roster.teamB].map((team) => (
            <Row key={team} label="Team Status" cursor={false} readOnly>
              <span className="val derived">
                {teamLabel(roster, team)}: {TEAM_STATUS_LABELS[statuses?.[team] ?? "unknown"]}
              </span>
            </Row>
          ))}
        </div>
      </Card>
    </>
  );
}

function RallyTab({
  rally,
  previous,
  between,
  gameNumber,
  roster,
  cursor,
  onCursor,
  editor,
  onOpenEditor,
  onCloseEditor,
  onToggleChallenge,
  onEdit,
  onDeleteRally,
  issues,
  shotIssues,
  onSelectIssue,
}: {
  rally: Rally;
  /** The Rally before this one in its Game; undefined for Rally 1. */
  previous: Rally | undefined;
  /** What happened between `previous` and this Rally: Adjustments and failed-Challenge cost. */
  between: readonly BetweenStep[];
  gameNumber: number;
  roster: Roster;
  cursor: number;
  onCursor: (index: number) => void;
  editor: RallyEditor | null;
  onOpenEditor: (editor: RallyEditor) => void;
  onCloseEditor: (editor: RallyEditor) => void;
  onToggleChallenge: () => void;
  onEdit: (edit: (ctx: AnnotateContext) => AnnotateEdit) => void;
  onDeleteRally: () => void;
  issues: readonly RuleIssue[];
  shotIssues: readonly RuleIssue[];
  onSelectIssue?: (issue: RuleIssue) => void;
}) {
  const [invalidScore, setInvalidScore] = useState<{ rally: Rally; slots: ScoreSlots } | null>(
    null,
  );
  // Deleting a Rally can leave the next Rally at the same selection index.
  const scoreDraft = invalidScore?.rally === rally ? invalidScore.slots : null;
  if (invalidScore !== null && scoreDraft === null) setInvalidScore(null);
  const labels = useRef<Partial<Record<RallyField, HTMLButtonElement | null>>>({});
  const groups = useRef<Partial<Record<RallyChoiceField, HTMLSpanElement | null>>>({});
  const at = rallyFieldIndex;
  const issuesFor = (field: RallyField) => issues.filter((i) => i.field === field);
  const openEditor = (field: RallyEditor) => {
    onCursor(at(field));
    onOpenEditor(field);
  };
  const closeScore = (restoreFocus: boolean) => {
    onCloseEditor("score");
    if (restoreFocus) labels.current.score?.focus();
  };
  const challenge = rally.challenge;
  const challengeOpen = editor === "challenge" && challenge !== null;
  useEffect(() => {
    if (challengeOpen) labels.current.challenge?.focus();
  }, [challengeOpen]);
  const row = (field: RallyField, onClick = () => onCursor(at(field))) => ({
    cursor: cursor === at(field),
    issues: issuesFor(field),
    onClick,
  });
  const tabBetweenEditors = (
    field: "score" | RallyChoiceField,
    event: KeyboardEvent,
    saveScore?: () => void,
  ) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    event.stopPropagation();
    const next =
      RALLY_EDITOR_TAB_ORDER[RALLY_EDITOR_TAB_ORDER.indexOf(field) + (event.shiftKey ? -1 : 1)];
    if (!next) return;
    event.preventDefault();
    if (next === "score") {
      openEditor(next);
      return;
    }
    if (saveScore) {
      saveScore();
      closeScore(false);
    }
    onCursor(at(next));
    groups.current[next]?.querySelector<HTMLButtonElement>('button[tabindex="0"]')?.focus();
  };
  const teamOptions = [roster.teamA, roster.teamB].map((value) => ({
    value,
    label: teamLabel(roster, value),
  }));
  const playerOptions = playerChipOptions(roster);
  const choiceRow = (
    field: RallyChoiceField,
    label: string,
    fact: Fact<string>,
    options: readonly ChipOption<string>[],
    caption?: ReactNode,
  ) => (
    <Row
      label={label}
      {...row(field)}
      chips
      triggerProps={{
        ref: (button) => {
          labels.current[field] = button;
        },
        onKeyDown: (event) => {
          if (event.key === "Tab") tabBetweenEditors(field, event);
        },
      }}
    >
      <ChipGroup
        label={field === "winner_id" ? "Winner in play" : label}
        fact={fact}
        options={options}
        groupRef={(group) => {
          groups.current[field] = group;
        }}
        onChoose={(value) => {
          onCursor(at(field));
          onEdit((ctx) => setRallyField(ctx, { field, value }));
        }}
        onKeyDown={(event) => {
          if (event.key === "Tab") tabBetweenEditors(field, event);
          else if (event.key === "Escape") {
            event.preventDefault();
            labels.current[field]?.focus();
          }
        }}
      />
      {caption}
    </Row>
  );
  const serverNumber = known(rally.score) ? rally.score.value.server_number : null;
  const candidates = scoreCandidates(previous, roster, between);
  // Shown beside a saved score too, since filling the server number saves and closes the picker.
  const scoreNote = savedScoreNote(candidates, previous?.score.value ?? null, rally.score.value);
  const calls = (["point", "second_server", "side_out"] as const).map((value) => ({
    value,
    label: REFEREE_CALL_LABELS[value],
    shortcut: REFEREE_CALL_SHORTCUTS[value],
    dimmed:
      (serverNumber === 1 && value === "side_out") ||
      (serverNumber === 2 && value === "second_server"),
  }));
  const manual = manualWinner(rally);
  const winnerId = rally.winner_id.value;
  const winner = winnerId !== null && (
    <span className="winner-caption">
      → {teamLabel(roster, winnerId)}
      {rally.winner_source && (
        <span className="dimmed"> · {WINNER_SOURCE_LABELS[rally.winner_source]}</span>
      )}
    </span>
  );
  const shots = rally.entries.filter((e) => e.type === "shot").length;
  const frames =
    rally.start_frame === null ? "Unseen" : `${rally.start_frame}–${rally.end_frame ?? "open"}`;
  const rallyHeader = `Game ${gameNumber} · Rally ${rally.number}`;
  return (
    <>
      <Card
        className="insp-card"
        label={rallyHeader}
        leading={<StatusMark kind={RALLY_STATUS_MARK[rally.status]} decorative />}
        header={rallyHeader}
        summary={
          <span className="insp-card-meta">
            {frames}
            {rally.start_frame !== null && ` · ${formatTimecode(rally.start_frame)}`} · {shots}{" "}
            {shots === 1 ? "Shot" : "Shots"}
          </span>
        }
        actions={
          <button
            type="button"
            className="button insp-card-action"
            title="Delete this Rally (⇧⌫)"
            onClick={onDeleteRally}
          >
            Delete
          </button>
        }
      >
        <div className="insp-card-rows">
          <Row label="Frames" {...row("frames")} keys={<Keys keys={["⇧I", "⇧O"]} />}>
            <span
              className={`val ${rally.start_frame === null ? "cert-unknown" : "cert-observed"}`}
            >
              {frames}
            </span>
          </Row>
          <Row
            label="Score called"
            {...row("score")}
            onClick={() => openEditor("score")}
            keys={<Keys keys={["⇧S"]} />}
            triggerProps={{
              ref: (button) => {
                labels.current.score = button;
              },
              tabIndex: editor === "score" ? -1 : undefined,
              onKeyDown: (event) => {
                if (event.key === "Tab") tabBetweenEditors("score", event);
                else if (event.key === "Enter" || event.key === " ") event.stopPropagation();
              },
            }}
          >
            {editor === "score" ? (
              <ScorePicker
                candidates={candidates}
                current={rally.score.value}
                previous={previous?.score.value ?? null}
                initial={scoreDraft ?? EMPTY_SLOTS}
                onSave={(value) => {
                  setInvalidScore(null);
                  onEdit((c) => setRallyField(c, { field: "score", value }));
                }}
                onInvalid={(slots) => setInvalidScore({ rally, slots })}
                onDiscardDraft={() => setInvalidScore(null)}
                onCancel={() => {
                  setInvalidScore(null);
                  closeScore(true);
                }}
                onClose={closeScore}
                onTab={(event, save) => tabBetweenEditors("score", event, save)}
              />
            ) : scoreDraft !== null ? (
              <span className="val invalid-score" title="Invalid score">
                {formatSlots(scoreDraft)}
              </span>
            ) : (
              <>
                <FactValue fact={rally.score} format={() => formatScore(rally.score)} />
                {scoreNote && <output className="score-note saved">{scoreNote}</output>}
              </>
            )}
          </Row>
          {choiceRow("serving_team_id", "Serving Team", rally.serving_team_id, teamOptions)}
          {choiceRow("server_id", "Server", rally.server_id, playerOptions)}
          {choiceRow("returner_id", "Returner", rally.returner_id, playerOptions)}
          <Row label="Referee Call" {...row("referee_call")} chips>
            <ChipGroup
              label="Referee Call"
              fact={rally.referee_call}
              options={calls}
              onChoose={(value) => {
                onCursor(at("referee_call"));
                onEdit((ctx) => setRallyField(ctx, { field: "referee_call", value }));
              }}
            />
          </Row>
          <Row
            label="Challenge"
            {...row("challenge", onToggleChallenge)}
            keys={<Keys keys={["⇧C"]} />}
            triggerProps={{
              "aria-expanded": challengeOpen,
              "aria-keyshortcuts": "Shift+C",
              onKeyDown: inlineButtonKeys,
              ref: (button) => {
                labels.current.challenge = button;
              },
            }}
          >
            {challenge ? (
              <span className="val cert-observed">
                {playerName(roster, challenge.challenger_id.value)} ·{" "}
                {challenge.original_call.value ?? "call Unknown"} ·{" "}
                {challenge.ruling.value ?? "ruling Unknown"}
              </span>
            ) : (
              <span className="val cert-observed">None</span>
            )}
          </Row>
          {challengeOpen && (
            <ChallengeFields
              challenge={challenge}
              players={playerOptions}
              onEdit={(edit) => {
                onCursor(at("challenge"));
                onEdit(edit);
              }}
              onClear={() => {
                onEdit((c) => setChallenge(c, null));
                onCloseEditor("challenge");
                labels.current.challenge?.focus();
              }}
            />
          )}
          <LetRows lets={letsOf(rally)} onEdit={onEdit} row={row("lets")} />
          {choiceRow(
            "winner_id",
            "Winner",
            manual === null ? UNKNOWN : observed(manual),
            teamOptions,
            winner,
          )}
          {choiceRow("scoreboard_winner_id", "Scoreboard", rally.scoreboard_winner_id, teamOptions)}
          <Row
            label="Status"
            {...row("status")}
            onClick={() => {
              onCursor(at("status"));
              // Clicking a Done Rally's Status un-Dones it (#133); Enter only ever marks Done.
              if (rally.status === "done") onEdit(markRallyInProgress);
            }}
            keys={<Keys keys={["Enter"]} lit={rally.status === "done" ? ["Enter"] : []} />}
          >
            <span className="val cert-observed status-row-value">
              <StatusMark kind={RALLY_STATUS_MARK[rally.status]} decorative />
              {RALLY_STATUS_LABEL[rally.status]}
            </span>
          </Row>
        </div>
      </Card>
      {shotIssues.length > 0 && (
        <Card
          className="insp-card"
          header="Shot issues in this Rally"
          summary={`${shotIssues.length} ${shotIssues.length === 1 ? "issue" : "issues"}`}
        >
          <div className="rally-shot-issues">
            {shotIssues.map((issue) => {
              const entry = issue.entryIndex === null ? undefined : rally.entries[issue.entryIndex];
              const num = isShot(entry) ? entry.shot_number.value : null;
              return (
                <RuleIssueBadge
                  key={issue.id}
                  issue={issue}
                  onSelect={() => onSelectIssue?.(issue)}
                >
                  Shot {num ?? "?"}: {issue.message}
                </RuleIssueBadge>
              );
            })}
          </div>
        </Card>
      )}
    </>
  );
}

function shotFieldIndex(field: ShotField): number {
  return SHOT_FIELDS.indexOf(field);
}

function rallyFieldIndex(field: RallyField): number {
  return RALLY_FIELDS.indexOf(field);
}

function LetRows({
  lets,
  onEdit,
  row,
}: {
  lets: readonly Let[];
  onEdit: (edit: (ctx: AnnotateContext) => AnnotateEdit) => void;
  row: Pick<ComponentPropsWithRef<typeof Row>, "cursor" | "issues" | "onClick">;
}) {
  return (
    <>
      <Row label="Lets" {...row} chips>
        <button
          type="button"
          className="button"
          onClick={() => onEdit(addLet)}
          onKeyDown={inlineButtonKeys}
        >
          Add Let
        </button>
      </Row>
      {lets.length > 0 && (
        <div className="insp-subrows">
          {lets.map((attempt, index) => {
            const label = `Let ${index + 1}`;
            return (
              <Row key={label} label={label} cursor={false} readOnly chips>
                <ChipGroup
                  label={`${label} reason`}
                  fact={observed(attempt.reason)}
                  options={LET_REASON_OPTIONS}
                  onChoose={(reason) => {
                    if (reason !== null) onEdit((ctx) => editLet(ctx, index, { reason }));
                  }}
                  onKeyDown={allowNativeTab}
                />
                {(["start", "end"] as const).map((edge) => {
                  const field = `${edge}_frame` as const;
                  const frame = attempt[field];
                  return (
                    <span className="let-frame" key={edge}>
                      <button
                        type="button"
                        className="button"
                        aria-label={`Set ${label} ${edge} from the playhead`}
                        title={`Set ${label} ${edge} from the playhead`}
                        onClick={() => onEdit((ctx) => editLet(ctx, index, { [field]: ctx.frame }))}
                        onKeyDown={inlineButtonKeys}
                      >
                        {edge === "start" ? "Start" : "End"} · {frame ?? "—"}
                      </button>
                      {frame != null && (
                        <button
                          type="button"
                          className="button"
                          aria-label={`Clear ${label} ${edge}`}
                          onClick={() => onEdit((ctx) => editLet(ctx, index, { [field]: null }))}
                          onKeyDown={inlineButtonKeys}
                        >
                          ×
                        </button>
                      )}
                    </span>
                  );
                })}
                <button
                  type="button"
                  className="button"
                  aria-label={`Remove ${label}`}
                  onClick={() => onEdit((ctx) => editLet(ctx, index, null))}
                  onKeyDown={inlineButtonKeys}
                >
                  Remove
                </button>
              </Row>
            );
          })}
        </div>
      )}
    </>
  );
}

function ChallengeFields({
  challenge,
  players,
  onEdit,
  onClear,
}: {
  challenge: Challenge;
  players: readonly ChipOption<string>[];
  onEdit: (edit: (ctx: AnnotateContext) => AnnotateEdit) => void;
  onClear: () => void;
}) {
  const choose = <K extends keyof Challenge>(field: K, value: Challenge[K]["value"]) =>
    onEdit((ctx) => setChallengeField(ctx, field, value));

  return (
    <div className="insp-subrows">
      <Row label="Challenger" cursor={false} readOnly chips>
        <ChipGroup
          label="Challenger"
          fact={challenge.challenger_id}
          options={players}
          onChoose={(id) => choose("challenger_id", id)}
          onKeyDown={allowNativeTab}
        />
      </Row>
      <Row label="Original call" cursor={false} readOnly chips>
        <OriginalCallChips
          fact={challenge.original_call}
          onChoose={(call) => choose("original_call", call)}
        />
      </Row>
      <Row label="Ruling" cursor={false} readOnly chips>
        <ChipGroup
          label="Ruling"
          fact={challenge.ruling}
          options={RULING_OPTIONS}
          onChoose={(ruling) => choose("ruling", ruling)}
          onKeyDown={allowNativeTab}
        />
        <button
          type="button"
          className="button challenge-clear"
          aria-label="Clear Challenge"
          onClick={onClear}
          onKeyDown={inlineButtonKeys}
        >
          Clear
        </button>
      </Row>
    </div>
  );
}

function OriginalCallChips({
  fact,
  onChoose,
}: {
  fact: Fact<string>;
  onChoose: (call: string | null) => void;
}) {
  const [choosingOther, setChoosingOther] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const custom = fact.value !== null && !CALL_PRESETS.includes(fact.value) ? fact.value : null;
  const showOther = choosingOther || custom !== null;
  useEffect(() => {
    if (choosingOther) input.current?.focus();
  }, [choosingOther]);

  return (
    <>
      <ChipGroup
        label="Original call"
        fact={
          choosingOther
            ? observed(OTHER_CALL)
            : custom === null
              ? fact
              : { ...fact, value: OTHER_CALL }
        }
        options={[
          ...CALL_OPTIONS,
          // Reactivating Other should handle the draft before input blur can commit it.
          { value: OTHER_CALL, label: "Other…", keepFocusOnMouseDown: showOther },
        ]}
        onChoose={(call) => {
          if (call === OTHER_CALL) return setChoosingOther(true);
          setChoosingOther(false);
          if (call === null && choosingOther) return;
          if (call !== fact.value) onChoose(call);
        }}
        onKeyDown={allowNativeTab}
      />
      {showOther && (
        <input
          key={custom}
          ref={input}
          className="challenge-call-input"
          aria-label="Other original call"
          placeholder="What was called"
          defaultValue={custom ?? ""}
          onBlur={(event) => {
            const text = event.currentTarget.value.trim();
            event.currentTarget.value = text;
            setChoosingOther(false);
            if (text === "" && custom === null) return;
            if ((text || null) !== fact.value) onChoose(text || null);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") {
              event.preventDefault();
              event.currentTarget.value = custom ?? "";
              setChoosingOther(false);
              event.currentTarget.blur();
            } else if (event.key === "Enter") {
              event.preventDefault();
              event.currentTarget.blur();
            }
          }}
        />
      )}
    </>
  );
}
