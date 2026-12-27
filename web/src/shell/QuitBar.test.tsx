// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QuitAnswer, QuitStatus } from "./desktopBridge";
import { QuitBar } from "./QuitBar";

const ONE_SEGMENT: QuitStatus = {
  segments: 1,
  conversions: 0,
  progress: 52.9,
  queued: 0,
  othersRunning: false,
};

const answerQuit = vi.fn<(answer: QuitAnswer) => Promise<void>>();
const listeners = new Set<(status: QuitStatus | null) => void>();

function push(status: QuitStatus | null) {
  act(() => {
    for (const listener of listeners) listener(status);
  });
}

const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });

beforeEach(() => {
  answerQuit.mockResolvedValue();
  window.pbTokeiDesktop = {
    onQuitStatus: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    answerQuit,
  };
});

afterEach(() => {
  cleanup();
  delete window.pbTokeiDesktop;
  vi.restoreAllMocks();
  answerQuit.mockReset();
});

describe("QuitBar", () => {
  it.each<[Partial<QuitStatus>, string, string]>([
    [{}, "Quitting after this segment", "52%"],
    [{ segments: 3 }, "Quitting after these 3 segments", "52%"],
    [{ segments: 0, conversions: 1 }, "Quitting after this conversion", "52%"],
    [{ segments: 2, conversions: 1 }, "Quitting after these 3 jobs", "52%"],
    [{ queued: 1 }, "Quitting after this segment", "52% · 1 queued resumes next time"],
    [{ queued: 24 }, "Quitting after this segment", "52% · 24 queued resume next time"],
    [
      { queued: 24, othersRunning: true },
      "Quitting after this segment",
      "52% · Everything else resumes next time",
    ],
  ])("words %o as “%s” and “%s”", (status, heading, line) => {
    const { container } = render(<QuitBar />);
    const announcement = container.querySelector("[aria-live=polite]");
    push({ ...ONE_SEGMENT, ...status });
    expect(screen.getByRole("heading").textContent).toBe(heading);
    expect(announcement?.textContent).toBe(heading);
    expect(screen.getByText(line)).toBeTruthy();
    expect(
      screen.getByRole("progressbar", { name: "Work being finished" }).getAttribute("value"),
    ).toBe("52.9");
  });

  it("answers shown once each time it appears, without taking focus", () => {
    render(<QuitBar />);
    expect(answerQuit).not.toHaveBeenCalled();

    push(ONE_SEGMENT);
    push({ ...ONE_SEGMENT, progress: 60 });
    expect(answerQuit.mock.calls).toEqual([["shown"]]);
    expect(document.activeElement).toBe(document.body);

    push(null);
    expect(screen.queryByRole("region", { name: "Quitting" })).toBeNull();
    push(ONE_SEGMENT);
    expect(answerQuit.mock.calls).toEqual([["shown"], ["shown"]]);
  });

  it("doesn't answer shown behind a modal dialog", () => {
    // happy-dom doesn't match :modal.
    vi.spyOn(document, "querySelector").mockImplementation((selector) =>
      selector === "dialog:modal" ? document.createElement("dialog") : null,
    );
    render(<QuitBar />);
    push(ONE_SEGMENT);
    push({ ...ONE_SEGMENT, progress: 60 });
    expect(answerQuit).not.toHaveBeenCalled();
  });

  it.each([
    ["Quit now", "quit_now"],
    ["Don't quit", "keep_open"],
  ])("answers %s once, until quitting is called off", (name, answer) => {
    render(<QuitBar />);
    push(ONE_SEGMENT);
    answerQuit.mockClear();

    fireEvent.click(button(name));
    push({ ...ONE_SEGMENT, progress: 60 });
    expect(answerQuit.mock.calls).toEqual([[answer]]);
    expect(button("Quit now").disabled).toBe(true);
    expect(button("Don't quit").disabled).toBe(true);

    push(null);
    push(ONE_SEGMENT);
    expect(button("Quit now").disabled).toBe(false);
    expect(button("Don't quit").disabled).toBe(false);
  });

  it("enables the buttons again when the answer is refused", async () => {
    render(<QuitBar />);
    push(ONE_SEGMENT);
    answerQuit.mockRejectedValue(new Error("refused"));
    await act(async () => {
      fireEvent.click(button("Don't quit"));
    });
    expect(button("Quit now").disabled).toBe(false);
    expect(button("Don't quit").disabled).toBe(false);
  });

  it("keeps Enter and Space on its buttons from the workspace shortcuts", () => {
    render(<QuitBar />);
    push(ONE_SEGMENT);
    const shortcut = vi.fn<(event: KeyboardEvent) => void>();
    window.addEventListener("keydown", shortcut);
    try {
      for (const name of ["Quit now", "Don't quit"]) {
        fireEvent.keyDown(button(name), { key: "Enter" });
        fireEvent.keyDown(button(name), { key: " " });
      }
      expect(shortcut).not.toHaveBeenCalled();
      fireEvent.keyDown(button("Quit now"), { key: "ArrowRight" });
      expect(shortcut).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener("keydown", shortcut);
    }
  });

  it("renders nothing in a browser or with an older preload", () => {
    for (const bridge of [undefined, { pickRallyLog: async () => null }]) {
      window.pbTokeiDesktop = bridge;
      const { container, unmount } = render(<QuitBar />);
      expect(container.innerHTML).toBe("");
      unmount();
    }
  });
});
