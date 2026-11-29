import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export interface HelpTipProps {
  /** Accessible label for the ? trigger button (and fallback label for the popover). */
  label: string;
  /** Optional heading shown at the top of the popover. */
  title?: string;
  /** Popover body content. */
  children: ReactNode;
}

const VIEWPORT_MARGIN = 6;
const TRIGGER_GAP = 6;

/** A small ? icon button that opens a glossary/help popover clamped to the viewport. */
export function HelpTip({ label, title, children }: HelpTipProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDialogElement>(null);
  const popoverId = useId();
  const titleId = useId();

  useLayoutEffect(() => {
    if (!open) return;
    const position = () => {
      const trigger = triggerRef.current;
      const popover = popoverRef.current;
      if (!trigger || !popover) return;
      const anchor = trigger.getBoundingClientRect();
      const box = popover.getBoundingClientRect();
      const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - box.width - VIEWPORT_MARGIN);
      const left = Math.max(VIEWPORT_MARGIN, Math.min(anchor.left, maxLeft));

      const belowTop = anchor.bottom + TRIGGER_GAP;
      const aboveTop = anchor.top - TRIGGER_GAP - box.height;
      let top: number;
      if (belowTop + box.height <= window.innerHeight - VIEWPORT_MARGIN) {
        top = belowTop;
      } else if (aboveTop >= VIEWPORT_MARGIN) {
        top = aboveTop;
      } else {
        const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - box.height - VIEWPORT_MARGIN);
        top = Math.max(VIEWPORT_MARGIN, Math.min(belowTop, maxTop));
      }
      popover.style.left = `${left}px`;
      popover.style.top = `${top}px`;
    };
    position();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    return () => {
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    };
    const onOutside = (event: Event) => {
      if (!(event.target instanceof Node)) return;
      if (popoverRef.current?.contains(event.target)) return;
      if (triggerRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerdown", onOutside, true);
    window.addEventListener("click", onOutside, true);
    window.addEventListener("focusin", onOutside, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerdown", onOutside, true);
      window.removeEventListener("click", onOutside, true);
      window.removeEventListener("focusin", onOutside, true);
    };
  }, [open]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="help-tip-btn"
        aria-label={label}
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-haspopup="dialog"
        onClick={(event) => {
          event.stopPropagation();
          setOpen((was) => !was);
        }}
      >
        <span aria-hidden="true">?</span>
      </button>
      {open &&
        createPortal(
          <div role="presentation" onClick={(event) => event.stopPropagation()}>
            <dialog
              ref={popoverRef}
              open
              id={popoverId}
              className="help-tip-popover"
              aria-labelledby={title ? titleId : undefined}
              aria-label={title ? undefined : label}
              tabIndex={-1}
            >
              {title && (
                <div id={titleId} className="help-tip-title">
                  {title}
                </div>
              )}
              <div className="help-tip-body">{children}</div>
            </dialog>
          </div>,
          document.body,
        )}
    </>
  );
}
