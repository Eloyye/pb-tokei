import { useId, type ReactNode } from "react";
import { toggleCalibrateSection, useSettings, type CalibrateSectionId } from "../lib/settings";

export function CalibrateSection({
  section,
  title,
  badge,
  controls,
  className = "",
  children,
}: {
  section: CalibrateSectionId;
  title: string;
  badge?: ReactNode;
  controls?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const bodyId = useId();
  const expanded = !useSettings().collapsedCalibrateSections.includes(section);
  return (
    <section className={`cal-view ${className}`} aria-label={title}>
      <div className="cal-section-header">
        <h3>
          <button
            type="button"
            data-calibrate-section-toggle
            className="cal-section-toggle"
            aria-expanded={expanded}
            aria-controls={bodyId}
            onClick={() => toggleCalibrateSection(section)}
          >
            {title}
            {badge}
          </button>
        </h3>
        {expanded && controls}
      </div>
      <div id={bodyId} hidden={!expanded}>
        {children}
      </div>
    </section>
  );
}
