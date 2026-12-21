// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Fold } from "./Fold";

afterEach(cleanup);

const stylesCss = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), "../styles.css"),
  "utf8",
);

describe("Fold", () => {
  it("toggles open and shut in uncontrolled disclosure mode, removing closed content from the tab order", () => {
    const onOpenChange = vi.fn<(open: boolean) => void>();
    render(
      <Fold label="3 items tracked" onOpenChange={onOpenChange}>
        <button type="button">Inspect item</button>
      </Fold>,
    );

    const toggle = screen.getByRole("button", { name: /3 items tracked/ });
    const panelId = toggle.getAttribute("aria-controls");
    expect(panelId).toBeTruthy();
    const panel = document.getElementById(panelId!);
    expect(panel).toBeTruthy();

    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toBe("3 items trackedShow");
    expect(panel?.getAttribute("aria-hidden")).toBe("true");
    expect(panel?.hasAttribute("inert")).toBe(true);
    expect(screen.queryByRole("button", { name: "Inspect item" })).toBeNull();

    fireEvent.click(toggle);
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toBe("3 items trackedHide");
    expect(panel?.getAttribute("aria-hidden")).toBe("false");
    expect(panel?.hasAttribute("inert")).toBe(false);
    expect(screen.getByRole("button", { name: "Inspect item" })).toBeTruthy();

    fireEvent.click(toggle);
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toBe("3 items trackedShow");
    expect(panel?.getAttribute("aria-hidden")).toBe("true");
    expect(panel?.hasAttribute("inert")).toBe(true);
    expect(screen.queryByRole("button", { name: "Inspect item" })).toBeNull();
  });

  it("supports defaultOpen, leading content, custom toggle labels, and explicit panel id", () => {
    render(
      <Fold
        id="details-fold"
        label="Details"
        leading={<span aria-hidden="true">*</span>}
        defaultOpen
        showLabel="Expand"
        hideLabel="Collapse"
      >
        <button type="button">Inner action</button>
      </Fold>,
    );

    const toggle = screen.getByRole("button", { name: /Details/ });
    expect(toggle.getAttribute("aria-controls")).toBe("details-fold");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toContain("Collapse");
    expect(screen.getByRole("button", { name: "Inner action" })).toBeTruthy();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("Expand");
    expect(screen.queryByRole("button", { name: "Inner action" })).toBeNull();
  });

  it("defers state updates to the caller in controlled disclosure mode", () => {
    render(<ControlledFold />);
    const toggle = screen.getByRole("button", { name: /Archived/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: "Restore" })).toBeTruthy();
  });

  it("hides and restores content in panel-only mode without rendering a disclosure bar", () => {
    const { rerender } = render(
      <Fold open={false} id="card-body">
        <button type="button">Nested action</button>
      </Fold>,
    );

    expect(screen.queryByRole("button")).toBeNull();
    const panel = document.getElementById("card-body");
    expect(panel?.getAttribute("aria-hidden")).toBe("true");
    expect(panel?.hasAttribute("inert")).toBe(true);

    rerender(
      <Fold open id="card-body">
        <button type="button">Nested action</button>
      </Fold>,
    );

    expect(panel?.getAttribute("aria-hidden")).toBe("false");
    expect(panel?.hasAttribute("inert")).toBe(false);
    expect(screen.getByRole("button", { name: "Nested action" })).toBeTruthy();
  });
});

describe("shared card, fold, split action, and status mark styles", () => {
  it("defines :root tokens for card radius, card spacing, and fold duration", () => {
    const rootBlock = /:root\s*\{([^}]*)\}/.exec(stylesCss)?.[1] ?? "";
    for (const token of [
      "--card-radius",
      "--card-gap",
      "--card-pad-x",
      "--card-pad-y",
      "--fold-duration",
    ]) {
      expect(rootBlock, `missing ${token} in :root`).toMatch(new RegExp(`${token}\\s*:`));
    }
  });

  it("hides collapsed folds with visibility and respects prefers-reduced-motion", () => {
    expect(stylesCss).toMatch(/\.fold\s*\{[^}]*visibility:\s*hidden;/);
    expect(stylesCss).toMatch(/\.fold\.open\s*\{[^}]*visibility:\s*visible;/);
    expect(stylesCss).toMatch(/\.fold\s*\{[^}]*var\(--fold-duration\)/);
    expect(stylesCss).toMatch(/\.chevron\s*\{[^}]*var\(--fold-duration\)/);
    expect(stylesCss).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.fold[\s\S]*?\.chevron[\s\S]*?transition:\s*none;/,
    );
  });

  it("uses only CSS custom properties for colours in the shared component rules", () => {
    const uncommented = stylesCss.replace(/\/\*[\s\S]*?\*\//g, "");
    const sharedRules = Array.from(
      uncommented.matchAll(/([^{}@]+)\{([^{}]*)\}/g),
      ([, selector = "", body = ""]) => ({ selector: selector.trim(), body }),
    ).filter(({ selector }) =>
      selector
        .split(",")
        .some((part) => /^\.(?:card|fold|chevron|split-action|status-mark)\b/.test(part.trim())),
    );

    expect(sharedRules.length).toBeGreaterThan(0);
    for (const expected of [
      ".card",
      ".fold",
      ".fold.open",
      ".chevron",
      ".split-action",
      ".status-mark",
      ".status-mark-badge",
    ]) {
      expect(
        sharedRules.some(({ selector }) =>
          selector.split(",").some((part) => part.trim() === expected),
        ),
        `expected ${expected} rule in styles.css`,
      ).toBe(true);
    }

    const hardCodedColour =
      /#[0-9a-fA-F]{3,8}\b|\b(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklch|oklab|color)\s*\(/i;
    const colourProp =
      /^(?:color|background(?:-color)?|border(?:-(?:top|right|bottom|left))?-color|accent-color|fill|stroke)$/;
    const allowedBareValues = /^(?:none|transparent|currentcolor|inherit)$/i;
    const violations: string[] = [];
    for (const { selector, body } of sharedRules) {
      if (hardCodedColour.test(body)) {
        violations.push(selector);
        continue;
      }
      for (const decl of body.split(";")) {
        const colon = decl.indexOf(":");
        if (colon === -1) continue;
        const prop = decl.slice(0, colon).trim().toLowerCase();
        const val = decl.slice(colon + 1).trim();
        if (colourProp.test(prop) && !val.includes("var(--") && !allowedBareValues.test(val)) {
          violations.push(`${selector} (${prop}: ${val})`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});

function ControlledFold() {
  const [open, setOpen] = useState(false);
  return (
    <Fold label="Archived" open={open} onOpenChange={setOpen}>
      <button type="button">Restore</button>
    </Fold>
  );
}
