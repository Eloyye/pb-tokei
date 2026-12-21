// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Card } from "./Card";

afterEach(cleanup);

describe("Card", () => {
  it("renders header, summary, leading, actions, banner, and children without a chevron when static", () => {
    render(
      <Card
        header="Main View"
        summary="3 Play Segments"
        leading={<input type="checkbox" aria-label="Select all" />}
        actions={<button type="button">Refresh</button>}
        banner={
          <div>
            <span>Needs calibration</span>
            <button type="button">Calibrate</button>
          </div>
        }
      >
        <button type="button">Row action</button>
      </Card>,
    );

    const card = screen.getByRole("region", { name: "Main View" });
    expect(within(card).getByText("Main View")).toBeTruthy();
    expect(within(card).getByText("3 Play Segments")).toBeTruthy();
    expect(within(card).getByRole("checkbox", { name: "Select all" })).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Refresh" })).toBeTruthy();
    expect(within(card).getByText("Needs calibration")).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Calibrate" })).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Row action" })).toBeTruthy();
    expect(card.querySelector(".card-toggle")).toBeNull();
  });

  it("collapses body content while keeping the banner visible (uncontrolled)", () => {
    const onOpenChange = vi.fn<(open: boolean) => void>();
    render(
      <Card
        header="Sideline View"
        summary="2 Play Segments"
        banner={
          <div>
            <span>No working Calibration</span>
            <button type="button">Calibrate</button>
          </div>
        }
        collapsible
        toggleLabel="Sideline View Play Segments"
        onOpenChange={onOpenChange}
      >
        <button type="button">Body row</button>
      </Card>,
    );

    const card = screen.getByRole("region", { name: "Sideline View" });
    const toggle = within(card).getByRole("button", { name: "Sideline View Play Segments" });
    const bodyId = toggle.getAttribute("aria-controls");
    expect(bodyId).toBeTruthy();
    const body = document.getElementById(bodyId!);

    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(card).getByRole("button", { name: "Body row" })).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Calibrate" })).toBeTruthy();

    fireEvent.click(toggle);
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(body?.getAttribute("aria-hidden")).toBe("true");
    expect(body?.hasAttribute("inert")).toBe(true);
    expect(within(card).queryByRole("button", { name: "Body row" })).toBeNull();
    expect(within(card).getByRole("button", { name: "Calibrate" })).toBeTruthy();

    fireEvent.click(toggle);
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(card).getByRole("button", { name: "Body row" })).toBeTruthy();
  });

  it("starts collapsed when uncontrolled defaultOpen is false", () => {
    render(
      <Card header="Archived" collapsible defaultOpen={false} banner={<span>Banner</span>}>
        <button type="button">Archived row</button>
      </Card>,
    );

    const card = screen.getByRole("region", { name: "Archived" });
    const toggle = within(card).getByRole("button", { name: "Toggle Archived" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(card).getByText("Banner")).toBeTruthy();
    expect(within(card).queryByRole("button", { name: "Archived row" })).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(card).getByRole("button", { name: "Archived row" })).toBeTruthy();
  });

  it("supports controlled collapse and explicit region label", () => {
    render(<ControlledCard />);
    const card = screen.getByRole("region", { name: "Custom section" });
    const toggle = within(card).getByRole("button", { name: "Toggle Custom section" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(card).getByText("Always shown")).toBeTruthy();
    expect(within(card).queryByRole("button", { name: "Hidden until opened" })).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(card).getByRole("button", { name: "Hidden until opened" })).toBeTruthy();
  });
});

function ControlledCard() {
  const [open, setOpen] = useState(false);
  return (
    <Card
      header={<span>Custom header</span>}
      label="Custom section"
      banner={<span>Always shown</span>}
      open={open}
      onOpenChange={setOpen}
    >
      <button type="button">Hidden until opened</button>
    </Card>
  );
}
