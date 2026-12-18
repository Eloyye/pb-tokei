import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { getBallModel, saveBallModel } from "../api/client";

const BALL_MODEL_QUERY = ["ball-model"];

export function BallModelSettings() {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: BALL_MODEL_QUERY,
    queryFn: ({ signal }) => getBallModel(signal),
    retry: false,
  });
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; message: string } | null>(null);
  const data = query.data;

  const choose = async (model: string) => {
    setSaving(true);
    setFeedback(null);
    try {
      const saved = await saveBallModel(model);
      await queryClient.cancelQueries({ queryKey: BALL_MODEL_QUERY });
      queryClient.setQueryData(BALL_MODEL_QUERY, saved);
      void queryClient.invalidateQueries({ queryKey: ["ball-tracking"] });
      void queryClient.invalidateQueries({ queryKey: ["ball-labels"] });
      void queryClient.invalidateQueries({ queryKey: ["ball-proposals"] });
      setFeedback({ error: false, message: `Using ${saved.active}.` });
    } catch (error) {
      setFeedback({
        error: true,
        message: error instanceof Error ? error.message : "Could not save ball model.",
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <section>
      <h3>Ball model</h3>
      <p className="settings-cloud-help">
        Choose the registered ball model used for ball tracking, cached points, events, and Label
        ball proposals. This setting is shared with <code>pb-tokei ball-model use</code>.
      </p>
      {query.isError ? (
        <p className="settings-cloud-feedback notice error" role="alert">
          {query.error.message}
        </p>
      ) : !data ? (
        <p className="settings-cloud-status" aria-live="polite">
          Loading ball models…
        </p>
      ) : (
        <>
          {data.warning && (
            <div className="settings-ball-warning notice" role="alert">
              <p>{data.warning}</p>
              <button
                type="button"
                className="button"
                disabled={saving}
                onClick={() => void choose(data.default)}
              >
                Use default
              </button>
            </div>
          )}
          <label className="settings-row">
            Ball model
            <select
              value={data.active}
              disabled={saving}
              onChange={(event) => void choose(event.currentTarget.value)}
            >
              {data.models.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.id} (threshold {option.threshold.toFixed(2)}
                  {option.default ? ", default" : ""})
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      {feedback && (
        <p
          className={`settings-cloud-feedback${feedback.error ? " notice error" : ""}`}
          role={feedback.error ? "alert" : undefined}
          aria-live={feedback.error ? undefined : "polite"}
        >
          {feedback.message}
        </p>
      )}
    </section>
  );
}
