import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import type { Score } from "../api/client";
import { parseScore } from "../lib/rallyLog";
import { type ScoreCandidate, sameScore } from "../lib/sideout";

/** What the operator has typed into the three slots: serving, receiving, server number. */
export type ScoreSlots = readonly [string, string, string];

export const EMPTY_SLOTS: ScoreSlots = ["", "", ""];

const SLOT_LABELS = ["Serving score", "Receiving score", "Server number"] as const;

const CANDIDATE_CHIPS: Record<ScoreCandidate["outcome"], { label: string; key?: string }> = {
  opening: { label: "Opening", key: "O" },
  point: { label: "Point", key: "P" },
  second_server: { label: "Second server", key: "S" },
  side_out: { label: "Side out", key: "X" },
};

const NEXT_SLOT_KEYS = new Set([" ", "-", "–", "ArrowRight"]);

function format(score: Score): string {
  return `${score.serving}-${score.receiving}-${score.server_number}`;
}

/** The slots as one score, or null until all three are filled. */
export function slotsScore(slots: ScoreSlots): Score | null {
  return slots.every((slot) => slot !== "") ? parseScore(slots.join("-")) : null;
}

/** The note for a Score called that isn't one of the legal candidates. */
export function illegalScoreNote(previous: Score | null): string {
  return previous === null
    ? "Not the Game-opening 0-0-2"
    : `Not a legal next score after ${format(previous)}`;
}

/** The note for a saved `score` that matches none of the `candidates`, else null. */
export function savedScoreNote(
  candidates: readonly ScoreCandidate[],
  previous: Score | null,
  score: Score | null,
): string | null {
  if (score === null || candidates.length === 0) return null;
  return candidates.some((c) => sameScore(c.score, score)) ? null : illegalScoreNote(previous);
}

/** The slots as text, `?` for an empty one (e.g. `4-?-1`). */
export function formatSlots(slots: ScoreSlots): string {
  return slots.map((slot) => slot || "?").join("-");
}

/**
 * The Score called editor: chips for the legal next scores (`P`, `S`, `X`, or `O` for the
 * Game-opening 0-0-2) above three slots. Digits fill the slots and move on as soon as no two-digit
 * score is reachable; `Enter` with empty slots accepts the current score (shown as the
 * placeholders), recording it as Observed.
 */
