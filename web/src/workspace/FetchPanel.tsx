import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import {
  cancelMatchFootage,
  type FetchFootageIn,
  type FootageJobOut,
  type FootageJobState,
  fetchMatchFootage,
  getMatchFootage,
  type MatchDetail,
} from "../api/client";
import { isActiveFootageJob } from "../routes/teams";
import { Card } from "./Card";
import { Fold } from "./Fold";
import { StatusMark } from "./StatusMark";

const POLL_MS = 1000;
const COPIED_RESET_MS = 1800;

export const COOKIE_BROWSERS = [
  { value: "", label: "None" },
  { value: "chrome", label: "Chrome" },
  { value: "firefox", label: "Firefox" },
  { value: "safari", label: "Safari" },
  { value: "edge", label: "Edge" },
  { value: "brave", label: "Brave" },
] as const;

export function parseCookiesSpec(spec: string | null | undefined): {
  browser: string;
  profile: string;
} {
  if (!spec) return { browser: "", profile: "" };
  const colon = spec.indexOf(":");
  if (colon === -1) return { browser: spec.trim().toLowerCase(), profile: "" };
  return {
    browser: spec.slice(0, colon).trim().toLowerCase(),
    profile: spec.slice(colon + 1).trim(),
  };
}

export function formatCookiesSpec(browser: string, profile: string): string | null {
  const cleanBrowser = browser.trim();
  if (!cleanBrowser) return null;
  const cleanProfile = profile.trim();
  return cleanProfile ? `${cleanBrowser}:${cleanProfile}` : cleanBrowser;
}

export type FetchPhase =
  | "not_started"
  | "queued"
  | "downloading"
  | "converting"
  | "failed"
  | "done";

export type FetchStepState =
  | {
      kind: "pending";
      label: string;
      detail: string | null;
    }
  | {
      kind: "running";
      label: string;
      detail: string | null;
      percent: number | null;
      meta: string | null;
      progressLabel: string;
    }
  | {
      kind: "done";
      label: string;
      detail: string | null;
    }
  | {
      kind: "failed";
      label: string;
      detail: string | null;
      error: string;
      hint: string | null;
      stderrTail: string | null;
    };

export type FetchAction =
  | { kind: "download_and_convert"; label: string }
  | { kind: "convert"; label: string }
  | { kind: "cancel" }
  | { kind: "none" };

export type FetchView = {
  phase: FetchPhase;
  summary: string;
  download: FetchStepState;
  convert: FetchStepState;
  action: FetchAction;
  showForm: boolean;
};

export type DeriveFetchViewInput = {
  videoStatus: MatchDetail["video_status"];
  originalPresent: boolean;
  job: FootageJobOut | undefined;
  requestError: string | null;
  lastActivePhase: "downloading" | "converting" | null;
};

