import { useMemo, useState } from "react";
import type {
  ComputeBackend,
  MatchDetail,
  PlayerAnchor,
  PlayerTrackingFrameOut,
  PlayerTrackingOut,
  PlaySegment,
  ReorderTrackingIn,
  TeamEnd,
} from "../api/client";
import type { Point } from "../lib/calibrations";
import {
  anchorKey,
  anchorLabel,
  nearTeamKeyFor,
  playerInitialsMap,
  settledLabel,
  zoneShortLabel,
} from "../lib/players";
import { CalibrateSection } from "./CalibrateSection";
import { Card } from "./Card";
import { CourtDiagram, type CourtNavigation, type CourtPlayerDot } from "./CourtDiagram";
import { CourtViewControls } from "./CourtViewControls";
import { PlayerTrackingQueue } from "./PlayerTrackingQueue";

type PlayersCardId = "players-on-frame" | "court-preview";
type PlayersCardOpenState = Record<PlayersCardId, boolean>;

const PLAYERS_CARD_OPEN_KEY = "pb-tokei:players-card-open";
const DEFAULT_PLAYERS_CARD_OPEN: PlayersCardOpenState = {
  "players-on-frame": true,
  "court-preview": true,
};

function readPlayersCardOpen(): PlayersCardOpenState {
  try {
    const raw = window.sessionStorage.getItem(PLAYERS_CARD_OPEN_KEY);
    if (raw === null) return { ...DEFAULT_PLAYERS_CARD_OPEN };
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ...DEFAULT_PLAYERS_CARD_OPEN };
    }
    const record = parsed as Record<string, unknown>;
    return {
      "players-on-frame":
        typeof record["players-on-frame"] === "boolean" ? record["players-on-frame"] : true,
      "court-preview":
        typeof record["court-preview"] === "boolean" ? record["court-preview"] : true,
    };
  } catch {
    return { ...DEFAULT_PLAYERS_CARD_OPEN };
  }
}

