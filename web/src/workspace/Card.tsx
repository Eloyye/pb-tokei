import { type ReactNode, useId, useState } from "react";
import { Chevron, Fold } from "./Fold";

type CardBaseProps = {
  header: ReactNode;
  summary?: ReactNode;
  label?: string;
  leading?: ReactNode;
  actions?: ReactNode;
  banner?: ReactNode;
  className?: string;
  children: ReactNode;
};

type CardStaticProps = CardBaseProps & {
  collapsible?: false;
  open?: never;
  defaultOpen?: never;
  onOpenChange?: never;
  toggleLabel?: never;
};

type CardControlledProps = CardBaseProps & {
  collapsible?: true;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  toggleLabel?: string;
  defaultOpen?: never;
};

type CardUncontrolledProps = CardBaseProps & {
  collapsible: true;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  toggleLabel?: string;
  open?: never;
};

export type CardProps = CardStaticProps | CardControlledProps | CardUncontrolledProps;

/**
 * Rounded card container with a header, optional summary and banner, and optional chevron collapse.
 * Uncontrolled collapsible cards start open unless `defaultOpen` is `false`.
 */
export function Card(props: CardProps) {
  const bodyId = useId();
  const [internalOpen, setInternalOpen] = useState(props.defaultOpen ?? true);

  const isControlled = props.open !== undefined;
  const isCollapsible = props.collapsible === true || isControlled;
  const open = isControlled ? props.open : internalOpen;

  const sectionLabel = props.label ?? (typeof props.header === "string" ? props.header : undefined);
  const toggleLabel =
    props.toggleLabel ?? (sectionLabel ? `Toggle ${sectionLabel}` : "Toggle section");

  const toggle = () => {
    const next = !open;
    if (!isControlled) setInternalOpen(next);
    props.onOpenChange?.(next);
  };

  return (
    <section
      className={props.className ? `card ${props.className}` : "card"}
      aria-label={sectionLabel}
    >
      <div className="card-head">
        {props.leading}
        <span className="card-title">
          <span>{props.header}</span>
          {props.summary !== undefined && props.summary !== null && props.summary !== false && (
            <span className="card-summary">{props.summary}</span>
          )}
        </span>
        {props.actions !== undefined && props.actions !== null && props.actions !== false && (
          <span className="card-actions">{props.actions}</span>
        )}
        {isCollapsible && (
          <button
            type="button"
            className="card-toggle"
            aria-label={toggleLabel}
            aria-expanded={open}
            aria-controls={bodyId}
            onClick={toggle}
          >
            <Chevron open={open} />
          </button>
        )}
      </div>
      {props.banner}
      {isCollapsible ? (
        <Fold open={open} id={bodyId}>
          {props.children}
        </Fold>
      ) : (
        props.children
      )}
    </section>
  );
}
