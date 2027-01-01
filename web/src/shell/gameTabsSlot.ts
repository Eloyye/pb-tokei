import { createContext, useContext } from "react";

/**
 * Where the top bar shows G1–G4 while a workspace is open. The workspace draws them itself: they
 * follow the playhead and move it, and both live there.
 */
export const GameTabsSlotContext = createContext<HTMLElement | null>(null);

export function useGameTabsSlot(): HTMLElement | null {
  return useContext(GameTabsSlotContext);
}
