import { useEffect, useState } from "react";
import { quitBridge, type QuitStatus } from "./desktopBridge";
import { keepButtonKeysLocal } from "./keepButtonKeysLocal";

function quitHeading({ segments, conversions }: QuitStatus): string {
  const jobs = segments + conversions;
  if (jobs > 1) return `Quitting after these ${jobs} ${conversions === 0 ? "segments" : "jobs"}`;
  return `Quitting after this ${conversions === 0 ? "segment" : "conversion"}`;
}

function resumeNote({ othersRunning, queued }: QuitStatus): string {
  if (othersRunning) return " · Everything else resumes next time";
  if (queued === 0) return "";
  return ` · ${queued} queued ${queued === 1 ? "resumes" : "resume"} next time`;
}

export function QuitBar() {
  const [status, setStatus] = useState<QuitStatus | null>(null);
  const [answered, setAnswered] = useState(false);
  const quitting = status !== null;

  useEffect(
    () =>
      quitBridge()?.onQuitStatus((next) => {
        setStatus(next);
        if (next === null) setAnswered(false);
      }),
    [],
  );

  useEffect(() => {
    // Behind a modal dialog the bar can't be used.
    if (!quitting || document.querySelector("dialog:modal")) return;
    quitBridge()
      ?.answerQuit("shown")
      .catch(() => {});
  }, [quitting]);

  const answer = (choice: "quit_now" | "keep_open") => {
    setAnswered(true);
    quitBridge()
      ?.answerQuit(choice)
      .catch(() => setAnswered(false));
  };

  if (quitBridge() === null) return null;
  const heading = status && quitHeading(status);
  const percent = status && Math.floor(status.progress);
  return (
    <>
      {/* Mounted before the bar appears, since screen readers announce changes to a live region. */}
      <p className="visually-hidden" aria-live="polite">
        {heading}
      </p>
      {status && (
        <section className="quit-bar" aria-label="Quitting">
          <div className="quit-bar-work">
            <h2>{heading}</h2>
            <progress
              className="fetch-bar"
              aria-label="Work being finished"
              value={status.progress}
              max={100}
            />
            <p>
              {percent}%{resumeNote(status)}
            </p>
          </div>
          <div className="quit-bar-actions">
            <button
              type="button"
              className="button"
              disabled={answered}
              onKeyDown={keepButtonKeysLocal}
              onClick={() => answer("quit_now")}
            >
              Quit now
            </button>
            <button
              type="button"
              className="button primary"
              disabled={answered}
              onKeyDown={keepButtonKeysLocal}
              onClick={() => answer("keep_open")}
            >
              Don't quit
            </button>
          </div>
        </section>
      )}
    </>
  );
}
