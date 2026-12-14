import { type DragEvent, Fragment, useEffect, useRef, useState } from "react";
import type { FranchisePosition, Gender } from "../api/client";
import {
  FRANCHISE_POSITIONS,
  genderSymbol,
  playerMetaBadge,
  positionLabel,
  REQUIRED_FRANCHISE_POSITIONS,
} from "./discipline";
import {
  addBackupEntry,
  applyTokenToSeat,
  type BoardToken,
  canDropTokenOnSeat,
  clearGameSeat,
  entryAssignedPositions,
  entryLabel,
  entryNeedsValidation,
  type FranchiseMatchDraft,
  isDefaultGameBoard,
  isEntryReady,
  isMixedSwap,
  removeBackupEntry,
  resetGameBoard,
  type RosterEntry,
  type RosterEntryId,
  rosterUsage,
  type Seat,
  type SeatAddress,
  seatGender,
  seatRoleLabel,
  SEATS,
  SIDE_LABELS,
  type Side,
  SIDES,
  TEAM_LABELS,
  updateRosterSlot,
} from "./franchiseLineup";
import { PlayerField } from "./PlayerField";
import type { RosterPlayerOption } from "./playerMatching";

type BoardSelection =
  | BoardToken
  | {
      readonly kind: "empty-seat";
      readonly position: FranchisePosition;
      readonly side: Side;
      readonly seat: Seat;
    };

function sameSeat(a: SeatAddress, b: SeatAddress): boolean {
  return a.position === b.position && a.side === b.side && a.seat === b.seat;
}

function isSide(value: unknown): value is Side {
  return value === "a" || value === "b";
}

function isPosition(value: unknown): value is FranchisePosition {
  return value === 1 || value === 2 || value === 3 || value === 4;
}

function isSeat(value: unknown): value is Seat {
  return value === 0 || value === 1;
}