export function ScorePicker({
  candidates,
  current,
  previous,
  initial,
  onSave,
  onInvalid,
  onDiscardDraft,
  onCancel,
  onClose,
  onTab,
}: {
  candidates: readonly ScoreCandidate[];
  /** The Rally's score now, accepted by `Enter` with empty slots. */
  current: Score | null;
  /** The previous Rally's score in this Game; it bounds which two-digit scores are reachable. */
  previous: Score | null;
  initial: ScoreSlots;
  onSave: (score: Score) => void;
  onInvalid: (slots: ScoreSlots) => void;
  /** Leaving with every slot empty: forget any invalid draft this picker reopened with. */
  onDiscardDraft: () => void;
  onCancel: () => void;
  onClose: (restoreFocus: boolean) => void;
  onTab: (event: KeyboardEvent<HTMLInputElement>, save: () => boolean) => void;
}) {
  const [slots, setSlots] = useState<ScoreSlots>(initial);
  const [invalid, setInvalid] = useState(false);
  const [active, setActive] = useState(0);
  const inputs = useRef<(HTMLInputElement | null)[]>([]);
  const group = useRef<HTMLFieldSetElement>(null);
  // A slot's first digit after it gains focus replaces what was there, as in any inline editor.
  const fresh = useRef(true);
  // Set when a slot moved on by itself, so a habitual separator right after doesn't skip a slot.
  const autoAdvanced = useRef(false);
  const finished = useRef(false);
  const accept = current ?? (candidates.length === 1 ? candidates[0]!.score : null);

  const focusSlot = (index: number) => {
    const input = inputs.current[index];
    if (!input) return;
    fresh.current = true;
    input.focus();
    input.select();
  };
  const firstSlot = useRef(
    Math.max(
      0,
      initial.findIndex((slot) => slot === ""),
    ),
  );
  useEffect(() => {
    // Focus once when the picker opens: the first empty slot of a reopened draft, else the first.
    const input = inputs.current[firstSlot.current];
    input?.focus();
    input?.select();
  }, []);

  const finish = (score: Score) => {
    finished.current = true;
    onSave(score);
  };
  /** Saves complete slots; true when there was nothing to save or it saved, false if invalid. */
  const save = (from: ScoreSlots = slots) => {
    if (finished.current) return false;
    if (from.every((slot) => slot === "")) {
      finished.current = true;
      onDiscardDraft();
      return true;
    }
    const score = slotsScore(from);
    if (score === null) {
      setInvalid(true);
      onInvalid(from);
      return false;
    }
    finish(score);
    return true;
  };
  const commit = (from: ScoreSlots) => {
    if (save(from)) {
      onClose(true);
      return;
    }
    const firstEmpty = from.findIndex((slot) => slot === "");
    if (firstEmpty !== -1) focusSlot(firstEmpty);
  };
  const update = (index: number, value: string) => {
    const next = slots.map((slot, i) => (i === index ? value : slot)) as unknown as ScoreSlots;
    setSlots(next);
    setInvalid(false);
    return next;
  };
  /** Whether a one-digit slot could still become a reachable two-digit score. */
  const mayGrow = (value: string) => {
    // With no previous score, any score is possible: always wait for a second digit.
    if (previous === null) return true;
    const maxReachable = Math.max(previous.serving, previous.receiving) + 1;
    return value !== "0" && Number(value) * 10 <= maxReachable;
  };
  /** Puts a score slot's new digits in place, then moves on once the slot is complete. */
  const fill = (index: 0 | 1, digits: string) => {
    fresh.current = false;
    const value = digits.slice(0, 2);
    update(index, value);
    if (value.length === 2 || !mayGrow(value)) {
      focusSlot(index + 1);
      autoAdvanced.current = true;
    }
  };
  /** The server number is exactly `1` or `2`, and filling it saves. */
  const fillServer = (value: string) => {
    fresh.current = false;
    if (value === "1" || value === "2") commit(update(2, value));
  };
  const typeDigit = (index: number, digit: string) => {
    if (index === 2) {
      fillServer(digit);
      return;
    }
    const slot = slots[index]!;
    fill(index as 0 | 1, fresh.current || slot.length >= 2 ? digit : slot + digit);
  };

  const onKeyDown = (index: number, event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    const { key } = event;
    const justAdvanced = autoAdvanced.current;
    autoAdvanced.current = false;
    if (key === "Tab") {
      onTab(event, () => save());
      return;
    }
    if (key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      finished.current = true;
      onCancel();
      return;
    }
    if (key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      if (slots.some((slot) => slot !== "")) commit(slots);
      else if (accept !== null) {
        finish(accept);
        onClose(true);
      } else {
        finished.current = true;
        onCancel();
      }
      return;
    }
    if (/^[a-z]$/i.test(key)) {
      event.preventDefault();
      const chip = candidates.find((c) => CANDIDATE_CHIPS[c.outcome].key === key.toUpperCase());
      if (chip) {
        finish(chip.score);
        onClose(true);
      }
      return;
    }
    if (/^\d$/.test(key)) {
      event.preventDefault();
      typeDigit(index, key);
      return;
    }
    if (NEXT_SLOT_KEYS.has(key) || (key === "ArrowLeft" && index > 0)) {
      event.preventDefault();
      // `4-2-1` typed with dashes: the slot already moved on after the 4, so the dash does nothing.
      if (justAdvanced && key !== "ArrowRight" && slots[index] === "") return;
      focusSlot(key === "ArrowLeft" ? index - 1 : Math.min(index + 1, 2));
      return;
    }
    if (key === "Backspace" && slots[index] === "" && index > 0) {
      event.preventDefault();
      focusSlot(index - 1);
    }
  };

  // Text that arrives without a digit keydown (paste, IME, on-screen keyboards): a whole score
  // fills every slot; inserted digits move on like typed ones; deletions just shorten the slot.
  const onChange = (index: number, value: string) => {
    const pasted = parseScore(value);
    if (pasted) {
      const next: ScoreSlots = [
        String(pasted.serving),
        String(pasted.receiving),
        String(pasted.server_number),
      ];
      setSlots(next);
      setInvalid(false);
      focusSlot(2);
      return;
    }
    if (index === 2) {
      // Only an exact 1 or 2: pasting `12` must not record server 2.
      const server = value.trim();
      if (server === "") update(2, "");
      else fillServer(server);
      return;
    }
    const digits = value.replace(/\D/g, "");
    const slot = slots[index]!;
    if (digits !== "" && !slot.startsWith(digits)) fill(index as 0 | 1, digits);
    else update(index, digits);
  };

  // Warn once the slots already left behind match no candidate, before the server number saves.
  const typed = slotsScore(slots);
  const settled = slots.map((slot, i) => slot !== "" && (i < active || typed !== null));
  const illegal =
    candidates.length > 0 &&
    settled.some(Boolean) &&
    !candidates.some(({ score }) =>
      [score.serving, score.receiving, score.server_number].every(
        (value, i) => !settled[i] || Number(slots[i]) === value,
      ),
    );
  const placeholders = accept === null ? ["", "", ""] : format(accept).split("-");
  // Leaving the picker (not moving between its slots) saves, like any inline editor.
  const onBlur = (relatedTarget: EventTarget | null) => {
    if (relatedTarget instanceof Node && group.current?.contains(relatedTarget)) return;
    if (save() || !finished.current) onClose(false);
  };

  return (
    <fieldset ref={group} className="score-picker" aria-label="Score called">
      {candidates.length > 0 && (
        <span className="score-chips">
          {candidates.map((candidate) => {
            const { label, key } = CANDIDATE_CHIPS[candidate.outcome];
            const isCurrent = current !== null && sameScore(candidate.score, current);
            return (
              <button
                key={candidate.outcome}
                type="button"
                tabIndex={-1}
                aria-keyshortcuts={key}
                className={`choice-chip score-chip${isCurrent ? " current" : ""}`}
                // Keep focus in the slots so choosing a chip doesn't first save them on blur.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  if (finished.current) return;
                  finish(candidate.score);
                  onClose(true);
                }}
              >
                <span className="chip-label">
                  {format(candidate.score)} · {label}
                </span>
                {key && <kbd>{key}</kbd>}
              </button>
            );
          })}
        </span>
      )}
      <span className="score-slots">
        {SLOT_LABELS.map((label, index) => (
          <span key={label} className="score-slot-wrap">
            {index > 0 && <span className="score-sep">-</span>}
            <input
              ref={(input) => {
                inputs.current[index] = input;
              }}
              className={`rally-score-editor score-slot${index === 2 ? " server" : ""}`}
              aria-label={label}
              aria-invalid={invalid && slots[index] === ""}
              inputMode="numeric"
              autoComplete="off"
              placeholder={placeholders[index]}
              value={slots[index]}
              onFocus={() => {
                fresh.current = true;
                setActive(index);
              }}
              onKeyDown={(event) => onKeyDown(index, event)}
              onBlur={(event) => onBlur(event.relatedTarget)}
              onChange={(event) => onChange(index, event.target.value)}
            />
          </span>
        ))}
      </span>
      {illegal && <output className="score-note">{illegalScoreNote(previous)}</output>}
    </fieldset>
  );
}
