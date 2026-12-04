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
    saveCloudGuardrails: vi.fn<typeof actual.saveCloudGuardrails>(),
    saveModalToken: vi.fn<typeof actual.saveModalToken>(),
    saveWorkerStorage: vi.fn<typeof actual.saveWorkerStorage>(),
    deployCloudWorker: vi.fn<typeof actual.deployCloudWorker>(),
  };
});

import {
  deployCloudWorker,
  getCloudGpu,
  getCloudWorker,
  saveCloudGuardrails,
  saveModalToken,
  saveWorkerStorage,
} from "../api/client";

const IDLE: CloudGpu["deploy"] = { state: "idle", log: [] };
const CONNECTED: CloudGpu = {
  modal_profile: "team",
  storage_ready: true,
  deploy: IDLE,
  gpu: "L4",
  price_per_second_usd: 0.000222,
  max_batch_cost_usd: 2,
  recorded_runs: 0,
  min_runs_for_median: 5,
};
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
  const view = render(
    <QueryClientProvider client={queryClient}>
      <CloudGpuSettings />
    </QueryClientProvider>,
  );
  return { ...view, queryClient };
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

  it("displays GPU rate, fixed-vs-median telemetry status, and Modal backstop link", async () => {
    vi.mocked(getCloudGpu).mockResolvedValue({ ...CONNECTED, recorded_runs: 2 });
    vi.mocked(getCloudWorker).mockResolvedValue(WORKER);
    const { unmount } = renderSettings();

    const limitInput = screen.getByLabelText<HTMLInputElement>("Per-batch spending limit (USD)");
    await waitFor(() => expect(limitInput.value).toBe("2"));
    expect(
      screen.getByText(
        "L4 GPU ($0.80/hr) · Using fixed estimate until 5 cloud runs finish (2/5 recorded).",
      ),
    ).toBeTruthy();
    const modalLink = screen.getByRole("link", { name: "Modal workspace settings" });
    expect(modalLink.getAttribute("href")).toBe("https://modal.com/settings");
    expect(screen.getByText(/\$20\/month/)).toBeTruthy();
    unmount();

    vi.mocked(getCloudGpu).mockResolvedValue({
      ...CONNECTED,
      recorded_runs: 7,
      max_batch_cost_usd: 4.5,
    });
    renderSettings();

    await waitFor(() =>
      expect(screen.getByLabelText<HTMLInputElement>("Per-batch spending limit (USD)").value).toBe(
        "4.5",
      ),
    );
    expect(screen.getByText("L4 GPU ($0.80/hr) · Using median of 7 real runs.")).toBeTruthy();
  });

  it("saves a new per-batch limit and updates the displayed value and query cache", async () => {
    vi.mocked(getCloudGpu).mockResolvedValue(CONNECTED);
    vi.mocked(getCloudWorker).mockResolvedValue(WORKER);
    const updated: CloudGpu = { ...CONNECTED, max_batch_cost_usd: 5 };
    vi.mocked(saveCloudGuardrails).mockResolvedValueOnce(updated);
    const { queryClient } = renderSettings();

    const input = screen.getByLabelText<HTMLInputElement>("Per-batch spending limit (USD)");
    await waitFor(() => expect(input.value).toBe("2"));

    fireEvent.change(input, { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "Save limit" }));

    await screen.findByText("Per-batch limit saved ($5.00).");
    expect(saveCloudGuardrails).toHaveBeenCalledWith({ max_batch_cost_usd: 5 });
    expect(input.value).toBe("5");
    expect(queryClient.getQueryData(["cloud-gpu"])).toEqual(updated);
  });

  it("validates invalid per-batch limits locally and surfaces server save failures", async () => {
    vi.mocked(getCloudGpu).mockResolvedValue(CONNECTED);
    vi.mocked(getCloudWorker).mockResolvedValue(WORKER);
    vi.mocked(saveCloudGuardrails).mockRejectedValueOnce(
      new Error("Could not save the cloud guardrails on this computer."),
    );
    renderSettings();

    const input = screen.getByLabelText<HTMLInputElement>("Per-batch spending limit (USD)");
    await waitFor(() => expect(input.value).toBe("2"));

    fireEvent.change(input, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save limit" }));
    expect(screen.getByRole("alert").textContent).toBe(
      "Enter a per-batch spending limit between $0.01 and $1000.00.",
    );
    expect(saveCloudGuardrails).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Save limit" }));
    expect(screen.getByRole("alert").textContent).toBe(
      "Enter a per-batch spending limit between $0.01 and $1000.00.",
    );
    expect(saveCloudGuardrails).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "10" } });
    fireEvent.click(screen.getByRole("button", { name: "Save limit" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not save the cloud guardrails on this computer.",
    );
    expect(input.value).toBe("10");
  });

  it("keeps the per-batch limit form usable to recover when getCloudGpu fails", async () => {
    vi.mocked(getCloudGpu).mockRejectedValueOnce(
      new Error(
        "Saved cloud guardrails are invalid. Set the per-batch limit again in Settings > Cloud GPU.",
      ),
    );
    const repaired: CloudGpu = { ...CONNECTED, modal_profile: null, max_batch_cost_usd: 3 };
    vi.mocked(saveCloudGuardrails).mockResolvedValueOnce(repaired);
    renderSettings();

    expect((await screen.findByRole("alert")).textContent).toMatch(
      /Saved cloud guardrails are invalid/,
    );
    const input = screen.getByLabelText<HTMLInputElement>("Per-batch spending limit (USD)");
    fireEvent.change(input, { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Save limit" }));

    await screen.findByText("Per-batch limit saved ($3.00).");
    expect(saveCloudGuardrails).toHaveBeenCalledWith({ max_batch_cost_usd: 3 });
    expect(input.value).toBe("3");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      screen.getByText(
        "L4 GPU ($0.80/hr) · Using fixed estimate until 5 cloud runs finish (0/5 recorded).",
      ),
    ).toBeTruthy();
  });
});
