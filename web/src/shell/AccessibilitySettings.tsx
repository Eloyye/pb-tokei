import { setUiScale, UI_SCALE_OPTIONS, useSettings } from "../lib/settings";

export function AccessibilitySettings() {
  const { uiScale } = useSettings();

  return (
    <section>
      <h3>Accessibility</h3>
      <label className="settings-row">
        UI scale
        <select
          value={String(uiScale)}
          onChange={(event) => setUiScale(Number(event.currentTarget.value))}
        >
          {UI_SCALE_OPTIONS.map((scale) => (
            <option key={scale} value={String(scale)}>
              {scale}%
            </option>
          ))}
        </select>
      </label>
    </section>
  );
}
