import { type ReactNode, useState } from "react";

export interface SplitActionOption<T extends string> {
  readonly value: T;
  readonly label: string;
}

type SplitActionBaseProps<T extends string> = {
  label: ReactNode;
  disabled?: boolean;
  options: readonly [SplitActionOption<T>, ...SplitActionOption<T>[]];
  selectLabel: string;
  selectDisabled?: boolean;
  onAction: (value: T) => void;
  className?: string;
};

type SplitActionControlledProps<T extends string> = SplitActionBaseProps<T> & {
  value: T;
  onValueChange: (value: T) => void;
  defaultValue?: never;
};

type SplitActionUncontrolledProps<T extends string> = SplitActionBaseProps<T> & {
  defaultValue?: T;
  value?: never;
  onValueChange?: (value: T) => void;
};

export type SplitActionProps<T extends string> =
  | SplitActionControlledProps<T>
  | SplitActionUncontrolledProps<T>;

/** Primary action button joined to a native select that picks its mode or target. */
export function SplitAction<T extends string>(props: SplitActionProps<T>) {
  const [internalValue, setInternalValue] = useState<T>(
    props.defaultValue ?? props.options[0].value,
  );
  const currentValue: T = props.value ?? internalValue;
  const isControlled = props.value !== undefined;

  return (
    <span className={props.className ? `split-action ${props.className}` : "split-action"}>
      <button type="button" disabled={props.disabled} onClick={() => props.onAction(currentValue)}>
        {props.label}
      </button>
      <select
        aria-label={props.selectLabel}
        disabled={props.selectDisabled}
        value={currentValue}
        onChange={(event) => {
          const matched = props.options.find(
            (option) => option.value === event.currentTarget.value,
          );
          if (!matched) return;
          if (!isControlled) setInternalValue(matched.value);
          props.onValueChange?.(matched.value);
        }}
      >
        {props.options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </span>
  );
}
