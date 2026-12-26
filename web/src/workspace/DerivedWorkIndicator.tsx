import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { DERIVED_JOB_LABELS, type DerivedJob } from "../lib/derivedWork";
import { StatusMark } from "./StatusMark";

const POPUP_GAP = 6;

function summary(job: DerivedJob): string {
  if (job.state === "failed") return `Update failed: ${DERIVED_JOB_LABELS[job.kind]}`;
  const count = job.progress ? ` (${job.progress.done}/${job.progress.total})` : "";
  return `Updating: ${DERIVED_JOB_LABELS[job.kind]}${count}…`;
}

/** What an edit set off and is still recomputing, with a list of each job on click. */
export function DerivedWorkIndicator({ jobs }: { jobs: DerivedJob[] }) {
  const [anchor, setAnchor] = useState<{ left: number; bottom: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDialogElement>(null);
  const popupId = useId();
  if (anchor !== null && jobs.length === 0) setAnchor(null);

  useEffect(() => {
    if (anchor === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setAnchor(null);
      triggerRef.current?.focus({ preventScroll: true });
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (popupRef.current?.contains(event.target)) return;
      if (triggerRef.current?.contains(event.target)) return;
      setAnchor(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [anchor]);

  const headline = jobs.find((job) => job.state === "failed") ?? jobs[0];
  if (headline === undefined) {
    return (
      <output className="derived-work">
        <StatusMark kind="done" decorative />
        Up to date
      </output>
    );
  }
  const failed = headline.state === "failed";
  return (
    <span className={`derived-work${failed ? " failed" : ""}`}>
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={anchor !== null}
        aria-controls={anchor !== null ? popupId : undefined}
        aria-haspopup="dialog"
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          setAnchor((open) =>
            open ? null : { left: rect.left, bottom: window.innerHeight - rect.top + POPUP_GAP },
          );
        }}
      >
        <StatusMark kind={failed ? "failed" : "running"} decorative />
        {summary(headline)}
      </button>
      {anchor !== null &&
        createPortal(
          <dialog
            ref={popupRef}
            open
            id={popupId}
            aria-label="Derived work"
            className="derived-work-popup"
            style={anchor}
          >
            <ul>
              {jobs.map((job) => (
                <li key={job.kind} className={job.state}>
                  {job.state === "running" ? (
                    <>
                      <span className="derived-work-job">
                        <StatusMark kind="running" decorative />
                        {DERIVED_JOB_LABELS[job.kind]}
                      </span>
                      <span className="mono">
                        {job.progress ? `${job.progress.done}/${job.progress.total}` : "…"}
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="derived-work-job">
                        <StatusMark kind="failed" decorative />
                        {DERIVED_JOB_LABELS[job.kind]} failed: {job.error}
                      </span>
                      <button type="button" onClick={job.onRetry}>
                        Retry
                      </button>
                    </>
                  )}
                </li>
              ))}
            </ul>
          </dialog>,
          document.body,
        )}
    </span>
  );
}
