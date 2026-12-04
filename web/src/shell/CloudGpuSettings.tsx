import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import {
  type CloudGpu,
  type CloudWorker,
  deployCloudWorker,
  getCloudGpu,
  getCloudWorker,
  saveCloudGuardrails,
  saveModalToken,
  saveWorkerStorage,
} from "../api/client";
import {
  formatHourlyRate,
  formatUsd,
  MAX_MAX_BATCH_COST_USD,
  MIN_MAX_BATCH_COST_USD,
  parseMaxBatchCostUsd,
} from "../lib/cloudCost";
import { useUnsavedForm } from "./settings";

const CLOUD_GPU_QUERY = ["cloud-gpu"];
const CLOUD_WORKER_QUERY = ["cloud-gpu", "worker"];

interface Field {
  name: string;
  label: string;
  secret?: boolean;
}

/** A write-only form: values go to the server and the fields clear once it accepts them. */
function SecretForm({
  label,
  fields,
  submit,
  working,
  save,
}: {
  label: string;
  fields: Field[];
  submit: string;
  working: string;
  save: (values: Record<string, string>) => Promise<string>;
}) {
  const unsavedFormRef = useUnsavedForm();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; message: string } | null>(null);

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const values = Object.fromEntries(
      fields.map(({ name }) => [name, String(data.get(name) ?? "").trim()]),
    );
    setBusy(true);
    setFeedback(null);
    try {
      setFeedback({ error: false, message: await save(values) });
      form.reset();
    } catch (error) {
      setFeedback({
        error: true,
        message: error instanceof Error ? error.message : "Could not save.",
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      ref={unsavedFormRef}
      onSubmit={(event) => void onSubmit(event)}
      method="post"
      autoComplete="off"
    >
      <fieldset className="settings-cloud-fields" aria-label={label} disabled={busy}>
        {fields.map((field) => (
          <label key={field.name}>
            {field.label}
            <input
              name={field.name}
              type={field.secret ? "password" : "text"}
              autoComplete="off"
              spellCheck={false}
              required
            />
          </label>
        ))}
      </fieldset>
      <div className="settings-row">
        <button className="button" type="submit" disabled={busy}>
          {busy ? working : submit}
        </button>
      </div>
      {feedback && (
        <p
          className={`settings-cloud-feedback${feedback.error ? " notice error" : ""}`}
          role={feedback.error ? "alert" : undefined}
          aria-live={feedback.error ? undefined : "polite"}
        >
          {feedback.message}
        </p>
      )}
    </form>
  );
}

function Step({ title, done, children }: { title: string; done: boolean; children: ReactNode }) {
  return (
    <li className="settings-gpu-step" data-done={done}>
      <h4>
        <span className="settings-gpu-mark" aria-label={done ? "Done" : "To do"}>
          {done ? "✓" : "○"}
        </span>
        {title}
      </h4>
      {children}
    </li>
  );
}

function deploymentText(worker: CloudWorker): string {
  switch (worker.deployment) {
    case "current":
      return `Deployed and up to date (${worker.expected_tag}).`;
    case "outdated":
      return `Deployed ${worker.deployed_tag ?? "an unknown version"}, but this app needs ${worker.expected_tag}. Redeploy.`;
    case "missing":
      return "Not deployed yet.";
  }
}

function telemetryStatus(gpu: CloudGpu): string {
  const rate = `${gpu.gpu} GPU (${formatHourlyRate(gpu.price_per_second_usd)})`;
  if (gpu.recorded_runs >= gpu.min_runs_for_median) {
    return `${rate} · Using median of ${gpu.recorded_runs} real ${gpu.recorded_runs === 1 ? "run" : "runs"}.`;
  }
  return `${rate} · Using fixed estimate until ${gpu.min_runs_for_median} cloud runs finish (${gpu.recorded_runs}/${gpu.min_runs_for_median} recorded).`;
}

export function CloudGpuSettings() {
  const queryClient = useQueryClient();
  const gpu = useQuery({
    queryKey: CLOUD_GPU_QUERY,
    queryFn: ({ signal }) => getCloudGpu(signal),
    retry: false,
    refetchInterval: (query) => (query.state.data?.deploy.state === "running" ? 2000 : false),
  });
  const profile = gpu.data?.modal_profile ?? null;
  const worker = useQuery({
    queryKey: CLOUD_WORKER_QUERY,
    queryFn: ({ signal }) => getCloudWorker(signal),
    enabled: profile !== null,
    retry: false,
    staleTime: 60_000,
  });
  const [replacingToken, setReplacingToken] = useState(false);
  const [deployError, setDeployError] = useState<string | null>(null);
  const serverLimit = gpu.data?.max_batch_cost_usd;
  const [limitDraft, setLimitDraft] = useState<{
    base: number | undefined;
    value: string;
  } | null>(null);
  const [savingLimit, setSavingLimit] = useState(false);
  const [limitFeedback, setLimitFeedback] = useState<{ error: boolean; message: string } | null>(
    null,
  );
  const limitValue =
    limitDraft !== null && limitDraft.base === serverLimit
      ? limitDraft.value
      : serverLimit !== undefined
        ? String(serverLimit)
        : "";
  const limitFormRef = useUnsavedForm(
    limitValue !== (serverLimit !== undefined ? String(serverLimit) : ""),
  );
  const deploy = gpu.data?.deploy;
  const deploying = deploy?.state === "running";

  const deployState = deploy?.state;
  useEffect(() => {
    if (deployState === "succeeded" || deployState === "failed") {
      void queryClient.invalidateQueries({ queryKey: CLOUD_WORKER_QUERY });
    }
  }, [deployState, queryClient]);

  const setGpu = (data: CloudGpu) => queryClient.setQueryData(CLOUD_GPU_QUERY, data);
  const startDeploy = async () => {
    setDeployError(null);
    try {
      const started = await deployCloudWorker();
      if (gpu.data) setGpu({ ...gpu.data, deploy: started });
    } catch (error) {
      setDeployError(error instanceof Error ? error.message : "Could not start the deploy.");
    }
  };
  const saveLimit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsed = parseMaxBatchCostUsd(limitValue);
    if (!parsed.ok) {
      setLimitFeedback({ error: true, message: parsed.error });
      return;
    }
    setSavingLimit(true);
    setLimitFeedback(null);
    try {
      const saved = await saveCloudGuardrails({ max_batch_cost_usd: parsed.value });
      await queryClient.cancelQueries({ queryKey: CLOUD_GPU_QUERY });
      setGpu(saved);
      setLimitDraft(null);
      setLimitFeedback({
        error: false,
        message: `Per-batch limit saved (${formatUsd(saved.max_batch_cost_usd)}).`,
      });
    } catch (error) {
      setLimitFeedback({
        error: true,
        message:
          error instanceof Error ? error.message : "Could not save the per-batch spending limit.",
      });
    } finally {
      setSavingLimit(false);
    }
  };

  const storageKeySaved = worker.data?.worker_storage_saved === true;
  const canDeploy = profile !== null && storageKeySaved && !deploying;

  return (
    <section>
      <h3>Cloud GPU</h3>
      <p className="settings-cloud-help">
        Run Player Tracking on a{" "}
        <a href="https://modal.com/" target="_blank" rel="noreferrer">
          Modal
        </a>{" "}
        GPU instead of this computer. It scales to zero, so you pay only while it tracks.
      </p>
      {gpu.isError && (
        <p className="settings-cloud-feedback notice error" role="alert">
          {gpu.error.message}
        </p>
      )}
      <ol className="settings-gpu-steps">
        <Step title="Modal account" done={profile !== null}>
          {profile !== null && !replacingToken ? (
            <div className="settings-row">
              <span>Connected to the {profile} workspace.</span>
              <button className="button" type="button" onClick={() => setReplacingToken(true)}>
                Use another token
              </button>
            </div>
          ) : (
            <>
              <p className="settings-cloud-help">
                Create a token in{" "}
                <a href="https://modal.com/settings/tokens" target="_blank" rel="noreferrer">
                  Modal's token settings
                </a>{" "}
                and paste both parts. It is saved in Modal's own <code>~/.modal.toml</code>.
              </p>
              <SecretForm
                label="Modal token"
                fields={[
                  { name: "token_id", label: "Token ID" },
                  { name: "token_secret", label: "Token secret", secret: true },
                ]}
                submit="Check and save token"
                working="Checking token…"
                save={async (values) => {
                  const saved = await saveModalToken({
                    token_id: values.token_id ?? "",
                    token_secret: values.token_secret ?? "",
                  });
                  setGpu(saved);
                  setReplacingToken(false);
                  await queryClient.invalidateQueries({ queryKey: CLOUD_WORKER_QUERY });
                  return `Token saved for the ${saved.modal_profile ?? "Modal"} workspace.`;
                }}
              />
            </>
          )}
        </Step>
        <Step title="Cloud storage" done={gpu.data?.storage_ready === true}>
          <p className="settings-cloud-help">
            {gpu.data?.storage_ready
              ? "The bucket above is ready for footage and results."
              : "Set up Cloud storage above first."}
          </p>
        </Step>
        <Step title="Worker storage key" done={storageKeySaved}>
          <p className="settings-cloud-help">
            The worker uses its own R2 key. Create a second Object Read &amp; Write token for the
            same bucket. It is sent to Modal as a Secret and not kept on this computer.
          </p>
          {profile !== null && worker.isSuccess && (
            <p className="settings-cloud-status">
              {storageKeySaved ? "Saved in Modal." : "Not saved yet."}
            </p>
          )}
          {profile !== null && gpu.data?.storage_ready && (
            <SecretForm
              label="Worker R2 key"
              fields={[
                { name: "access_key_id", label: "Worker access key ID", secret: true },
                { name: "secret_access_key", label: "Worker secret access key", secret: true },
              ]}
              submit={storageKeySaved ? "Replace in Modal" : "Check and save to Modal"}
              working="Checking bucket…"
              save={async (values) => {
                const saved = await saveWorkerStorage({
                  access_key_id: values.access_key_id ?? "",
                  secret_access_key: values.secret_access_key ?? "",
                });
                queryClient.setQueryData(CLOUD_WORKER_QUERY, saved);
                return "Bucket reached and key saved to Modal.";
              }}
            />
          )}
        </Step>
        <Step title="Worker" done={worker.data?.deployment === "current" && !deploying}>
          {profile === null ? (
            <p className="settings-cloud-help">Connect a Modal account first.</p>
          ) : worker.isPending ? (
            <p className="settings-cloud-status" aria-live="polite">
              Checking the deployed worker…
            </p>
          ) : worker.isError ? (
            <p className="settings-cloud-feedback notice error" role="alert">
              {worker.error.message}
            </p>
          ) : (
            <p className="settings-cloud-status" aria-live="polite">
              {deploymentText(worker.data)}
            </p>
          )}
          <div className="settings-row">
            <span>{deploying ? "Deploying. The first build takes a few minutes." : null}</span>
            <button
              className="button"
              type="button"
              disabled={!canDeploy}
              onClick={() => void startDeploy()}
            >
              {deploying
                ? "Deploying…"
                : worker.data?.deployment === "current" || worker.data?.deployment === "outdated"
                  ? "Redeploy worker"
                  : "Deploy worker"}
            </button>
          </div>
          {deployError && (
            <p className="settings-cloud-feedback notice error" role="alert">
              {deployError}
            </p>
          )}
          {deploy && deploy.state !== "idle" && deploy.log.length > 0 && (
            <pre className="settings-gpu-log" aria-label="Deploy output">
              {deploy.log.join("\n")}
            </pre>
          )}
          {deploy?.state === "failed" && (
            <p className="settings-cloud-feedback notice error" role="alert">
              The deploy failed. The output above says why.
            </p>
          )}
        </Step>
      </ol>
      <div className="settings-gpu-guardrails">
        <h4>Spending guardrails</h4>
        <form
          ref={limitFormRef}
          onSubmit={(event) => void saveLimit(event)}
          method="post"
          autoComplete="off"
          noValidate
        >
          <div className="settings-gpu-limit-row">
            <label>
              Per-batch spending limit (USD)
              <input
                name="max_batch_cost_usd"
                type="number"
                inputMode="decimal"
                min={MIN_MAX_BATCH_COST_USD}
                max={MAX_MAX_BATCH_COST_USD}
                step="any"
                value={limitValue}
                disabled={savingLimit}
                onChange={(event) => {
                  setLimitDraft({ base: serverLimit, value: event.target.value });
                  if (limitFeedback !== null) setLimitFeedback(null);
                }}
              />
            </label>
            <button className="button" type="submit" disabled={savingLimit}>
              {savingLimit ? "Saving…" : "Save limit"}
            </button>
          </div>
          {limitFeedback && (
            <p
              className={`settings-cloud-feedback${limitFeedback.error ? " notice error" : ""}`}
              role={limitFeedback.error ? "alert" : undefined}
              aria-live={limitFeedback.error ? undefined : "polite"}
            >
              {limitFeedback.message}
            </p>
          )}
        </form>
        {gpu.data && <p className="settings-cloud-help">{telemetryStatus(gpu.data)}</p>}
        <p className="settings-cloud-help">
          Checked per cloud submission, not across active queue items. Set a monthly spend limit
          (for example, $20/month) in your{" "}
          <a href="https://modal.com/settings" target="_blank" rel="noreferrer">
            Modal workspace settings
          </a>{" "}
          as a cumulative backstop; pb-tokei does not manage Modal's workspace budget.
        </p>
      </div>
    </section>
  );
}
