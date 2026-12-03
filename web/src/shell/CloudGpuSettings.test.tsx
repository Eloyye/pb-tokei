// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudGpu, CloudWorker } from "../api/client";
import { CloudGpuSettings } from "./CloudGpuSettings";

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return {
    ...actual,
    getCloudGpu: vi.fn<typeof actual.getCloudGpu>(),
    getCloudWorker: vi.fn<typeof actual.getCloudWorker>(),
    saveModalToken: vi.fn<typeof actual.saveModalToken>(),
    saveWorkerStorage: vi.fn<typeof actual.saveWorkerStorage>(),
    deployCloudWorker: vi.fn<typeof actual.deployCloudWorker>(),
  };
});

import {
  deployCloudWorker,
  getCloudGpu,
  getCloudWorker,
  saveModalToken,
  saveWorkerStorage,
} from "../api/client";

const IDLE: CloudGpu["deploy"] = { state: "idle", log: [] };
const CONNECTED: CloudGpu = { modal_profile: "team", storage_ready: true, deploy: IDLE };
const WORKER: CloudWorker = {
  worker_storage_saved: true,
  deployment: "current",
  deployed_tag: "m2-p1-models",
  expected_tag: "m2-p1-models",
};

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function renderSettings() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <CloudGpuSettings />
    </QueryClientProvider>,
  );
}

function step(title: string) {
  return screen.getByRole("heading", { name: new RegExp(title) });
}

describe("CloudGpuSettings", () => {
  it("connects a Modal account from a pasted token, then checks the worker", async () => {
    vi.mocked(getCloudGpu).mockResolvedValue({ ...CONNECTED, modal_profile: null });
    vi.mocked(saveModalToken).mockResolvedValueOnce(CONNECTED);
    vi.mocked(getCloudWorker).mockResolvedValue({
      ...WORKER,
      worker_storage_saved: false,
      deployment: "missing",
      deployed_tag: null,
    });
    renderSettings();

    await screen.findByText("Connect a Modal account first.");
    expect(getCloudWorker).not.toHaveBeenCalled();
    const secret = screen.getByLabelText<HTMLInputElement>("Token secret");
    expect(secret.type).toBe("password");
    fireEvent.input(screen.getByLabelText("Token ID"), { target: { value: "ak-token" } });
    fireEvent.input(secret, { target: { value: "as-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Check and save token" }));

    await screen.findByText("Connected to the team workspace.");
    expect(saveModalToken).toHaveBeenCalledWith({
      token_id: "ak-token",
      token_secret: "as-secret",
    });
    expect(step("Modal account").textContent).toContain("✓");
    await screen.findByText("Not deployed yet.");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Deploy worker" }).disabled).toBe(
      true,
    );
  });

  it("saves the worker key to Modal, which unlocks Deploy", async () => {
    vi.mocked(getCloudGpu).mockResolvedValue(CONNECTED);
    vi.mocked(getCloudWorker).mockResolvedValue({
      ...WORKER,
      worker_storage_saved: false,
      deployment: "missing",
      deployed_tag: null,
    });
    vi.mocked(saveWorkerStorage)
      .mockRejectedValueOnce(new Error("Could not verify access to the R2 bucket."))
      .mockResolvedValueOnce({
        ...WORKER,
        deployment: "missing",
        deployed_tag: null,
      });
    renderSettings();

    await screen.findByText("Not saved yet.");
    const access = screen.getByLabelText<HTMLInputElement>("Worker access key ID");
    fireEvent.input(access, { target: { value: "worker-access" } });
    fireEvent.input(screen.getByLabelText("Worker secret access key"), {
      target: { value: "worker-secret" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check and save to Modal" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not verify access to the R2 bucket.",
    );
    expect(access.value).toBe("worker-access");

    fireEvent.click(screen.getByRole("button", { name: "Check and save to Modal" }));
    await screen.findByText("Bucket reached and key saved to Modal.");
    expect(access.value).toBe("");
    expect(screen.getByText("Saved in Modal.")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Deploy worker" }).disabled).toBe(
      false,
    );
  });

  it("redeploys an outdated worker and shows its output until it is current", async () => {
    vi.mocked(getCloudGpu).mockResolvedValue(CONNECTED);
    vi.mocked(getCloudWorker)
      .mockResolvedValueOnce({ ...WORKER, deployment: "outdated", deployed_tag: "m1-p1-models" })
      .mockResolvedValue(WORKER);
    vi.mocked(deployCloudWorker).mockResolvedValueOnce({
      state: "running",
      log: ["Building image"],
    });
    renderSettings();

    await screen.findByText(/Deployed m1-p1-models, but this app needs m2-p1-models/);
    vi.mocked(getCloudGpu).mockResolvedValue({
      ...CONNECTED,
      deploy: { state: "succeeded", log: ["Building image", "App deployed"] },
    });
    fireEvent.click(screen.getByRole("button", { name: "Redeploy worker" }));

    await screen.findByRole("button", { name: "Deploying…" });
    expect(screen.getByLabelText("Deploy output").textContent).toBe("Building image");
    await screen.findByText("Deployed and up to date (m2-p1-models).", undefined, {
      timeout: 4000,
    });
    expect(screen.getByLabelText("Deploy output").textContent).toContain("App deployed");
    await waitFor(() => expect(step("Worker$").textContent).toContain("✓"));
  });

  it("shows why the worker check failed", async () => {
    vi.mocked(getCloudGpu).mockResolvedValue(CONNECTED);
    vi.mocked(getCloudWorker).mockRejectedValue(new Error("AuthError: Token is invalid"));
    renderSettings();

    expect((await screen.findByRole("alert")).textContent).toBe("AuthError: Token is invalid");
  });
});
