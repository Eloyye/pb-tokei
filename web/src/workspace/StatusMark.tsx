import { type ReactNode, useId } from "react";

export type StatusKind = "done" | "failed" | "locked";

const DEFAULT_LABELS = {
  done: "Done",
  failed: "Failed",
  locked: "Locked",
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
} as const satisfies Record<StatusKind, { size: number; viewBox: string; body: ReactNode }>;

export type StatusMarkProps = {
  kind: StatusKind;
  badge?: boolean;
  className?: string;
} & ({ decorative: true; label?: never } | { decorative?: false; label?: string });

/** Compact status glyph with an accessible name unless marked decorative. */
export function StatusMark({ kind, badge = false, className, decorative, label }: StatusMarkProps) {
  const labelId = useId();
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
      <svg
        width={size}
        height={size}
        viewBox={viewBox}
        fill="none"
        role="img"
        aria-labelledby={labelId}
      >
        <title id={labelId}>{name}</title>
        {body}
      </svg>
    </span>
  );
}
