import type { KeyboardEvent } from "react";

// Workspace shortcuts would otherwise consume native Enter and Space activation.
export function keepButtonKeysLocal(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.key === "Enter" || event.key === " ") event.stopPropagation();
}
