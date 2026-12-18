// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type BallModelSettings as BallModelState, subscribeBallModelChange } from "../api/client";

const mockFetch = vi.hoisted(() => {
  const fn = vi.fn<(input: Request) => Promise<Response>>();
  vi.stubGlobal("fetch", fn);
  return fn;
});

import { BallModelSettings } from "./BallModelSettings";

const MODELS = [
  { id: "tracknetv3/pickleball-v1", threshold: 0.5, default: false },
  { id: "wasb-sbdt/pickleball-v1", threshold: 0.45, default: true },
  { id: "wasb-sbdt/tennis", threshold: 0.6, default: false },
];

const DEFAULT_STATE: BallModelState = {
  active: "wasb-sbdt/pickleball-v1",
  default: "wasb-sbdt/pickleball-v1",
  warning: null,
  models: MODELS,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function renderSettings() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <BallModelSettings />
    </QueryClientProvider>,
  );
  return { ...view, queryClient };
}

afterEach(() => {
  cleanup();
  mockFetch.mockReset();
});

describe("BallModelSettings", () => {
  it("lists registered models with thresholds and default marker, saves switches live, invalidates caches, and notifies subscribers", async () => {
    const savedState: BallModelState = { ...DEFAULT_STATE, active: "tracknetv3/pickleball-v1" };
    const putBodies: unknown[] = [];
    mockFetch.mockImplementation(async (request) => {
      if (request.method === "PUT") {
        putBodies.push(await request.json());
        return jsonResponse(savedState);
      }
      return jsonResponse(DEFAULT_STATE);
    });

    const onModelChange = vi.fn<() => void>();
    const unsubscribe = subscribeBallModelChange(onModelChange);
    try {
      const { queryClient } = renderSettings();
      const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

      const select = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Ball model" });
      expect(select.value).toBe("wasb-sbdt/pickleball-v1");
      expect([...select.options].map((option) => option.textContent)).toEqual([
        "tracknetv3/pickleball-v1 (threshold 0.50)",
        "wasb-sbdt/pickleball-v1 (threshold 0.45, default)",
        "wasb-sbdt/tennis (threshold 0.60)",
      ]);

      fireEvent.change(select, { target: { value: "tracknetv3/pickleball-v1" } });

      expect(await screen.findByText("Using tracknetv3/pickleball-v1.")).toBeTruthy();
      expect(putBodies).toEqual([{ model: "tracknetv3/pickleball-v1" }]);
      expect(select.value).toBe("tracknetv3/pickleball-v1");
      expect(queryClient.getQueryData(["ball-model"])).toEqual(savedState);
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["ball-tracking"] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["ball-labels"] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["ball-proposals"] });
      expect(onModelChange).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
    }
  });

  it("shows a 422 error alert when saving an unknown model fails", async () => {
    mockFetch.mockImplementation(async (request) =>
      request.method === "PUT"
        ? jsonResponse({ detail: "Unknown ball model 'tracknetv3/pickleball-v1'." }, 422)
        : jsonResponse(DEFAULT_STATE),
    );
    const onModelChange = vi.fn<() => void>();
    const unsubscribe = subscribeBallModelChange(onModelChange);
    try {
      renderSettings();
      const select = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Ball model" });

      fireEvent.change(select, { target: { value: "tracknetv3/pickleball-v1" } });

      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toBe("Unknown ball model 'tracknetv3/pickleball-v1'.");
      expect(select.value).toBe("wasb-sbdt/pickleball-v1");
      expect(onModelChange).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it("shows an error alert when loading ball models fails", async () => {
    mockFetch.mockResolvedValue(jsonResponse({ detail: "Could not read ball_model.json" }, 500));
    renderSettings();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Could not read ball_model.json");
    expect(screen.queryByRole("combobox", { name: "Ball model" })).toBeNull();
  });

  it("shows the unknown saved model warning and clears it via Use default even when the dropdown already shows the fallback", async () => {
    const warning =
      "The saved ball model 'retired-v0' is not known to this version of pb-tokei. Using wasb-sbdt/pickleball-v1.";
    const putBodies: unknown[] = [];
    mockFetch.mockImplementation(async (request) => {
      if (request.method === "PUT") {
        putBodies.push(await request.json());
        return jsonResponse(DEFAULT_STATE);
      }
      return jsonResponse({ ...DEFAULT_STATE, warning });
    });

    renderSettings();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(warning);
    const select = screen.getByRole<HTMLSelectElement>("combobox", { name: "Ball model" });
    expect(select.value).toBe("wasb-sbdt/pickleball-v1");

    fireEvent.click(screen.getByRole("button", { name: "Use default" }));

    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(putBodies).toEqual([{ model: "wasb-sbdt/pickleball-v1" }]);
    expect(screen.getByText("Using wasb-sbdt/pickleball-v1.")).toBeTruthy();
  });
});
