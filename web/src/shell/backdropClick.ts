import { type PointerEvent, useRef } from "react";

const onDialog = (event: PointerEvent<HTMLDialogElement>) => event.target === event.currentTarget;

/**
 * Handlers for a modal <dialog> that call `onBackdrop` only when a press both starts and ends on
 * its backdrop. Presses on the backdrop target the <dialog> itself; the card's content covers the
 * rest of it. The release is checked on its own because a press that crosses between the card and
 * the backdrop clicks their common ancestor, the <dialog>.
 */
export function useBackdropClick(onBackdrop: () => void) {
  const pressedBackdrop = useRef(false);
  const releasedBackdrop = useRef(false);
  return {
    onPointerDown: (event: PointerEvent<HTMLDialogElement>) => {
      pressedBackdrop.current = onDialog(event);
      releasedBackdrop.current = false;
    },
    onPointerUp: (event: PointerEvent<HTMLDialogElement>) => {
      releasedBackdrop.current = onDialog(event);
    },
    onClick: () => {
      if (pressedBackdrop.current && releasedBackdrop.current) onBackdrop();
      pressedBackdrop.current = false;
      releasedBackdrop.current = false;
    },
  };
}
