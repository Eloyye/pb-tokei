import type { CreateMatchIn, Gender } from "../api/client";
import type { PlayerSlotState } from "./PlayerField";
import {
  checkNewPlayerDraft,
  findStagedPlayer,
  normalizeName,
  type OtherSlotUsage,
  type RosterPlayerOption,
  type StagedNewPlayer,
} from "./playerMatching";

export type PlayerChoice = CreateMatchIn["team_a"][number];

/** Which Players the other slots of a form already hold, each named by its slot's label. */
export function otherSlotUsage(
  entries: readonly { slot: PlayerSlotState; label: string }[],
): OtherSlotUsage {
  const existingIds = new Map<string, string>();
  const stagedNew: StagedNewPlayer[] = [];
  for (const { slot, label } of entries) {
    if (slot.kind === "existing") {
      existingIds.set(slot.id, label);
    } else if (slot.kind === "new") {
      const trimmed = slot.name.trim();
      if (trimmed) {
        stagedNew.push({
          name: trimmed,
          normalizedName: normalizeName(trimmed),
          handedness: slot.handedness,
          gender: slot.gender,
          slotLabel: label,
        });
      }
    }
  }
  return { existingIds, stagedNew };
}

export function isSlotInUse(slot: PlayerSlotState, usage: OtherSlotUsage): boolean {
  if (slot.kind === "existing") return usage.existingIds.has(slot.id);
  if (slot.kind === "new" && slot.name.trim()) {
    return findStagedPlayer(usage, normalizeName(slot.name)) !== undefined;
  }
  return false;
}

/** The gender a slot will be saved with: a known gender wins over the one its seat requires. */
export function effectiveSlotGender(
  slot: PlayerSlotState,
  players: readonly RosterPlayerOption[],
  forcedGender: Gender | null,
): Gender | "" {
  if (slot.kind === "existing") {
    const known = players.find((player) => player.id === slot.id);
    if (!known) return "";
    return known.gender ?? forcedGender ?? slot.backfillGender ?? "";
  }
  if (slot.kind === "new") return forcedGender ?? slot.gender;
  return "";
}

export function slotToPayload(
  slot: PlayerSlotState,
  players: readonly RosterPlayerOption[],
  forcedGender: Gender | null,
): PlayerChoice | null {
  if (slot.kind === "existing") {
    const known = players.find((player) => player.id === slot.id);
    if (!known) return null;
    if (known.gender !== null) return slot.id;
    const backfill = forcedGender ?? slot.backfillGender ?? "";
    return backfill ? { id: slot.id, gender: backfill } : null;
  }
  const gender = forcedGender ?? (slot.kind === "new" ? slot.gender : "");
  if (slot.kind === "new" && slot.name.trim() && slot.handedness && gender) {
    return { name: slot.name.trim(), handedness: slot.handedness, gender };
  }
  return null;
}

/** Why a slot can't be submitted yet, or null when it is ready. */
export function slotProblem(
  slot: PlayerSlotState,
  {
    players,
    others,
    gender,
    missing,
    duplicate = "A Player can't appear twice in a Match.",
  }: {
    players: readonly RosterPlayerOption[];
    others: OtherSlotUsage;
    /** The slot's effective gender. */
    gender: Gender | "";
    /** The message for a slot with nothing chosen. */
    missing: string;
    /** The message for a Player another slot already holds. */
    duplicate?: string;
  },
): string | null {
  if (slot.kind === "searching") {
    return slot.query.trim()
      ? "Pick an existing Player or choose + Create for each Player."
      : missing;
  }
  if (slot.kind === "existing") {
    if (!players.some((player) => player.id === slot.id)) {
      return "Clear any Player that is no longer in this Rally Log.";
    }
    if (isSlotInUse(slot, others)) return duplicate;
    if (!gender) return "Choose gender for each Player.";
    return null;
  }
  const check = checkNewPlayerDraft(slot.name, players, others);
  if (check.kind === "empty") return "Enter a name for each new Player.";
  if (check.kind === "existing-collision") {
    return "Use the existing Player or choose a different name.";
  }
  if (check.kind === "staged-collision") return duplicate;
  if (check.kind === "near-matches" && !slot.confirmedNearMatch) {
    return "Confirm Create anyway or use the existing Player.";
  }
  if (!slot.handedness) return "Choose handedness for each new Player.";
  if (!gender) return "Choose gender for each Player.";
  return null;
}
