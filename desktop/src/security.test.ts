import { describe, expect, it } from "vitest";
import { APP_ORIGIN } from "./cli.js";
import { loadingWindowDataUrl } from "./loading.js";
import { decideNavigation, SECURE_WEB_PREFERENCES } from "./security.js";

describe("decideNavigation", () => {
  it("allows same-origin URLs", () => {
    expect(decideNavigation("http://127.0.0.1:8765/", APP_ORIGIN)).toEqual({ kind: "allow" });
    expect(
      decideNavigation("http://127.0.0.1:8765/matches/42?tab=rallies#top", APP_ORIGIN),
    ).toEqual({ kind: "allow" });
  });

  it("keeps in-app Report and Leaderboard routes in the window", () => {
    expect(decideNavigation("http://127.0.0.1:8765/matches/m/report", APP_ORIGIN)).toEqual({
      kind: "allow",
    });
    expect(decideNavigation("http://127.0.0.1:8765/leaderboard", APP_ORIGIN)).toEqual({
      kind: "allow",
    });
  });

  it("routes external http and https URLs to the system browser", () => {
    expect(decideNavigation("https://example.com/docs", APP_ORIGIN)).toEqual({
      kind: "open_external",
      url: "https://example.com/docs",
    });
    expect(decideNavigation("http://127.0.0.1:8000/", APP_ORIGIN)).toEqual({
      kind: "open_external",
      url: "http://127.0.0.1:8000/",
    });
    expect(decideNavigation("http://localhost:8765/", APP_ORIGIN)).toEqual({
      kind: "open_external",
      url: "http://localhost:8765/",
    });
  });

  it("denies non-http(s) protocols and invalid URLs", () => {
    const denied = [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "ftp://example.com/file",
      "mailto:user@example.com",
      "about:blank",
      "chrome://settings",
      "",
      "not a valid url",
    ];
    for (const target of denied) {
      expect(decideNavigation(target, APP_ORIGIN)).toEqual({ kind: "deny" });
    }
    expect(decideNavigation("file:///etc/passwd", "null")).toEqual({ kind: "deny" });
  });
});

describe("SECURE_WEB_PREFERENCES", () => {
  it("enables isolation and sandbox with nodeIntegration disabled and no preload", () => {
    expect(SECURE_WEB_PREFERENCES).toEqual({
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    });
    expect("preload" in SECURE_WEB_PREFERENCES).toBe(false);
  });
});

describe("loadingWindowDataUrl", () => {
  it("builds a self-contained HTML data URL with no scripts or external resources", () => {
    const url = loadingWindowDataUrl();
    expect(url.startsWith("data:text/html;charset=utf-8,")).toBe(true);
    const html = decodeURIComponent(url.slice("data:text/html;charset=utf-8,".length));
    expect(html).toContain("Starting pb-tokei...");
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/https?:\/\//i);
  });
});
