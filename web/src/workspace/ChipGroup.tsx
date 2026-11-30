import type { KeyboardEvent, ReactNode, Ref } from "react";
import type { Fact } from "../lib/rallyLog";

export interface ChipOption<T> {
  value: T;
  label: ReactNode;
  title?: string;
  shortcut?: { hint: string; key: string };
  dimmed?: boolean;
  keepFocusOnMouseDown?: boolean;
}

/** Inline enum editor. Activating the checked chip clears the fact. */
export function ChipGroup<T extends string | boolean>({
  label,
  fact,
  options,
  onChoose,
  onKeyDown,
  groupRef,
}: {
  label: string;
  fact: Fact<T>;
  options: readonly ChipOption<T>[];
  onChoose: (value: T | null) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLSpanElement>) => void;
  groupRef?: Ref<HTMLSpanElement>;
}) {
  const selected = options.findIndex(({ value }) => value === fact.value);
  return (
    <span
      ref={groupRef}
      className="chip-group"
      role="radiogroup"
      aria-label={label}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        if (!event.shiftKey && (event.key === "Enter" || event.key === " ")) {
          // Keep native button activation ahead of the workspace's shortcuts.
          event.stopPropagation();
          return;
        }
        if (!event.shiftKey) {
          const radios = Array.from(event.currentTarget.querySelectorAll("button"));
          const index = radios.findIndex((radio) => radio === event.target);
          const direction = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
          let next: number | undefined;
          if (direction !== undefined) next = (index + direction + radios.length) % radios.length;
          if (event.key === "Home") next = 0;
          if (event.key === "End") next = radios.length - 1;
          if (next !== undefined) {
            event.preventDefault();
            radios[next]?.focus();
            return;
          }
        }
        onKeyDown?.(event);
      }}
    >
      {options.map((option, index) => {
        const { value, label: name, title, shortcut, dimmed, keepFocusOnMouseDown } = option;
        const checked = index === selected;
        // A native radio cannot clear itself when activated again.
        /* oxlint-disable jsx-a11y/prefer-tag-over-role */
        return (
          <button
            key={String(value)}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-keyshortcuts={shortcut?.key}
            title={title}
            tabIndex={index === Math.max(0, selected) ? 0 : -1}
            className={`choice-chip${checked ? ` cert-${fact.certainty}` : ""}${dimmed ? " dimmed" : ""}`}
            onMouseDown={keepFocusOnMouseDown ? (event) => event.preventDefault() : undefined}
            onClick={(event) => {
              if (event.detail > 0) event.currentTarget.blur();
              onChoose(checked ? null : value);
            }}
          >
            <span className="chip-label">{name}</span>
            {shortcut && <kbd>{shortcut.hint}</kbd>}
          </button>
        );
        /* oxlint-enable jsx-a11y/prefer-tag-over-role */
      })}
    </span>
  );
}