export function deriveFetchView({
  videoStatus,
  originalPresent,
  job,
  requestError,
  lastActivePhase,
}: DeriveFetchViewInput): FetchView {
  const convertOnly = videoStatus === "not_converted" && originalPresent;
  const state = job?.state ?? "idle";
  const rawPercent = job?.percent ?? null;
  const percent = rawPercent !== null ? Math.min(100, Math.max(0, rawPercent)) : null;
  const percentText = percent !== null ? `${Math.round(percent)}%` : null;

  if (state === "queued") {
    const position = job?.queue_position ?? 1;
    const queuedText = `Queued (${position})`;
    if (convertOnly) {
      return {
        phase: "queued",
        summary: `Queued for conversion (position ${position}).`,
        download: { kind: "done", label: "Download complete", detail: "On disk" },
        convert: {
          kind: "running",
          label: "Convert queued",
          detail: queuedText,
          percent: null,
          meta: null,
          progressLabel: "Convert queued",
        },
        action: { kind: "cancel" },
        showForm: false,
      };
    }
    return {
      phase: "queued",
      summary: `Queued for download (position ${position}).`,
      download: {
        kind: "running",
        label: "Download queued",
        detail: queuedText,
        percent: null,
        meta: null,
        progressLabel: "Download queued",
      },
      convert: {
        kind: "pending",
        label: "Convert not started",
        detail: "Waiting for download",
      },
      action: { kind: "cancel" },
      showForm: false,
    };
  }

  if (state === "downloading") {
    const metaParts = [job?.speed, job?.eta ? `ETA ${job.eta}` : null].filter(Boolean);
    const meta = metaParts.length > 0 ? metaParts.join(" · ") : null;
    return {
      phase: "downloading",
      summary: percentText ? `Downloading ${percentText}` : "Downloading broadcast footage…",
      download: {
        kind: "running",
        label: "Downloading",
        detail: percentText ?? "Downloading…",
        percent,
        meta,
        progressLabel: "Downloading footage",
      },
      convert: {
        kind: "pending",
        label: "Convert not started",
        detail: "Waiting for download",
      },
      action: { kind: "cancel" },
      showForm: false,
    };
  }

  if (state === "converting") {
    return {
      phase: "converting",
      summary: percentText ? `Converting to 60 fps · ${percentText}` : "Converting to 60 fps…",
      download: { kind: "done", label: "Download complete", detail: "Complete" },
      convert: {
        kind: "running",
        label: "Converting",
        detail: percentText ?? "Converting…",
        percent,
        meta: null,
        progressLabel: "Converting footage",
      },
      action: { kind: "cancel" },
      showForm: false,
    };
  }

  if (videoStatus === "ready") {
    return {
      phase: "done",
      summary: "Footage is ready at constant 60 fps.",
      download: { kind: "done", label: "Download complete", detail: "Complete" },
      convert: { kind: "done", label: "Convert complete", detail: "60 fps ready" },
      action: { kind: "none" },
      showForm: false,
    };
  }

  if (requestError !== null || state === "error") {
    const errorText = requestError ?? job?.error ?? "Footage fetch failed.";
    const errorHint = requestError ? null : (job?.hint ?? null);
    const stderrTail = requestError ? null : (job?.stderr_tail ?? null);
    const failedInConvert = convertOnly || lastActivePhase === "converting";

    if (failedInConvert) {
      return {
        phase: "failed",
        summary: "Conversion failed. Retry to convert the downloaded footage.",
        download: { kind: "done", label: "Download complete", detail: "On disk" },
        convert: {
          kind: "failed",
          label: "Convert failed",
          detail: "Failed",
          error: errorText,
          hint: errorHint,
          stderrTail,
        },
        action: { kind: "convert", label: "Retry convert" },
        showForm: false,
      };
    }

    return {
      phase: "failed",
      summary: "Download failed. Check the URL or browser cookies and retry.",
      download: {
        kind: "failed",
        label: "Download failed",
        detail: "Failed",
        error: errorText,
        hint: errorHint,
        stderrTail,
      },
      convert: {
        kind: "pending",
        label: "Convert not started",
        detail: "Waiting for download",
      },
      action: { kind: "download_and_convert", label: "Retry download" },
      showForm: true,
    };
  }

  if (convertOnly) {
    return {
      phase: "not_started",
      summary: "Original footage is on disk. Convert to constant 60 fps.",
      download: { kind: "done", label: "Download complete", detail: "On disk" },
      convert: { kind: "pending", label: "Convert not started", detail: "Constant 60 fps" },
      action: { kind: "convert", label: "Convert" },
      showForm: false,
    };
  }

  return {
    phase: "not_started",
    summary: "Download broadcast footage and convert to constant 60 fps.",
    download: { kind: "pending", label: "Download not started", detail: "Source video" },
    convert: { kind: "pending", label: "Convert not started", detail: "Constant 60 fps" },
    action: { kind: "download_and_convert", label: "Download and convert" },
    showForm: true,
  };
}

function renderHintWithLinks(hint: string): ReactNode {
  const urlPattern = /(https?:\/\/[^\s)]+)/g;
  const parts = hint.split(urlPattern);
  return parts.map((part, idx) =>
    part.startsWith("http://") || part.startsWith("https://") ? (
      <a key={idx} href={part} target="_blank" rel="noreferrer">
        {part}
      </a>
    ) : (
      part
    ),
  );
}

function FetchStepRow({
  stepKey,
  title,
  step,
}: {
  stepKey: "download" | "convert";
  title: string;
  step: FetchStepState;
}) {
  return (
    <li className="fetch-step" data-step={stepKey} data-status={step.kind}>
      <div className="fetch-step-head">
        <StatusMark kind={step.kind} badge label={step.label} />
        <span className="fetch-step-title">{title}</span>
        {step.detail && (
          <span
            className={
              step.kind === "running" && step.percent !== null
                ? "mono fetch-step-detail"
                : "fetch-step-detail"
            }
          >
            {step.detail}
          </span>
        )}
      </div>

      {step.kind === "running" && (
        <div className="fetch-step-body">
          <progress
            className="fetch-bar"
            max={100}
            value={step.percent !== null ? step.percent : undefined}
            aria-label={step.progressLabel}
          />
          {step.meta && <span className="mono fetch-meta">{step.meta}</span>}
        </div>
      )}

      {step.kind === "failed" && (
        <div className="fetch-step-body">
          <div className="fetch-error" role="alert">
            <p className="fetch-error-message">{step.error}</p>
            {step.hint && <p className="fetch-hint">{renderHintWithLinks(step.hint)}</p>}
            {step.stderrTail && (
              <details className="fetch-stderr">
                <summary>Raw output (stderr)</summary>
                <pre>{step.stderrTail}</pre>
              </details>
            )}
          </div>
        </div>
      )}
    </li>
  );
}

