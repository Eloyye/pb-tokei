import { useLayoutEffect, useState } from "react";
import { contrastRatio, isHexColour, teamColoursTooClose } from "../lib/colours";
import {
  COLOUR_TARGETS,
  PALETTE_OPTIONS,
  setColourOverride,
  setPalette,
  setTheme,
  THEME_OPTIONS,
  useSettings,
} from "../lib/settings";

const COLOUR_LABELS = { "team-a": "Team A", "team-b": "Team B", accent: "Accent" };

function readPaletteColours() {
  const style = getComputedStyle(document.documentElement);
  const read = (property: string) => {
    const colour = style.getPropertyValue(property).trim().toLowerCase();
    if (/^#[0-9a-f]{3}$/.test(colour)) {
      return colour.replace(/[0-9a-f]/g, (digit) => digit.repeat(2));
    }
    return isHexColour(colour) ? colour : undefined;
  };

  return {
    panel: read("--panel"),
    "team-a": read("--palette-team-a"),
    "team-b": read("--palette-team-b"),
    accent: read("--palette-accent"),
  };
}

export function AppearanceSettings() {
  const { theme, palette, colourOverrides } = useSettings();
  const [colours, setColours] = useState<ReturnType<typeof readPaletteColours>>();

  useLayoutEffect(() => {
    const read = () => setColours(readPaletteColours());
    read();
    const observer = new MutationObserver(read);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-palette"],
    });
    return () => observer.disconnect();
  }, []);

  const teamA = colourOverrides["team-a"] ?? colours?.["team-a"];
  const teamB = colourOverrides["team-b"] ?? colours?.["team-b"];
  const teamWarning =
    (colourOverrides["team-a"] || colourOverrides["team-b"]) &&
    teamA &&
    teamB &&
    teamColoursTooClose(teamA, teamB);

  return (
    <section>
      <h3>Appearance</h3>
      <label className="settings-row">
        Theme
        <select value={theme} onChange={(event) => setTheme(event.currentTarget.value)}>
          {Object.entries(THEME_OPTIONS).map(([value, name]) => (
            <option key={value} value={value}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <label className="settings-row">
        Palette
        <select value={palette} onChange={(event) => setPalette(event.currentTarget.value)}>
          {Object.entries(PALETTE_OPTIONS).map(([value, name]) => (
            <option key={value} value={value}>
              {name}
            </option>
          ))}
        </select>
      </label>
      {COLOUR_TARGETS.map((target) => {
        const id = `settings-colour-${target}`;
        const label = COLOUR_LABELS[target];
        const override = colourOverrides[target];
        return (
          <div key={target} className="settings-row">
            <label htmlFor={id}>{label} colour</label>
            <div className="settings-colour-control">
              <input
                id={id}
                type="color"
                value={override ?? colours?.[target] ?? "#000000"}
                onInput={(event) => setColourOverride(target, event.currentTarget.value)}
              />
              <button
                type="button"
                className="button"
                disabled={override === undefined}
                aria-label={`Reset ${label} colour`}
                onClick={() => setColourOverride(target, null)}
              >
                Reset
              </button>
            </div>
          </div>
        );
      })}
      <div className="settings-colour-warning" aria-live="polite">
        {teamWarning && <p>Team A and Team B colours may be hard to tell apart.</p>}
        {COLOUR_TARGETS.map((target) => {
          const override = colourOverrides[target];
          if (!override || !colours?.panel || contrastRatio(override, colours.panel) >= 3)
            return null;
          return (
            <p key={target}>
              {COLOUR_LABELS[target]} colour has less than 3:1 contrast against the panel.
            </p>
          );
        })}
      </div>
    </section>
  );
}
