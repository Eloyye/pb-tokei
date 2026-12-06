import { useEffect, useState } from "react";
import { isTextEntry } from "../lib/keymap";

/**
 * Whether `key` (a lowercase `KeyboardEvent.key`) is held down, with no modifier and not while
 * typing. Releasing it, or the window losing focus (a key released in another window never
 * reaches this one), ends the hold.
 */
export function useHeldKey(key: string): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey ||
        isTextEntry(event.target) ||
        event.key.toLowerCase() !== key
      ) {
        return;
      }
      event.preventDefault();
      setHeld(true);
    };
    const up = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === key) setHeld(false);
    };
    const release = () => setHeld(false);
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", release);
    };
  }, [key]);
  return held;
}
