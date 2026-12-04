import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import {
  type CloudStorageCredentials,
  type CloudStorageSettings as StorageStatus,
  getCloudStorage,
  removeCloudStorage,
  saveCloudStorage,
} from "../api/client";
import { useUnsavedForm } from "./settings";

const CLOUD_STORAGE_QUERY = ["cloud-storage"];

function storageStatus(settings: StorageStatus | undefined) {
  switch (settings?.source) {
    case "saved":
      return `Credentials saved for ${settings.bucket}.`;
    case "environment":
      return `Using environment credentials for ${settings.bucket}.`;
    case "invalid_environment":
      return "Environment credentials are invalid. Check the PB_TOKEI_R2_* variables or save credentials here.";
    case "invalid_saved":
      return "Saved R2 credentials could not be loaded. Replace or remove them.";
    case "unconfigured":
      return "No bucket configured.";
    default:
      return "Loading cloud storage settings…";
  }
}

export function CloudStorageSettings() {
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: CLOUD_STORAGE_QUERY,
    queryFn: ({ signal }) => getCloudStorage(signal),
    retry: false,
  });
  const unsavedFormRef = useUnsavedForm();
  const [working, setWorking] = useState<"saving" | "removing" | null>(null);
  const [feedback, setFeedback] = useState<{ error: boolean; message: string } | null>(null);
  const source = status.data?.source;

  const update = async (
    action: NonNullable<typeof working>,
    request: () => Promise<StorageStatus>,
  ) => {
    setWorking(action);
    setFeedback(null);
    try {
      const settings = await request();
      await queryClient.cancelQueries({ queryKey: CLOUD_STORAGE_QUERY });
      queryClient.setQueryData(CLOUD_STORAGE_QUERY, settings);
      void queryClient.invalidateQueries({ queryKey: ["cloud-gpu"], exact: true });
      setFeedback({
        error: false,
        message:
          action === "saving"
            ? "Bucket reached and credentials saved."
            : "Saved credentials removed.",
      });
      return true;
    } catch (error) {
      setFeedback({
        error: true,
        message:
          error instanceof Error ? error.message : "Could not update cloud storage settings.",
      });
      return false;
    } finally {
      setWorking(null);
    }
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const read = (field: keyof CloudStorageCredentials) => String(values.get(field) ?? "").trim();
    const saved = await update("saving", () =>
      saveCloudStorage({
        account_id: read("account_id"),
        bucket: read("bucket"),
        access_key_id: read("access_key_id"),
        secret_access_key: read("secret_access_key"),
      }),
    );
    if (saved) form.reset();
  };

  return (
    <section>
      <h3>Cloud storage</h3>
      {status.isError ? (
        <p className="settings-cloud-feedback notice error" role="alert">
          {status.error.message}
        </p>
      ) : (
        <p className="settings-cloud-status" aria-live="polite">
          {storageStatus(status.data)}
        </p>
      )}
      <p className="settings-cloud-help">
        Create a private R2 bucket in the{" "}
        <a href="https://dash.cloudflare.com/" target="_blank" rel="noreferrer">
          Cloudflare dashboard
        </a>
        . Set a 14-day expiry for <code>footage/</code> and create an Object Read &amp; Write token
        scoped to that bucket.
      </p>
      <form
        ref={unsavedFormRef}
        onSubmit={(event) => void submit(event)}
        method="post"
        autoComplete="off"
      >
        <fieldset
          className="settings-cloud-fields"
          aria-label="R2 credentials"
          disabled={working !== null}
        >
          <label>
            Cloudflare account ID
            <input name="account_id" placeholder="32-character ID" spellCheck={false} required />
          </label>
          <label>
            Bucket name
            <input name="bucket" placeholder="pb-tokei-footage" spellCheck={false} required />
          </label>
          <label>
            Access key ID
            <input name="access_key_id" type="password" autoComplete="off" required />
          </label>
          <label>
            Secret access key
            <input name="secret_access_key" type="password" autoComplete="off" required />
          </label>
        </fieldset>
        <div className="settings-row">
          <button className="button" type="submit" disabled={working !== null}>
            {working === "saving" ? "Checking bucket…" : "Check and save"}
          </button>
          {(source === "saved" || source === "invalid_saved") && (
            <button
              className="button"
              type="button"
              disabled={working !== null}
              onClick={() => void update("removing", removeCloudStorage)}
            >
              {working === "removing" ? "Removing…" : "Remove saved credentials"}
            </button>
          )}
        </div>
      </form>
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
