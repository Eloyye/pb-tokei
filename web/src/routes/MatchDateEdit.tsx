import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type ChangeEvent, useEffect, useRef, useState } from "react";
import { getTabRallyLog, type Match, type MatchDetail, updateMatch } from "../api/client";
import { isValidMatchDate } from "./matchDate";
import { teamsLabel } from "./teams";

/** Saves a valid date immediately, in order, then reloads the list in its new date order. */
export function MatchDateEdit({ match }: { match: Match }) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const save = useMutation({
    scope: { id: `match-date-${match.id}` },
    mutationFn: ({ date, rallyLog }: { date: string; rallyLog: string | null }) =>
      updateMatch(match.id, { date }, { rallyLog }),
    onSuccess: ({ id, date }, { rallyLog }) => {
      if (getTabRallyLog() !== rallyLog) return;
      queryClient.setQueryData<Match[]>(["matches"], (current) =>
        current?.map((item) => (item.id === id ? { ...item, date } : item)),
      );
      queryClient.setQueryData<MatchDetail>(
        ["matches", id],
        (current) => current && { ...current, date },
      );
      void queryClient.invalidateQueries({ queryKey: ["matches"], exact: true });
    },
  });

  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing]);

  const displayed = (save.isPending ? save.variables.date : null) ?? match.date;
  const label = `Date for ${teamsLabel(match)}`;
  const error = save.error?.message;

  function finishEditing() {
    setEditing(false);
    setDraft(null);
  }

  function changeDate(event: ChangeEvent<HTMLInputElement>) {
    const value = event.target.value;
    setDraft(value);
    if (!isValidMatchDate(value) || value === displayed) return;
    save.mutate({ date: value, rallyLog: getTabRallyLog() }, { onError: () => setDraft(null) });
  }

  return (
    <>
      {editing ? (
        <input
          ref={inputRef}
          type="date"
          className="home-date-input mono"
          aria-label={label}
          aria-invalid={error ? true : undefined}
          aria-busy={save.isPending || undefined}
          value={draft ?? displayed ?? ""}
          required
          onChange={changeDate}
          onBlur={finishEditing}
          onKeyDown={(event) => {
            if (event.key === "Escape" || event.key === "Enter") {
              event.preventDefault();
              finishEditing();
            }
          }}
        />
      ) : (
        <button
          type="button"
          className="home-date-button mono"
          aria-label={label}
          aria-busy={save.isPending || undefined}
          title={error ?? (displayed === null ? "Set Match date" : "Edit Match date")}
          onClick={() => setEditing(true)}
        >
          {displayed ?? "—"}
        </button>
      )}
      {error && (
        <span className="home-date-error" role="alert">
          {error}
        </span>
      )}
    </>
  );
}
