export function RulebookField({
  options,
  value,
  onChange,
  disabled = false,
}: {
  options: readonly string[];
  value?: string;
  onChange?: (value: string) => void;
  disabled?: boolean;
}) {
  // Keep a stored Rulebook visible even when this version of the app lacks its definition.
  const ids = value && !options.includes(value) ? [value, ...options] : options;
  return (
    <label className="new-match-field">
      Rulebook
      <select
        value={value ?? options[0] ?? ""}
        disabled={disabled || !onChange || ids.length === 0}
        onChange={(event) => onChange?.(event.target.value)}
      >
        {ids.length === 0 && <option value="">Choose a Tour first</option>}
        {ids.map((id) => (
          <option key={id} value={id}>
            {id}
          </option>
        ))}
      </select>
    </label>
  );
}
