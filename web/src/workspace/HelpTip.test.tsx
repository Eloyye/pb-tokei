// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HelpTip } from "./HelpTip";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("HelpTip", () => {
  it("toggles on click without bubbling, stays open on inside clicks, and closes on Esc or outside dismiss", () => {
    const onParentClick = vi.fn<() => void>();
    const onWindowKeyDown = vi.fn<(event: KeyboardEvent) => void>();
    window.addEventListener("keydown", onWindowKeyDown);
    try {
      render(
        <div>
          <button type="button">Outside</button>
          <div role="presentation" onClick={onParentClick}>
            <HelpTip label="Term help" title="Term">
              <p>Definition text.</p>
            </HelpTip>
          </div>
        </div>,
      );

      const trigger = screen.getByRole("button", { name: "Term help" });
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(trigger.getAttribute("aria-controls")).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();

      // Open on click without triggering the parent click handler.
      fireEvent.click(trigger);
      expect(onParentClick).not.toHaveBeenCalled();
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      const dialog = screen.getByRole("dialog", { name: "Term" });
      expect(trigger.getAttribute("aria-controls")).toBe(dialog.id);
      expect(dialog.textContent).toContain("Definition text.");

      // Clicking inside the popover keeps it open.
      fireEvent.pointerDown(dialog);
      fireEvent.click(dialog);
      expect(screen.getByRole("dialog", { name: "Term" })).toBeTruthy();

      // Pressing Esc on the focused dialog closes the popover, returns focus to the trigger,
      // and stops propagation before reaching window bubble listeners.
      dialog.focus();
      expect(document.activeElement).toBe(dialog);
      fireEvent.keyDown(dialog, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(trigger);
      expect(onWindowKeyDown).not.toHaveBeenCalled();

      // Negative control: with the popover closed, Esc on the trigger reaches the window listener.
      fireEvent.keyDown(trigger, { key: "Escape" });
      expect(onWindowKeyDown).toHaveBeenCalledTimes(1);

      // Re-open, then close with a second click on the trigger button.
      fireEvent.click(trigger);
      expect(screen.getByRole("dialog", { name: "Term" })).toBeTruthy();
      fireEvent.pointerDown(trigger);
      fireEvent.click(trigger);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(onParentClick).not.toHaveBeenCalled();

      // Re-open, then close via an outside click without stealing focus back to the trigger.
      fireEvent.click(trigger);
      const outside = screen.getByRole("button", { name: "Outside" });
      outside.focus();
      fireEvent.pointerDown(outside);
      fireEvent.click(outside);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(outside);

      // Re-open, then close when focus moves outside (e.g. Tabbing away).
      fireEvent.click(trigger);
      expect(screen.getByRole("dialog", { name: "Term" })).toBeTruthy();
      fireEvent.focusIn(outside);
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally {
      window.removeEventListener("keydown", onWindowKeyDown);
    }
  });

  it("uses label as the popover accessible name when title is omitted", () => {
    render(
      <HelpTip label="Glossary help">
        <p>Plain definition.</p>
      </HelpTip>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Glossary help" }));
    const dialog = screen.getByRole("dialog", { name: "Glossary help" });
    expect(dialog.textContent).toBe("Plain definition.");
  });

  it("positions below the trigger, clamps to viewport edges, flips above, and repositions on resize/scroll", () => {
    const origWidth = window.innerWidth;
    const origHeight = window.innerHeight;
    Object.defineProperty(window, "innerWidth", { value: 800, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 600, configurable: true });
    try {
      let anchorRect = DOMRect.fromRect({ x: 100, y: 100, width: 14, height: 14 });
      let boxRect = DOMRect.fromRect({ x: 0, y: 0, width: 280, height: 100 });
      vi.spyOn(HTMLButtonElement.prototype, "getBoundingClientRect").mockImplementation(
        () => anchorRect,
      );
      vi.spyOn(HTMLDialogElement.prototype, "getBoundingClientRect").mockImplementation(
        () => boxRect,
      );

      render(
        <HelpTip label="Pos help" title="Pos">
          <p>Body</p>
        </HelpTip>,
      );
      const trigger = screen.getByRole("button", { name: "Pos help" });

      // Default: placed below the trigger (top = 114 + 6 = 120, left = 100).
      fireEvent.click(trigger);
      const dialog = screen.getByRole("dialog", { name: "Pos" });
      expect(dialog.style.left).toBe("100px");
      expect(dialog.style.top).toBe("120px");

      // Right-edge clamp on resize: anchor.left = 790 -> maxLeft = 800 - 280 - 6 = 514.
      anchorRect = DOMRect.fromRect({ x: 790, y: 100, width: 14, height: 14 });
      fireEvent(window, new Event("resize"));
      expect(dialog.style.left).toBe("514px");
      expect(dialog.style.top).toBe("120px");

      // Left-edge clamp and flip above on scroll: anchor near left & bottom edges.
      // anchor.top = 560, belowTop = 580 (+ 100 > 594), aboveTop = 560 - 6 - 100 = 454.
      anchorRect = DOMRect.fromRect({ x: -10, y: 560, width: 14, height: 14 });
      fireEvent(window, new Event("scroll"));
      expect(dialog.style.left).toBe("6px");
      expect(dialog.style.top).toBe("454px");

      // Fallback clamp when neither below nor above fits: tall box (550px) in 600px viewport.
      // maxTop = 600 - 550 - 6 = 44.
      anchorRect = DOMRect.fromRect({ x: 100, y: 300, width: 14, height: 14 });
      boxRect = DOMRect.fromRect({ x: 0, y: 0, width: 280, height: 550 });
      fireEvent(window, new Event("resize"));
      expect(dialog.style.left).toBe("100px");
      expect(dialog.style.top).toBe("44px");
    } finally {
      Object.defineProperty(window, "innerWidth", { value: origWidth, configurable: true });
      Object.defineProperty(window, "innerHeight", { value: origHeight, configurable: true });
    }
  });
});
