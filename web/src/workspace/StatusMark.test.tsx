// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { type StatusKind, StatusMark } from "./StatusMark";

afterEach(cleanup);

describe("StatusMark", () => {
  it.each([
    ["done", "Done"],
    ["failed", "Failed"],
    ["locked", "Locked"],
  ] as const satisfies readonly (readonly [StatusKind, string])[])(
    "exposes %s with its default accessible name",
    (kind, expectedName) => {
      render(<StatusMark kind={kind} />);

      const mark = screen.getByRole("img", { name: expectedName });
      expect(mark.parentElement?.title).toBe(expectedName);
      expect(screen.getByText(expectedName)).toBeTruthy();
    },
  );

  it("uses a custom label when provided", () => {
    render(<StatusMark kind="failed" label="Upload failed" />);

    const mark = screen.getByRole("img", { name: "Upload failed" });
    expect(mark.parentElement?.title).toBe("Upload failed");
    expect(screen.getByText("Upload failed")).toBeTruthy();
    expect(screen.queryByText("Failed")).toBeNull();
  });

  it("keeps decorative marks out of the accessibility tree and textContent", () => {
    const { container } = render(
      <span>
        <StatusMark kind="done" decorative />
        <StatusMark kind="failed" decorative />
        <StatusMark kind="locked" decorative />
      </span>,
    );

    expect(container.textContent).toBe("");
    expect(screen.queryByRole("img")).toBeNull();
    const marks = container.querySelectorAll(".status-mark");
    expect(marks).toHaveLength(3);
    for (const mark of marks) {
      expect(mark.getAttribute("aria-hidden")).toBe("true");
    }
  });

  it("renders a tinted badge while keeping accessible naming intact", () => {
    render(<StatusMark kind="failed" badge />);

    const mark = screen.getByRole("img", { name: "Failed" });
    const wrapper = mark.parentElement;
    expect(wrapper?.classList.contains("status-mark-badge")).toBe(true);
    expect(wrapper?.classList.contains("badge")).toBe(false);
    expect(wrapper?.classList.contains("failed")).toBe(true);
    expect(screen.getByText("Failed")).toBeTruthy();
  });
});
