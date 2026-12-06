import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { type RuleIssue, ruleIssueTone } from "../lib/ruleChecks";

export const RuleIssueAction = createContext<
  ((issue: RuleIssue, note: string | null) => Promise<void>) | null
>(null);

export function RuleIssueBadge({
  issue,
  children,
  onSelect,
}: {
  issue: RuleIssue;
  children?: ReactNode;
  onSelect?: () => void;
}) {
  const changeFlag = useContext(RuleIssueAction);
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const noteInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editing) noteInput.current?.focus();
  }, [editing]);
  const flag = issue.falsePositive;
  const save = async () => {
    if (!changeFlag || saving) return;
    setSaving(true);
    setError(null);
    try {
      await changeFlag(issue, flag ? null : note.trim());
      setEditing(false);
      setNote("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn't save the rule check flag.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={`badge ${ruleIssueTone(issue)}`}>
      <div className="badge-content">
        {onSelect ? (
          <button className="issue-link" type="button" onClick={onSelect}>
            {children ?? issue.message}
          </button>
        ) : (
          <span>{children ?? issue.message}</span>
        )}
        {flag && (
          <span className="issue-flag-note">
            <strong>false positive</strong>
            {flag.note && ` · ${flag.note}`}
          </span>
        )}
        {editing && changeFlag && !flag && (
          <form
            className="issue-flag-form"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <input
              aria-label="False positive note (optional)"
              placeholder="Optional note"
              ref={noteInput}
              maxLength={240}
              value={note}
              onChange={(event) => setNote(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.stopPropagation();
                  setEditing(false);
                  setError(null);
                }
              }}
            />
            <button type="submit" disabled={saving}>
              Save flag
            </button>
            <button
              type="button"
              onClick={() => {
                setEditing(false);
                setError(null);
              }}
              disabled={saving}
            >
              Cancel
            </button>
          </form>
        )}
        {error && <span role="alert">{error}</span>}
      </div>
      {changeFlag && (!editing || flag) && (
        <button
          type="button"
          className="issue-flag-action"
          title={flag ? "Remove false positive flag" : "Flag as false positive"}
          disabled={saving}
          onClick={() => {
            if (flag) void save();
            else setEditing(true);
          }}
        >
          {flag ? "Unflag" : "Flag"}
        </button>
      )}
    </div>
  );
}
