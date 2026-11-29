// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HelpTip } from "./HelpTip";

afterEach(() => {
  cleanup();
});

describe("HelpTip", () => {
  it("toggles a popover on click, stays open on inside clicks, and closes on Esc or outside click", () => {
    const onParentClick = vi.fn<() => void>();
    const onWindowKeyDown = vi.fn<(event: KeyboardEvent) => void>();
    window.addEventListener("keydown", onWindowKeyDown);
    try {
      render(
        <div>
          <button type="button" onClick={onParentClick}>
            Outside
          </button>
          <HelpTip label="Term help" title="Term">
            <p>Definition text.</p>
          </HelpTip>
        </div>,
      );

      const trigger = screen.getByRole("button", { name: "Term help" });
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(trigger.getAttribute("aria-controls")).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();

      // Open on click.
      fireEvent.click(trigger);
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      const dialog = screen.getByRole("dialog", { name: "Term" });
      expect(trigger.getAttribute("aria-controls")).toBe(dialog.id);
      expect(dialog.textContent).toContain("Definition text.");

      // Clicking inside the popover keeps it open.
      fireEvent.pointerDown(dialog);
      fireEvent.click(dialog);
      expect(screen.getByRole("dialog", { name: "Term" })).toBeTruthy();

      // Pressing Esc closes the popover, returns focus to the trigger, and stops propagation.
      dialog.focus();
      expect(document.activeElement).toBe(dialog);
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(trigger);
      expect(onWindowKeyDown).not.toHaveBeenCalled();

      // Re-open, then close with a second click on the trigger button.
      fireEvent.click(trigger);
      expect(screen.getByRole("dialog", { name: "Term" })).toBeTruthy();
      fireEvent.pointerDown(trigger);
      fireEvent.click(trigger);
      expect(screen.queryByRole("dialog")).toBeNull();

      // Re-open, then close via an outside click and return focus to the trigger.
      fireEvent.click(trigger);
      const reopened = screen.getByRole("dialog", { name: "Term" });
      reopened.focus();
      const outside = screen.getByRole("button", { name: "Outside" });
      fireEvent.pointerDown(outside);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(trigger);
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
});