/**
 * Shown in the Monitor whenever a Match does not yet have a playable 60 fps video.
 * Lets the operator download and/or convert footage in-app, track progress, cancel, or fall back
 * to the equivalent CLI command.
 */
export function FetchPanel({ match }: { match: MatchDetail }) {
  const queryClient = useQueryClient();
  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const [cookiesDraft, setCookiesDraft] = useState<{ browser: string; profile: string } | null>(
    null,
  );
  const [requestError, setRequestError] = useState<string | null>(null);
  const [trackedPhase, setTrackedPhase] = useState<{
    state: FootageJobState | undefined;
    lastActivePhase: "downloading" | "converting" | null;
  }>({ state: undefined, lastActivePhase: null });
  const [copied, setCopied] = useState(false);

  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const footageQuery = useQuery({
    queryKey: ["matches", match.id, "footage"],
    queryFn: () => getMatchFootage(match.id),
    refetchInterval: (query) => (isActiveFootageJob(query.state.data?.state) ? POLL_MS : false),
  });

  const job = footageQuery.data;
  const url = urlDraft ?? job?.requested_url ?? match.source_url ?? "";
  const prevStateRef = useRef<FootageJobState | undefined>(undefined);

  const lastActivePhase =
    job?.state === "downloading" || job?.state === "converting"
      ? job.state
      : job?.state === "idle" || job?.state === "queued"
        ? null
        : trackedPhase.lastActivePhase;

  if (trackedPhase.state !== job?.state) {
    setTrackedPhase({ state: job?.state, lastActivePhase });
  }

  // When a job moves from downloading -> converting (SourceVideo recorded), or finishes / errors,
  // refresh the Match detail and Match list so Workspace remounts once the video becomes ready.
  useEffect(() => {
    const state = job?.state;
    const prev = prevStateRef.current;
    prevStateRef.current = state;
    if (state === undefined || prev === state) return;
    // A job started before the Workspace opened may have finished before its first poll.
    const mayHaveFinished =
      (prev === undefined || isActiveFootageJob(prev)) && !isActiveFootageJob(state);
    const finishedDownload =
      (prev === undefined || prev === "downloading") && state === "converting";
    if (mayHaveFinished || finishedDownload) {
      void queryClient.invalidateQueries({ queryKey: ["matches", match.id], exact: true });
      void queryClient.invalidateQueries({ queryKey: ["matches"], exact: true });
    }
  }, [job?.state, match.id, queryClient]);

  const fetchMutation = useMutation({
    mutationFn: (body: FetchFootageIn) => fetchMatchFootage(match.id, body),
    onSuccess: (next) => {
      setRequestError(null);
      queryClient.setQueryData<FootageJobOut>(["matches", match.id, "footage"], next);
      void queryClient.invalidateQueries({ queryKey: ["matches"] });
      if (!isActiveFootageJob(next.state)) {
        void queryClient.invalidateQueries({ queryKey: ["matches", match.id] });
      }
    },
    onError: (err) => {
      setRequestError(err instanceof Error ? err.message : String(err));
    },
  });

  const cancelMutation = useMutation({
    mutationFn: () => cancelMatchFootage(match.id),
    onSuccess: (next) => {
      setRequestError(null);
      setUrlDraft(url);
      queryClient.setQueryData<FootageJobOut>(["matches", match.id, "footage"], next);
      void queryClient.invalidateQueries({ queryKey: ["matches"] });
      void queryClient.invalidateQueries({ queryKey: ["matches", match.id] });
    },
    onError: (err) => {
      setRequestError(err instanceof Error ? err.message : String(err));
    },
  });

  const remembered = parseCookiesSpec(job?.cookies_from_browser);
  const browser = cookiesDraft ? cookiesDraft.browser : remembered.browser;
  const profile = cookiesDraft ? cookiesDraft.profile : remembered.profile;
  const hasCustomBrowser =
    Boolean(browser) && !COOKIE_BROWSERS.some((option) => option.value === browser);

  const active = isActiveFootageJob(job?.state);
  const view = deriveFetchView({
    videoStatus: match.video_status,
    originalPresent: match.original_present,
    job,
    requestError,
    lastActivePhase,
  });

  const submitFetch = (event: FormEvent) => {
    event.preventDefault();
    const trimmedUrl = url.trim();
    if (!trimmedUrl) return;
    fetchMutation.mutate({
      url: trimmedUrl,
      cookies_from_browser: formatCookiesSpec(browser, profile),
    });
  };

  const startConvert = () => {
    fetchMutation.mutate({});
  };

  const copyFixCommand = () => {
    if (!match.fix_command) return;
    const clipboard = navigator.clipboard;
    if (!clipboard?.writeText) return;
    void clipboard.writeText(match.fix_command).then(
      () => {
        setCopied(true);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          setCopied(false);
          copyTimerRef.current = null;
        }, COPIED_RESET_MS);
      },
      () => {
        // Ignore clipboard rejection (e.g. unfocused tab or denied permission).
      },
    );
  };

  return (
    <div className="fix fetch-panel">
      <Card className="fetch-card" header="Footage" summary={view.summary}>
        <div className="fetch-body">
          <ol className="fetch-steps">
            <FetchStepRow stepKey="download" title="Download" step={view.download} />
            <FetchStepRow stepKey="convert" title="Convert" step={view.convert} />
          </ol>

          {active && requestError && (
            <div className="fetch-error" role="alert">
              <p className="fetch-error-message">{requestError}</p>
            </div>
          )}

          {view.showForm ? (
            <form className="fetch-form" onSubmit={submitFetch}>
              <label className="fetch-field">
                <span>Video URL</span>
                <input
                  type="url"
                  className="picker-path"
                  value={url}
                  onChange={(event) => setUrlDraft(event.target.value)}
                  placeholder="https://www.youtube.com/watch?v=…"
                  autoComplete="off"
                  required
                />
              </label>

              <div className="fetch-cookies">
                <label className="fetch-field">
                  <span>Cookies from</span>
                  <select
                    className="fetch-select"
                    value={browser}
                    onChange={(event) =>
                      setCookiesDraft({
                        browser: event.target.value,
                        profile: event.target.value ? profile : "",
                      })
                    }
                  >
                    {COOKIE_BROWSERS.map((option) => (
                      <option key={option.value || "none"} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                    {hasCustomBrowser && <option value={browser}>{browser}</option>}
                  </select>
                </label>
                {browser && (
                  <label className="fetch-field">
                    <span>Profile (optional)</span>
                    <input
                      type="text"
                      className="picker-path"
                      value={profile}
                      onChange={(event) =>
                        setCookiesDraft({ browser, profile: event.target.value })
                      }
                      placeholder="e.g. Profile 1"
                      autoComplete="off"
                    />
                  </label>
                )}
              </div>

              {view.action.kind === "download_and_convert" && (
                <div className="fetch-actions">
                  <button
                    type="submit"
                    className="button primary"
                    disabled={fetchMutation.isPending || !url.trim()}
                  >
                    {fetchMutation.isPending ? "Starting…" : view.action.label}
                  </button>
                </div>
              )}
            </form>
          ) : view.action.kind === "convert" ? (
            <div className="fetch-actions">
              <button
                type="button"
                className="button primary"
                disabled={fetchMutation.isPending}
                onClick={startConvert}
              >
                {fetchMutation.isPending ? "Starting…" : view.action.label}
              </button>
            </div>
          ) : view.action.kind === "cancel" ? (
            <div className="fetch-actions">
              <button
                type="button"
                className="button"
                disabled={cancelMutation.isPending}
                onClick={() => cancelMutation.mutate()}
              >
                {cancelMutation.isPending ? "Cancelling…" : "Cancel"}
              </button>
            </div>
          ) : null}
        </div>

        {match.fix_command && (
          <Fold label="CLI command" showLabel="Show command" hideLabel="Hide command">
            <div className="fetch-cli">
              <pre className="mono fetch-cli-command">{match.fix_command}</pre>
              <button type="button" className="button fetch-cli-copy" onClick={copyFixCommand}>
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
          </Fold>
        )}
      </Card>
    </div>
  );
}