function parseBoardToken(raw: string): BoardToken | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    if (!isSide(record.side) || typeof record.entryId !== "string" || !record.entryId) {
      return null;
    }
    if (record.kind === "roster") {
      return { kind: "roster", side: record.side, entryId: record.entryId };
    }
    if (record.kind === "seat" && isPosition(record.position) && isSeat(record.seat)) {
      return {
        kind: "seat",
        position: record.position,
        side: record.side,
        seat: record.seat,
        entryId: record.entryId,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function entryDisplayName(entry: RosterEntry, players: readonly RosterPlayerOption[]): string {
  const { slot } = entry;
  if (slot.kind === "existing") {
    return players.find((player) => player.id === slot.id)?.name ?? "Unknown Player";
  }
  if (slot.kind === "new") return slot.name.trim() || "New Player";
  return "";
}

function entryMetaTag(
  entry: RosterEntry,
  players: readonly RosterPlayerOption[],
): { text: string; isNew: boolean } {
  const { slot } = entry;
  if (slot.kind === "existing") {
    const known = players.find((player) => player.id === slot.id);
    return { text: known ? playerMetaBadge(known) : "Missing", isNew: false };
  }
  return { text: "New", isNew: true };
}

function resolveSelection(
  selected: BoardSelection | null,
  draft: FranchiseMatchDraft,
): BoardSelection | null {
  if (!selected) return null;
  if (selected.kind === "roster") {
    const entry = draft.rosters[selected.side].find((item) => item.id === selected.entryId);
    return entry && isEntryReady(entry) ? selected : null;
  }
  if (!draft.includeFourth && selected.position === 4) return null;
  const entryId = draft.games[selected.position][selected.side][selected.seat];
  const entry = entryId
    ? draft.rosters[selected.side].find((item) => item.id === entryId)
    : undefined;
  const filled = entry !== undefined && isEntryReady(entry);
  if (selected.kind === "seat") {
    return filled && entry.id === selected.entryId ? selected : null;
  }
  return filled ? null : selected;
}

function genderWord(gender: Gender): string {
  return gender === "female" ? "Woman" : "Man";
}

export function FranchiseLineupFields({
  franchiseNames,
  draft,
  players,
  showValidation,
  rosterFetching,
  disabled,
  onChangeDraft,
  onEditPlayer,
}: {
  franchiseNames: Record<Side, string>;
  draft: FranchiseMatchDraft;
  players: readonly RosterPlayerOption[];
  showValidation: boolean;
  rosterFetching: boolean;
  disabled: boolean;
  onChangeDraft: (next: FranchiseMatchDraft) => void;
  onEditPlayer: (player: RosterPlayerOption) => void;
}) {
  const lineupsRef = useRef<HTMLDivElement>(null);
  const pendingBackupFocusRef = useRef<{ side: Side; entryId: RosterEntryId } | null>(null);
  const [activeDrag, setActiveDrag] = useState<BoardToken | null>(null);
  const [dragOver, setDragOver] = useState<SeatAddress | null>(null);
  const [selected, setSelected] = useState<BoardSelection | null>(null);
  const [announcement, setAnnouncement] = useState("");

  const effectiveSelected = resolveSelection(selected, draft);
  const activeToken: BoardToken | null =
    activeDrag ??
    (effectiveSelected && effectiveSelected.kind !== "empty-seat" ? effectiveSelected : null);
  const selectedSeatTarget: SeatAddress | null =
    effectiveSelected && effectiveSelected.kind !== "roster"
      ? {
          position: effectiveSelected.position,
          side: effectiveSelected.side,
          seat: effectiveSelected.seat,
        }
      : null;

  useEffect(() => {
    const pending = pendingBackupFocusRef.current;
    if (!pending) return;
    if (!draft.rosters[pending.side].some((entry) => entry.id === pending.entryId)) return;
    pendingBackupFocusRef.current = null;
    const selector = `[data-backup-entry="${pending.side}:${pending.entryId}"] input[role="combobox"]`;
    const input = lineupsRef.current?.querySelector<HTMLInputElement>(selector);
    input?.focus();
  }, [draft.rosters]);

  useEffect(() => {
    if (!effectiveSelected) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setSelected(null);
        setAnnouncement("");
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [effectiveSelected]);

  function franchiseLabel(side: Side): string {
    return franchiseNames[side].trim() || SIDE_LABELS[side];
  }

  function placementAnnouncement(token: BoardToken, target: SeatAddress): string {
    const entry = draft.rosters[token.side].find((item) => item.id === token.entryId);
    const name = entry ? entryDisplayName(entry, players) : "Player";
    const role = seatRoleLabel(target.position, target.seat);
    if (isMixedSwap(token, target) && token.kind === "seat") {
      return `Swapped ${TEAM_LABELS[target.side]} ${role} between Game ${token.position} and Game ${target.position}.`;
    }
    return `Placed ${name} in Game ${target.position} ${TEAM_LABELS[target.side]} ${role}.`;
  }

  function readTransferToken(event: DragEvent): BoardToken | null {
    if (activeDrag) return activeDrag;
    const raw = event.dataTransfer?.getData("text/plain");
    return raw ? parseBoardToken(raw) : null;
  }

  function handleAddBackup(side: Side, gender: Gender) {
    const next = addBackupEntry(draft, side, gender);
    const added = next.rosters[side].at(-1);
    if (added) pendingBackupFocusRef.current = { side, entryId: added.id };
    onChangeDraft(next);
  }

  function handleRemoveBackup(side: Side, entryId: RosterEntryId) {
    if (
      effectiveSelected &&
      effectiveSelected.side === side &&
      "entryId" in effectiveSelected &&
      effectiveSelected.entryId === entryId
    ) {
      setSelected(null);
    }
    onChangeDraft(removeBackupEntry(draft, side, entryId));
  }

  function handleResetGames() {
    setSelected(null);
    setActiveDrag(null);
    setDragOver(null);
    setAnnouncement("Reset Games to default pairs.");
    onChangeDraft(resetGameBoard(draft));
  }

  function handleClearSeat(target: SeatAddress) {
    if (
      effectiveSelected &&
      effectiveSelected.kind !== "roster" &&
      sameSeat(effectiveSelected, target)
    ) {
      setSelected(null);
    }
    setAnnouncement(
      `Cleared Game ${target.position} ${TEAM_LABELS[target.side]} ${seatRoleLabel(target.position, target.seat)}.`,
    );
    onChangeDraft(clearGameSeat(draft, target));
  }

  function handleChipClick(token: Extract<BoardToken, { kind: "roster" }>) {
    if (disabled) return;
    if (selectedSeatTarget && canDropTokenOnSeat(token, selectedSeatTarget, draft)) {
      onChangeDraft(applyTokenToSeat(draft, token, selectedSeatTarget));
      setSelected(null);
      setAnnouncement(placementAnnouncement(token, selectedSeatTarget));
      return;
    }
    if (
      effectiveSelected?.kind === "roster" &&
      effectiveSelected.side === token.side &&
      effectiveSelected.entryId === token.entryId
    ) {
      setSelected(null);
      setAnnouncement("");
      return;
    }
    setSelected(token);
    setAnnouncement("");
  }

  function handleSeatClick(
    target: SeatAddress,
    seatToken: Extract<BoardToken, { kind: "seat" }> | null,
  ) {
    if (disabled) return;
    if (
      effectiveSelected &&
      effectiveSelected.kind !== "roster" &&
      sameSeat(effectiveSelected, target)
    ) {
      setSelected(null);
      setAnnouncement("");
      return;
    }
    if (
      effectiveSelected &&
      effectiveSelected.kind !== "empty-seat" &&
      canDropTokenOnSeat(effectiveSelected, target, draft)
    ) {
      onChangeDraft(applyTokenToSeat(draft, effectiveSelected, target));
      setSelected(null);
      setAnnouncement(placementAnnouncement(effectiveSelected, target));
      return;
    }
    setSelected(seatToken ?? { kind: "empty-seat", ...target });
    setAnnouncement("");
  }

  function handleDragStart(
    event: DragEvent,
    token: BoardToken,
    effectAllowed: "copy" | "copyMove",
  ) {
    if (disabled) return;
    setActiveDrag(token);
    setSelected(null);
    setAnnouncement("");
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = effectAllowed;
      event.dataTransfer.setData("text/plain", JSON.stringify(token));
    }
  }

  function handleDragEnd() {
    setActiveDrag(null);
    setDragOver(null);
  }

  function handleSeatDragOver(event: DragEvent<HTMLDivElement>, target: SeatAddress) {
    if (disabled) return;
    const token = readTransferToken(event);
    if (!token || !canDropTokenOnSeat(token, target, draft)) {
      if (dragOver && sameSeat(dragOver, target)) setDragOver(null);
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = isMixedSwap(token, target) ? "move" : "copy";
    }
    if (!dragOver || !sameSeat(dragOver, target)) {
      setDragOver(target);
    }
  }

  function handleSeatDragLeave(event: DragEvent<HTMLDivElement>, target: SeatAddress) {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    if (dragOver && sameSeat(dragOver, target)) setDragOver(null);
  }

  function handleSeatDrop(event: DragEvent<HTMLDivElement>, target: SeatAddress) {
    setDragOver(null);
    setActiveDrag(null);
    if (disabled) return;
    const token = readTransferToken(event);
    if (!token || !canDropTokenOnSeat(token, target, draft)) return;
    event.preventDefault();
    onChangeDraft(applyTokenToSeat(draft, token, target));
    setSelected(null);
    setAnnouncement(placementAnnouncement(token, target));
  }

  let activeGuidance = "";
  if (activeDrag) {
    const entry = draft.rosters[activeDrag.side].find((item) => item.id === activeDrag.entryId);
    if (entry) {
      activeGuidance = `Dragging ${entryDisplayName(entry, players)}. Drop on a highlighted ${franchiseLabel(activeDrag.side)} ${genderWord(entry.gender)} seat.`;
    }
  } else if (effectiveSelected) {
    if (effectiveSelected.kind === "roster") {
      const entry = draft.rosters[effectiveSelected.side].find(
        (item) => item.id === effectiveSelected.entryId,
      );
      if (entry) {
        activeGuidance = `Selected ${entryDisplayName(entry, players)}. Choose a highlighted ${franchiseLabel(effectiveSelected.side)} ${genderWord(entry.gender)} seat, or press Esc.`;
      }
    } else if (effectiveSelected.kind === "seat") {
      const entry = draft.rosters[effectiveSelected.side].find(
        (item) => item.id === effectiveSelected.entryId,
      );
      if (entry) {
        activeGuidance = `Selected ${entryDisplayName(entry, players)} in Game ${effectiveSelected.position}. Choose a highlighted seat or ${franchiseLabel(effectiveSelected.side)} ${genderWord(entry.gender)}, or press Esc.`;
      }
    } else {
      const gender = seatGender(effectiveSelected.position, effectiveSelected.seat);
      const role = seatRoleLabel(effectiveSelected.position, effectiveSelected.seat);
      activeGuidance = `Selected empty Game ${effectiveSelected.position} ${TEAM_LABELS[effectiveSelected.side]} ${role} seat. Choose a highlighted ${franchiseLabel(effectiveSelected.side)} ${genderWord(gender)}, or press Esc.`;
    }
  }

  const statusText = activeGuidance || announcement;
  const resetDisabled = disabled || isDefaultGameBoard(draft.games);

  return (
    <>
      <div className="new-match-teams" ref={lineupsRef}>
        {SIDES.map((side) => {
          const roster = draft.rosters[side];
          const name = franchiseNames[side].trim();
          return (
            <fieldset className="new-match-team" key={side}>
              <legend>
                <span className={`swatch team-${side}`} aria-hidden="true" /> {SIDE_LABELS[side]}{" "}
                lineup
              </legend>
              {name && <p className="lineup-franchise">{name}</p>}
              {roster.map((entry) => {
                const label = entryLabel(entry, roster);
                const field = (
                  <PlayerField
                    label={label}
                    value={entry.slot}
                    players={players}
                    otherSlots={rosterUsage(draft.rosters, { side, entryId: entry.id })}
                    forcedGender={entry.gender}
                    showValidation={showValidation && entryNeedsValidation(entry)}
                    rosterFetching={rosterFetching}
                    disabled={disabled}
                    onChange={(nextSlot) =>
                      onChangeDraft(updateRosterSlot(draft, side, entry.id, nextSlot))
                    }
                    onEditPlayer={onEditPlayer}
                  />
                );
                if (entry.role === "backup") {
                  return (
                    <div
                      className="new-match-player-slot lineup-backup-slot"
                      key={entry.id}
                      data-backup-entry={`${side}:${entry.id}`}
                    >
                      {field}
                      <button
                        type="button"
                        className="button lineup-backup-remove"
                        aria-label={`Remove ${label}`}
                        disabled={disabled}
                        onClick={() => handleRemoveBackup(side, entry.id)}
                      >
                        Remove
                      </button>
                    </div>
                  );
                }
                return (
                  <div className="new-match-player-slot" key={entry.id}>
                    {field}
                  </div>
                );
              })}
              <div className="lineup-backup-bar">
                <button
                  type="button"
                  className="button lineup-backup-add"
                  disabled={disabled}
                  onClick={() => handleAddBackup(side, "female")}
                >
                  + Backup woman
                </button>
                <button
                  type="button"
                  className="button lineup-backup-add"
                  disabled={disabled}
                  onClick={() => handleAddBackup(side, "male")}
                >
                  + Backup man
                </button>
              </div>
            </fieldset>
          );
        })}
      </div>

      <section className="franchise-games" aria-labelledby="franchise-games-heading">
        <div className="franchise-games-head">
          <div className="franchise-games-title">
            <h2 id="franchise-games-heading">Games</h2>
            <p className="franchise-games-hint">
              Drag Players onto seats, or drag between Game 3 and Game 4 to swap pairs.
            </p>
          </div>
          <button
            type="button"
            className="button"
            disabled={resetDisabled}
            onClick={handleResetGames}
          >
            Reset games
          </button>
        </div>

        <div className="franchise-pool">
          <div className="franchise-pool-columns">
            {SIDES.map((side) => {
              const roster = draft.rosters[side];
              const ready = [
                ...roster.filter((entry) => entry.gender === "female" && isEntryReady(entry)),
                ...roster.filter((entry) => entry.gender === "male" && isEntryReady(entry)),
              ];
              return (
                <fieldset
                  className={`franchise-pool-side team-${side}`}
                  key={side}
                  aria-label={`${SIDE_LABELS[side]} roster`}
                >
                  <div className="franchise-pool-head">
                    <span className={`swatch team-${side}`} aria-hidden="true" />
                    <span className="franchise-pool-name">{franchiseLabel(side)}</span>
                  </div>
                  {ready.length > 0 ? (
                    <div className="franchise-pool-chips">
                      {ready.map((entry) => {
                        const name = entryDisplayName(entry, players);
                        const assigned = entryAssignedPositions(
                          draft.games,
                          draft.includeFourth,
                          side,
                          entry.id,
                        );
                        const badge =
                          assigned.length > 0
                            ? assigned.map((pos) => `G${pos}`).join(" · ")
                            : "Bench";
                        const token: Extract<BoardToken, { kind: "roster" }> = {
                          kind: "roster",
                          side,
                          entryId: entry.id,
                        };
                        const isSelected =
                          effectiveSelected?.kind === "roster" &&
                          effectiveSelected.side === side &&
                          effectiveSelected.entryId === entry.id;
                        const isDragging =
                          activeDrag?.kind === "roster" &&
                          activeDrag.side === side &&
                          activeDrag.entryId === entry.id;
                        const chipEligible =
                          selectedSeatTarget !== null &&
                          activeDrag === null &&
                          canDropTokenOnSeat(token, selectedSeatTarget, draft);
                        const chipIneligible =
                          selectedSeatTarget !== null && activeDrag === null && !chipEligible;
                        const classes = [
                          "roster-chip",
                          isSelected && "is-selected",
                          isDragging && "is-dragging",
                          chipEligible && "is-eligible",
                          chipIneligible && "is-ineligible",
                        ]
                          .filter(Boolean)
                          .join(" ");
                        return (
                          <button
                            type="button"
                            key={entry.id}
                            className={classes}
                            draggable={!disabled}
                            disabled={disabled}
                            aria-pressed={isSelected}
                            title={`${name} · ${entryLabel(entry, roster)} · ${badge}`}
                            onClick={() => handleChipClick(token)}
                            onDragStart={(event) => handleDragStart(event, token, "copy")}
                            onDragEnd={handleDragEnd}
                          >
                            <span className="roster-chip-grip" aria-hidden="true">
                              ⋮⋮
                            </span>
                            <span
                              className={`gender-mark gender-${entry.gender === "female" ? "w" : "m"}`}
                              aria-hidden="true"
                            >
                              {genderSymbol(entry.gender)}
                            </span>
                            <span className="roster-chip-name">{name}</span>
                            <span
                              className={`roster-chip-games${assigned.length === 0 ? " is-bench" : ""}`}
                            >
                              {badge}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="franchise-pool-empty">
                      Enter Players in {SIDE_LABELS[side]} lineup above.
                    </p>
                  )}
                </fieldset>
              );
            })}
          </div>
          <output className={`franchise-board-status${activeGuidance ? " is-active" : ""}`}>
            {statusText || "\u00A0"}
          </output>
        </div>

        {FRANCHISE_POSITIONS.map((position) => {
          const optional = !REQUIRED_FRANCHISE_POSITIONS.includes(position);
          const included = !optional || draft.includeFourth;
          return (
            <fieldset
              className={`franchise-game${included ? "" : " is-excluded"}`}
              key={position}
              aria-label={`Game ${position}`}
              disabled={disabled}
            >
              <div className="franchise-game-head">
                <span className="franchise-game-label">{positionLabel(position)}</span>
                {optional && (
                  <label className="franchise-game-toggle">
                    <input
                      type="checkbox"
                      checked={draft.includeFourth}
                      disabled={disabled}
                      onChange={(event) =>
                        onChangeDraft({ ...draft, includeFourth: event.target.checked })
                      }
                    />
                    Include Game 4
                  </label>
                )}
              </div>
              {included ? (
                <div className="franchise-game-matchup">
                  {SIDES.map((side, sideIndex) => (
                    <Fragment key={side}>
                      {sideIndex === 1 && (
                        <span className="franchise-game-vs" aria-hidden="true">
                          vs
                        </span>
                      )}
                      <div className={`franchise-game-side team-${side}`}>
                        <div className="franchise-game-side-label">
                          <span className={`swatch team-${side}`} aria-hidden="true" />
                          <span>{franchiseNames[side].trim() || TEAM_LABELS[side]}</span>
                        </div>
                        <div className="franchise-game-seats">
                          {SEATS.map((seat) => {
                            const target: SeatAddress = { position, side, seat };
                            const gender = seatGender(position, seat);
                            const roleText = seatRoleLabel(position, seat);
                            const entryId = draft.games[position][side][seat];
                            const entry = entryId
                              ? draft.rosters[side].find((item) => item.id === entryId)
                              : undefined;
                            const filled = entry !== undefined && isEntryReady(entry);
                            const seatToken: Extract<BoardToken, { kind: "seat" }> | null = filled
                              ? { kind: "seat", position, side, seat, entryId: entry.id }
                              : null;
                            const isSelf =
                              (activeDrag?.kind === "seat" && sameSeat(activeDrag, target)) ||
                              (effectiveSelected !== null &&
                                effectiveSelected.kind !== "roster" &&
                                sameSeat(effectiveSelected, target));
                            const eligible =
                              activeToken !== null &&
                              !isSelf &&
                              canDropTokenOnSeat(activeToken, target, draft);
                            const ineligible = activeToken !== null && !isSelf && !eligible;
                            const isOver =
                              dragOver !== null && sameSeat(dragOver, target) && eligible;
                            const isDragging =
                              activeDrag?.kind === "seat" && sameSeat(activeDrag, target);
                            const isSelected =
                              effectiveSelected !== null &&
                              effectiveSelected.kind !== "roster" &&
                              sameSeat(effectiveSelected, target);
                            const isInvalid = showValidation && !filled;
                            const displayName = filled ? entryDisplayName(entry, players) : "";
                            const meta = filled ? entryMetaTag(entry, players) : null;
                            const seatAriaLabel = filled
                              ? `Game ${position} ${TEAM_LABELS[side]} ${roleText}: ${displayName}`
                              : `Game ${position} ${TEAM_LABELS[side]} ${roleText}: empty`;
                            const seatClasses = [
                              "game-seat",
                              !filled && "is-empty",
                              isInvalid && "is-invalid",
                              eligible && "is-eligible",
                              isOver && "is-over",
                              ineligible && "is-ineligible",
                              isSelected && "is-selected",
                              isDragging && "is-dragging",
                            ]
                              .filter(Boolean)
                              .join(" ");

                            return (
                              <div
                                className={seatClasses}
                                key={seat}
                                onDragOver={(event) => handleSeatDragOver(event, target)}
                                onDragLeave={(event) => handleSeatDragLeave(event, target)}
                                onDrop={(event) => handleSeatDrop(event, target)}
                              >
                                <button
                                  type="button"
                                  className="game-seat-tile"
                                  draggable={!disabled && filled}
                                  disabled={disabled}
                                  aria-pressed={isSelected}
                                  aria-label={seatAriaLabel}
                                  onClick={() => handleSeatClick(target, seatToken)}
                                  onDragStart={(event) => {
                                    if (!seatToken) return;
                                    handleDragStart(
                                      event,
                                      seatToken,
                                      position === 3 || position === 4 ? "copyMove" : "copy",
                                    );
                                  }}
                                  onDragEnd={handleDragEnd}
                                >
                                  {filled ? (
                                    <>
                                      <span className="game-seat-grip" aria-hidden="true">
                                        ⋮⋮
                                      </span>
                                      <span
                                        className={`gender-mark gender-${gender === "female" ? "w" : "m"}`}
                                        aria-hidden="true"
                                      >
                                        {genderSymbol(gender)}
                                      </span>
                                      <span className="game-seat-name">{displayName}</span>
                                      {meta && (
                                        <span
                                          className={
                                            meta.isNew ? "player-new-badge" : "player-hand-tag"
                                          }
                                        >
                                          {meta.text}
                                        </span>
                                      )}
                                    </>
                                  ) : (
                                    <>
                                      <span
                                        className={`gender-mark gender-${gender === "female" ? "w" : "m"}`}
                                        aria-hidden="true"
                                      >
                                        {genderSymbol(gender)}
                                      </span>
                                      <span className="game-seat-placeholder">
                                        Drop {genderWord(gender)}
                                      </span>
                                    </>
                                  )}
                                </button>
                                {filled && (
                                  <button
                                    type="button"
                                    className="player-icon-button game-seat-clear"
                                    aria-label={`Clear Game ${position} ${TEAM_LABELS[side]} ${roleText}`}
                                    title={`Clear ${roleText}`}
                                    disabled={disabled}
                                    onClick={() => handleClearSeat(target)}
                                  >
                                    ×
                                  </button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </Fragment>
                  ))}
                </div>
              ) : (
                <p className="franchise-game-excluded">
                  Not set up. Game 4 is not played when one Franchise wins Games 1-3.
                </p>
              )}
            </fieldset>
          );
        })}
      </section>
    </>
  );
}