function writePlayersCardOpen(state: PlayersCardOpenState): void {
  try {
    window.sessionStorage.setItem(PLAYERS_CARD_OPEN_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota or privacy-mode errors; in-memory state still updates.
  }
}

/**
 * `Calibrate → Players` tab: Play Segment queue, 4-Player checklist (Zone, Settled, certainty, selection), 1-click Swap A / Swap B /
 * Swap ends controls, interactive Court diagram preview, and anchor / end-change lists.
 */
export function PlayersPanel({
  match,
  frame,
  tracking,
  frameData,
  anchors,
  teamEnds,
  selectedPlayerId,
  onSelectPlayer,
  queueBusy,
  queueError,
  onTrack,
  onCancelTrack,
  onReorderTrack,
  onSwapTeam,
  onSwapEnds,
  onMovePlayerOnCourt,
  onPlacePlayerOnCourt,
  onSeek,
  onCalibrate,
  onDeleteAnchor,
  onDeleteTeamEnd,
  courtNavigation,
}: {
  match: MatchDetail;
  frame: number;
  tracking: PlayerTrackingOut | null;
  frameData: PlayerTrackingFrameOut | undefined;
  anchors: readonly PlayerAnchor[];
  teamEnds: readonly TeamEnd[];
  selectedPlayerId: string | null;
  onSelectPlayer: (playerId: string) => void;
  queueBusy: boolean;
  queueError: string | null;
  onTrack: (segments: PlaySegment[], backend: ComputeBackend, onQueued: () => void) => void;
  onCancelTrack: (itemId: string) => void;
  onReorderTrack: (itemId: string, order: ReorderTrackingIn) => void;
  onSwapTeam: (team: "a" | "b") => void;
  onSwapEnds: () => void;
  onMovePlayerOnCourt: (playerId: string, courtPoint: Point) => void;
  onPlacePlayerOnCourt: (courtPoint: Point) => void;
  onSeek: (frame: number) => void;
  onCalibrate: (frame: number) => void;
  onDeleteAnchor: (anchor: PlayerAnchor) => void;
  onDeleteTeamEnd: (effectiveFromFrame: number) => void;
  courtNavigation?: CourtNavigation;
}) {
  const [cardOpen, setCardOpenState] = useState<PlayersCardOpenState>(readPlayersCardOpen);

  const setCardOpen = (id: PlayersCardId, open: boolean) => {
    setCardOpenState((prev) => {
      if (prev[id] === open) return prev;
      const next = { ...prev, [id]: open };
      writePlayersCardOpen(next);
      return next;
    });
  };

  // Kept: without it the compiler treats initials as mutable up to its last read and merges the
  // JSX below into one cache block, so every frame rebuilds all of it.
  const initials = useMemo(() => playerInitialsMap(match.players), [match.players]);
  // Not memoized: the compiler already caches this one on match.players.
  // Kept for the same reason as initials.
  const trackedById = useMemo(
    () => new Map((frameData?.players ?? []).map((p) => [p.player_id, p])),
    [frameData],
  );

  const nearKey = nearTeamKeyFor(match, teamEnds, frame, frameData?.near_team_id);
  const nearLabel = nearKey === "a" ? match.team_a.join(" / ") : match.team_b.join(" / ");
  const farLabel = nearKey === "a" ? match.team_b.join(" / ") : match.team_a.join(" / ");

  const courtDots: CourtPlayerDot[] = match.players.map((p) => {
    const tp = trackedById.get(p.id);
    return {
      id: p.id,
      name: p.name,
      initials: initials.get(p.id) ?? "?",
      team: p.team,
      x: tp?.position_x ?? null,
      y: tp?.position_y ?? null,
      certainty: tp?.position_certainty ?? "unknown",
      selected: p.id === selectedPlayerId,
    };
  });

  return (
    <div className="panel-body players-panel">
      <PlayerTrackingQueue
        matchId={match.id}
        tracking={tracking}
        busy={queueBusy}
        error={queueError}
        onTrack={onTrack}
        onCancel={onCancelTrack}
        onReorder={onReorderTrack}
        onSeek={onSeek}
        onCalibrate={onCalibrate}
      />

      <div className="players-cards">
        <Card
          header={`Players on frame ${frame}`}
          summary="Click a box on video to anchor"
          className="players-checklist"
          actions={
            <fieldset className="players-swap-group" aria-label="Swap players">
              <button
                type="button"
                title="Swap Team A partners from the playhead forward"
                onClick={() => onSwapTeam("a")}
              >
                <span className="swatch team-a" /> Swap A
              </button>
              <button
                type="button"
                title="Swap Team B partners from the playhead forward"
                onClick={() => onSwapTeam("b")}
              >
                <span className="swatch team-b" /> Swap B
              </button>
              <button
                type="button"
                title="Flip which Team plays at the near end from the playhead forward"
                onClick={onSwapEnds}
              >
                Swap ends
              </button>
            </fieldset>
          }
          open={cardOpen["players-on-frame"]}
          onOpenChange={(open) => setCardOpen("players-on-frame", open)}
        >
          <ul className="players-rows">
            {match.players.map((p) => {
              const tp = trackedById.get(p.id);
              const certainty = tp?.position_certainty ?? "unknown";
              const settledCert = tp?.settled_certainty ?? "unknown";
              const settledText = settledLabel(tp?.settled ?? null, settledCert);
              const isSelected = p.id === selectedPlayerId;
              return (
                <li key={p.id}>
                  <button
                    type="button"
                    className={`player-row ${isSelected ? "selected" : ""}`}
                    aria-label={p.name}
                    aria-pressed={isSelected}
                    onClick={() => onSelectPlayer(p.id)}
                  >
                    <span className="player-id-cell">
                      <span className={`swatch team-${p.team}`} />
                      <span className="mono player-initials">{initials.get(p.id)}</span>
                      <span className="player-name">{p.name}</span>
                    </span>
                    <span className="player-facts">
                      <span className={`fact-chip cert-${certainty}`}>
                        {certainty === "unknown" ? "Unknown" : zoneShortLabel(tp?.zone ?? null)}
                        {certainty === "inferred" && <span className="inf-tag">inf</span>}
                      </span>
                      <span className={`fact-chip cert-${settledCert}`}>
                        {settledText}
                        {settledCert === "inferred" && <span className="inf-tag">inf</span>}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </Card>

        <Card
          header="Court preview"
          className="players-court-preview"
          actions={courtNavigation && <CourtViewControls navigation={courtNavigation} />}
          open={cardOpen["court-preview"]}
          onOpenChange={(open) => setCardOpen("court-preview", open)}
        >
          <div className="players-court-wrap">
            <CourtDiagram
              nearTeam={nearLabel}
              farTeam={farLabel}
              nearTeamKey={nearKey}
              players={courtDots}
              interactive
              selectedPlayerId={selectedPlayerId}
              onSelectPlayer={onSelectPlayer}
              onMovePlayer={onMovePlayerOnCourt}
              onPlaceOnCourt={onPlacePlayerOnCourt}
              navigation={courtNavigation}
            />
          </div>
        </Card>
      </div>

      <CalibrateSection section="anchors" title="Anchors" badge={<span>{anchors.length}</span>}>
        {anchors.length === 0 ? (
          <p className="empty">
            No anchors yet. Click a detected person box on the Monitor to bind the selected Player,
            or drag a Player dot onto the court.
          </p>
        ) : (
          <ul>
            {anchors.map((a) => {
              const label = anchorLabel(a, match.players);
              return (
                <li key={anchorKey(a)}>
                  <button
                    type="button"
                    title={`Go to frame ${a.frame}`}
                    onClick={() => onSeek(a.frame)}
                  >
                    <span>
                      f{a.frame} · {label}
                    </span>
                    <span className="anchor-kind-tag">{a.kind}</span>
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`Delete ${label} anchor on frame ${a.frame}`}
                    title="Delete this anchor"
                    onClick={() => onDeleteAnchor(a)}
                  >
                    ×
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </CalibrateSection>

      <CalibrateSection
        section="end-changes"
        title="End changes"
        badge={<span>{teamEnds.length}</span>}
      >
        {teamEnds.length === 0 ? (
          <p className="empty">
            Near end seeds automatically from your first anchor, or click Swap ends.
          </p>
        ) : (
          <ul>
            {teamEnds.map((te) => {
              const isA = te.near_team_id === match.team_a_id;
              const teamName = isA ? match.team_a.join(" / ") : match.team_b.join(" / ");
              return (
                <li key={te.effective_from_frame}>
                  <button
                    type="button"
                    title={`Go to frame ${te.effective_from_frame}`}
                    onClick={() => onSeek(te.effective_from_frame)}
                  >
                    <span>from frame {te.effective_from_frame}</span>
                    <span className={isA ? "team-a-text" : "team-b-text"}>near: {teamName}</span>
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`Delete end change from frame ${te.effective_from_frame}`}
                    title="Delete this end change"
                    onClick={() => onDeleteTeamEnd(te.effective_from_frame)}
                  >
                    ×
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </CalibrateSection>
    </div>
  );
}
