import { type ReactNode, useId, useState } from "react";

type FoldPanelProps = {
  open: boolean;
  id?: string;
  children: ReactNode;
  label?: never;
  leading?: never;
  showLabel?: never;
  hideLabel?: never;
  defaultOpen?: never;
  onOpenChange?: never;
};

type FoldDisclosureBase = {
  label: ReactNode;
  leading?: ReactNode;
  showLabel?: string;
  hideLabel?: string;
  id?: string;
  children: ReactNode;
};

type FoldControlledDisclosureProps = FoldDisclosureBase & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaultOpen?: never;
};

type FoldUncontrolledDisclosureProps = FoldDisclosureBase & {
  open?: never;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
};

export type FoldProps =
  | FoldPanelProps
  | FoldControlledDisclosureProps
  | FoldUncontrolledDisclosureProps;

/** Rotating disclosure chevron. */
export function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      className={`chevron${open ? " open" : ""}`}
      width="12"
      height="12"
      viewBox="0 0 14 14"
      fill="none"
      aria-hidden="true"
    >
      <path d="M3.5 5.5l3.5 3.5 3.5-3.5" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );
}

/**
 * Animates open and shut; shut, its content leaves the tab order and the accessibility tree.
 * Renders a full-width disclosure bar when `label` is provided, starting closed unless
 * `defaultOpen` is `true`.
 */
export function Fold(props: FoldProps) {
  const generatedId = useId();
  const [internalOpen, setInternalOpen] = useState(props.defaultOpen ?? false);

  const isDisclosure = "label" in props && props.label !== undefined;
  const isControlled = props.open !== undefined;
  const open = isControlled ? props.open : internalOpen;
  const panelId = props.id ?? (isDisclosure ? generatedId : undefined);
  const panel = (
    <div id={panelId} className={`fold${open ? " open" : ""}`} aria-hidden={!open} inert={!open}>
      <div>{props.children}</div>
    </div>
  );

  if (!("label" in props) || props.label === undefined) return panel;

  const showLabel = props.showLabel ?? "Show";
  const hideLabel = props.hideLabel ?? "Hide";

  const toggle = () => {
    const next = !open;
    if (!isControlled) setInternalOpen(next);
    props.onOpenChange?.(next);
  };

  return (
    <>
      <button
        type="button"
        className="fold-bar"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={toggle}
      >
        {props.leading}
        <span className="fold-label">{props.label}</span>
        <span className="fold-toggle">
          {open ? hideLabel : showLabel}
          <Chevron open={open} />
        </span>
      </button>
      {panel}
    </>
  );
}
