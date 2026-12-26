// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { type StatusKind, StatusMark } from "./StatusMark";

afterEach(cleanup);

describe("StatusMark", () => {
  const ALL_KINDS = [
    ["done", "Done"],
    ["failed", "Failed"],
    ["in_progress", "In progress"],
    ["locked", "Locked"],
    ["pending", "Not started"],
    ["running", "Running"],
  ] as const satisfies readonly (readonly [StatusKind, string])[];

  it.each(ALL_KINDS)("exposes %s with its default accessible name", (kind, expectedName) => {
    render(<StatusMark kind={kind} />);

    const mark = screen.getByRole("img", { name: expectedName });
    expect(mark.getAttribute("aria-label")).toBe(expectedName);
    expect(mark.parentElement?.title).toBe(expectedName);
    expect(mark.querySelector("title")).toBeNull();
  });

  it("uses a custom label when provided", () => {
    render(<StatusMark kind="running" label="Downloading" />);

    const mark = screen.getByRole("img", { name: "Downloading" });
    expect(mark.getAttribute("aria-label")).toBe("Downloading");
    expect(mark.parentElement?.title).toBe("Downloading");
    expect(screen.queryByRole("img", { name: "Running" })).toBeNull();
  });

  it("keeps decorative marks out of the accessibility tree and textContent", () => {
    const { container } = render(
      <span>
        {ALL_KINDS.map(([kind]) => (
          <StatusMark key={kind} kind={kind} decorative />
        ))}
      </span>,
    );

    expect(container.textContent).toBe("");
    expect(screen.queryByRole("img")).toBeNull();
    const marks = container.querySelectorAll(".status-mark");
    expect(marks).toHaveLength(ALL_KINDS.length);
    for (const mark of marks) {
      expect(mark.getAttribute("aria-hidden")).toBe("true");
    }
  });

  it.each(ALL_KINDS)(
    "renders %s as a tinted badge while keeping accessible naming intact",
    (kind, expectedName) => {
      render(<StatusMark kind={kind} badge />);

      const mark = screen.getByRole("img", { name: expectedName });
      const wrapper = mark.parentElement;
      expect(wrapper?.classList.contains("status-mark-badge")).toBe(true);
      expect(wrapper?.classList.contains("badge")).toBe(false);
      expect(wrapper?.classList.contains(kind)).toBe(true);
    },
  );
});
