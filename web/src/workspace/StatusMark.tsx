import type { ReactNode } from "react";
import type { RallyStatus } from "../api/client";

export type StatusKind = "done" | "failed" | "in_progress" | "locked" | "pending" | "running";

export const RALLY_STATUS_MARK: Record<RallyStatus, StatusKind> = {
  empty: "pending",
  in_progress: "in_progress",
  done: "done",
};

const DEFAULT_LABELS = {
  done: "Done",
  failed: "Failed",
  in_progress: "In progress",
  locked: "Locked",
  pending: "Not started",
  running: "Running",
} as const satisfies Record<StatusKind, string>;

const GLYPHS = {
  done: {
    size: 14,
    viewBox: "0 0 12 12",
    body: <path d="M2.5 6.2l2.3 2.3 4.7-4.8" stroke="currentColor" strokeWidth="1.8" />,
  },
  failed: {
    size: 10,
    viewBox: "0 0 10 10",
    body: (
      <path
        d="M2.5 2.5l5 5M7.5 2.5l-5 5"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    ),
  },
  in_progress: {
    size: 12,
    viewBox: "0 0 12 12",
    body: <circle cx="6" cy="6" r="4.2" fill="currentColor" />,
  },
  locked: {
    size: 16,
    viewBox: "0 0 18 18",
    body: (
      <>
        <rect x="4" y="8" width="10" height="7" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
        <path d="M6.5 8V6a2.5 2.5 0 015 0v2" stroke="currentColor" strokeWidth="1.5" />
      </>
    ),
  },
  pending: {
    size: 12,
    viewBox: "0 0 12 12",
    body: <circle cx="6" cy="6" r="4.2" stroke="currentColor" strokeWidth="1.5" />,
  },
  running: {
    size: 12,
    viewBox: "0 0 12 12",
    body: (
      <>
        <circle
          cx="6"
          cy="6"
          r="4.2"
          stroke="currentColor"
          strokeOpacity="0.25"
          strokeWidth="1.6"
        />
        <path
          d="M6 1.8a4.2 4.2 0 0 1 4.2 4.2"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      </>
    ),
  },
} as const satisfies Record<StatusKind, { size: number; viewBox: string; body: ReactNode }>;

export type StatusMarkProps = {
  kind: StatusKind;
  badge?: boolean;
  className?: string;
} & ({ decorative: true; label?: never } | { decorative?: false; label?: string });

/** Compact status glyph with an accessible name unless marked decorative. */
export function StatusMark({ kind, badge = false, className, decorative, label }: StatusMarkProps) {
  const classes = `status-mark ${kind}${badge ? " status-mark-badge" : ""}${className ? ` ${className}` : ""}`;
  const { size, viewBox, body } = GLYPHS[kind];

  if (decorative) {
    return (
      <span className={classes} aria-hidden="true">
        <svg width={size} height={size} viewBox={viewBox} fill="none" aria-hidden="true">
          {body}
        </svg>
      </span>
    );
  }

  const name = label ?? DEFAULT_LABELS[kind];
  return (
    <span className={classes} title={name}>
      <svg width={size} height={size} viewBox={viewBox} fill="none" role="img" aria-label={name}>
        {body}
      </svg>
    </span>
  );
}
