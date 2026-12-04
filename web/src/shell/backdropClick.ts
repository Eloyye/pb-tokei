import { type MouseEvent, type PointerEvent, useRef } from "react";

/**
 * Handlers for a modal <dialog> that call `onBackdrop` only when a press both starts and ends on
 * its backdrop, so a drag out of the card does not count. Presses on the backdrop target the
 * <dialog> itself; the card's content covers the rest of it.
 */
export function useBackdropClick(onBackdrop: () => void) {
  const pressedBackdrop = useRef(false);
  return {
    onPointerDown: (event: PointerEvent<HTMLDialogElement>) => {
      pressedBackdrop.current = event.target === event.currentTarget;
    },
    onClick: (event: MouseEvent<HTMLDialogElement>) => {
      const releasedOnBackdrop = event.target === event.currentTarget;
      if (pressedBackdrop.current && releasedOnBackdrop) onBackdrop();
      pressedBackdrop.current = false;
    },
  };
}
