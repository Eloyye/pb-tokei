import { useState } from "react";

function readSessionFoldState<K extends string>(
  storageKey: string,
  defaults: Readonly<Record<K, boolean>>,
): Record<K, boolean> {
  const out: Record<K, boolean> = { ...defaults };
  try {
    const raw = window.sessionStorage.getItem(storageKey);
    if (raw === null) return out;
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return out;
    const record = parsed as Record<string, unknown>;
    for (const id of Object.keys(defaults) as K[]) {
      if (typeof record[id] === "boolean") out[id] = record[id];
    }
  } catch {
    // Ignore storage or JSON errors; fall back to defaults.
  }
  return out;
}

function writeSessionFoldState<K extends string>(
  storageKey: string,
  state: Readonly<Record<K, boolean>>,
): void {
  try {
    window.sessionStorage.setItem(storageKey, JSON.stringify(state));
  } catch {
    // Ignore storage quota or privacy-mode errors; in-memory state still updates.
  }
}

/**
 * Remembers card open/closed state in `sessionStorage` for the current browser session rather than
 * persisting it in per-browser Settings (`localStorage`), so folded cards reset cleanly on a new
 * session.
 */
export function useSessionFoldState<K extends string>(
  storageKey: string,
  defaults: Readonly<Record<K, boolean>>,
): readonly [Readonly<Record<K, boolean>>, (id: K, open: boolean) => void] {
  const [openState, setOpenState] = useState<Record<K, boolean>>(() =>
    readSessionFoldState(storageKey, defaults),
  );

  const setOpen = (id: K, open: boolean) => {
    if (openState[id] === open) return;
    const next = { ...openState, [id]: open };
    setOpenState(next);
    writeSessionFoldState(storageKey, next);
  };

  return [openState, setOpen] as const;
}
