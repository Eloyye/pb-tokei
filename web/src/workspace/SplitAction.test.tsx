// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SplitAction, type SplitActionOption } from "./SplitAction";

afterEach(cleanup);

type Mode = "local" | "cloud";

const OPTIONS = [
  { value: "local", label: "Local" },
  { value: "cloud", label: "Cloud" },
] as const satisfies readonly [SplitActionOption<Mode>, ...SplitActionOption<Mode>[]];

describe("SplitAction", () => {
  it("fires onAction with the initial choice and updates when another option is picked (uncontrolled)", () => {
    const onAction = vi.fn<(mode: Mode) => void>();
    const onValueChange = vi.fn<(mode: Mode) => void>();
    render(
      <SplitAction
        label="Track selected"
        defaultValue="local"
        options={OPTIONS}
        selectLabel="Compute Backend"
        onValueChange={onValueChange}
        onAction={onAction}
      />,
    );

    const action = screen.getByRole<HTMLButtonElement>("button", { name: "Track selected" });
    const select = screen.getByRole<HTMLSelectElement>("combobox", { name: "Compute Backend" });
    expect(select.value).toBe("local");

    fireEvent.click(action);
    expect(onAction).toHaveBeenCalledExactlyOnceWith("local");

    fireEvent.change(select, { target: { value: "cloud" } });
    expect(onValueChange).toHaveBeenCalledExactlyOnceWith("cloud");
    expect(select.value).toBe("cloud");

    fireEvent.click(action);
    expect(onAction.mock.calls).toEqual([["local"], ["cloud"]]);
  });

  it("tracks controlled value changes and passes the current value to onAction", () => {
    const onAction = vi.fn<(mode: Mode) => void>();

    function Controlled() {
      const [mode, setMode] = useState<Mode>("cloud");
      return (
        <SplitAction
          label="Run job"
          value={mode}
          onValueChange={setMode}
          options={OPTIONS}
          selectLabel="Backend"
          onAction={onAction}
        />
      );
    }

    render(<Controlled />);
    const action = screen.getByRole("button", { name: "Run job" });
    const select = screen.getByRole<HTMLSelectElement>("combobox", { name: "Backend" });
    expect(select.value).toBe("cloud");

    fireEvent.click(action);
    fireEvent.change(select, { target: { value: "local" } });
    expect(select.value).toBe("local");
    fireEvent.click(action);

    expect(onAction.mock.calls).toEqual([["cloud"], ["local"]]);
  });

  it("disables the primary button without blocking option selection", () => {
    const onAction = vi.fn<(mode: Mode) => void>();
    const onValueChange = vi.fn<(mode: Mode) => void>();
    render(
      <SplitAction
        label="Track selected"
        disabled
        defaultValue="local"
        options={OPTIONS}
        selectLabel="Compute Backend"
        onValueChange={onValueChange}
        onAction={onAction}
      />,
    );

    const action = screen.getByRole<HTMLButtonElement>("button", { name: "Track selected" });
    const select = screen.getByRole<HTMLSelectElement>("combobox", { name: "Compute Backend" });
    expect(action.disabled).toBe(true);
    expect(select.disabled).toBe(false);

    fireEvent.click(action);
    expect(onAction).not.toHaveBeenCalled();

    fireEvent.change(select, { target: { value: "cloud" } });
    expect(onValueChange).toHaveBeenCalledExactlyOnceWith("cloud");
    expect(select.value).toBe("cloud");
  });

  it("respects selectDisabled independently of the primary button", () => {
    const onAction = vi.fn<(mode: Mode) => void>();
    render(
      <SplitAction
        label="Track selected"
        defaultValue="local"
        options={OPTIONS}
        selectLabel="Compute Backend"
        selectDisabled
        onAction={onAction}
      />,
    );

    const action = screen.getByRole<HTMLButtonElement>("button", { name: "Track selected" });
    const select = screen.getByRole<HTMLSelectElement>("combobox", { name: "Compute Backend" });
    expect(action.disabled).toBe(false);
    expect(select.disabled).toBe(true);

    fireEvent.click(action);
    expect(onAction).toHaveBeenCalledExactlyOnceWith("local");
  });
});
