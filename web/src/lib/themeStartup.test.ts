// @vitest-environment happy-dom
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import html from "../../index.html?raw";
import { DEFAULT_SETTINGS, SETTINGS_KEY } from "./settings";

function initialAppearance(getItem: Storage["getItem"], systemLight: boolean) {
  const page = new DOMParser().parseFromString(html, "text/html");
  const script = page.head.querySelector("script:not([type])")?.textContent;
  if (!script) throw new Error("The theme script is missing from the document head");

  runInNewContext(script, {
    document: page,
    localStorage: { getItem },
    matchMedia: (query: string) => ({
      matches: query === "(prefers-color-scheme: light)" && systemLight,
    }),
  });
  return [
    page.documentElement.dataset.theme,
    page.querySelector('meta[name="color-scheme"]')?.getAttribute("content"),
    page.documentElement.dataset.palette,
    page.documentElement.style.getPropertyValue("--team-a-override"),
    page.documentElement.style.getPropertyValue("--accent-override"),
  ];
}

it.each([
  ["light", false, "light"],
  ["dark", true, "dark"],
  ["system", true, "light"],
  ["system", false, "dark"],
  ["sepia", true, "dark"],
] as const)(
  "applies %s before mounting when system Light is %s",
  (theme, systemLight, expected) => {
    const stored = JSON.stringify({ ...DEFAULT_SETTINGS, theme });
    const getItem = (key: string) => (key === SETTINGS_KEY ? stored : null);
    expect(initialAppearance(getItem, systemLight)).toEqual([
      expected,
      expected,
      "default",
      "",
      "",
    ]);
  },
);

it("applies a stored palette and valid colour overrides before mounting", () => {
  const stored = JSON.stringify({
    version: 1,
    theme: "system",
    palette: "colour-blind-safe",
    colourOverrides: { "team-a": "#ABCDEF", accent: "url(https://example.test)" },
  });
  expect(initialAppearance(() => stored, true)).toEqual([
    "light",
    "light",
    "colour-blind-safe",
    "#abcdef",
    "",
  ]);
});

it.each([
  null,
  "not JSON",
  JSON.stringify({ version: DEFAULT_SETTINGS.version + 1, theme: "light" }),
])("defaults to Dark before mounting for stored value %j", (stored) => {
  expect(initialAppearance(() => stored, true)).toEqual(["dark", "dark", "default", "", ""]);
});

it("defaults to Dark before mounting when browser storage is blocked", () => {
  expect(
    initialAppearance(() => {
      throw new DOMException("Storage blocked", "SecurityError");
    }, true),
  ).toEqual(["dark", "dark", "default", "", ""]);
});
