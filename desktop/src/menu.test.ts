import type { MenuItemConstructorOptions } from "electron";
import { describe, expect, it, vi } from "vitest";
import { buildMenuTemplate } from "./menu.js";

const RESERVED_ACCELERATORS = [
  "CmdOrCtrl+K",
  "CommandOrControl+K",
  "Cmd+K",
  "Command+K",
  "Ctrl+K",
  "Control+K",
  "CmdOrCtrl+W",
  "CommandOrControl+W",
  "Cmd+W",
  "Command+W",
  "Ctrl+W",
  "Control+W",
  "Ctrl+Y",
  "Control+Y",
  "F8",
  "Shift+F8",
];

function flatten(items: readonly MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return items.flatMap((item) => {
    const submenu = Array.isArray(item.submenu) ? flatten(item.submenu) : [];
    return [item, ...submenu];
  });
}

function submenuOf(
  template: readonly MenuItemConstructorOptions[],
  label: string,
): MenuItemConstructorOptions[] {
  const menu = template.find((item) => item.label === label);
  if (menu === undefined || !Array.isArray(menu.submenu)) {
    throw new Error(`missing menu ${label}`);
  }
  return menu.submenu;
}

function roles(items: readonly MenuItemConstructorOptions[]): string[] {
  return items.flatMap((item) => (item.role === undefined ? [] : [item.role]));
}

describe.each(["darwin", "linux", "win32"] as const)("buildMenuTemplate on %s", (platform) => {
  const build = (onShowLogs: () => void = () => {}) =>
    buildMenuTemplate({ platform, appName: "pb-tokei", onShowLogs });

  it("gives Edit the standard clipboard roles", () => {
    expect(roles(submenuOf(build(), "Edit"))).toEqual(
      expect.arrayContaining(["cut", "copy", "paste", "selectAll"]),
    );
  });

  it("shows undo and redo without registering their accelerators", () => {
    const edit = submenuOf(build(), "Edit");
    for (const role of ["undo", "redo"]) {
      const item = edit.find((entry) => entry.role === role);
      expect(item?.registerAccelerator).toBe(false);
    }
  });

  it("never shadows keys the app handles and has no Close Window", () => {
    const items = flatten(build());
    const registered = items
      .filter((item) => item.accelerator !== undefined && item.registerAccelerator !== false)
      .map((item) => item.accelerator);
    expect(roles(items)).not.toContain("close");
    expect(roles(items)).not.toContain("windowMenu");
    expect(registered.filter((key) => RESERVED_ACCELERATORS.includes(String(key)))).toEqual([]);
  });

  it("calls onShowLogs from View > Show Logs", () => {
    const onShowLogs = vi.fn<() => void>();
    const item = submenuOf(build(onShowLogs), "View").find((entry) => entry.label === "Show Logs");
    expect(item?.accelerator).toBeUndefined();
    item?.click?.(
      ...([] as unknown as Parameters<NonNullable<MenuItemConstructorOptions["click"]>>),
    );
    expect(onShowLogs).toHaveBeenCalledTimes(1);
  });

  it("includes View > Check Footage Tools... without accelerator only when handler is provided", () => {
    expect(
      submenuOf(build(), "View").find((entry) => entry.label === "Check Footage Tools..."),
    ).toBeUndefined();

    const onCheckFootageTools = vi.fn<() => void>();
    const template = buildMenuTemplate({
      platform,
      appName: "pb-tokei",
      onShowLogs: () => {},
      onCheckFootageTools,
    });
    const item = submenuOf(template, "View").find(
      (entry) => entry.label === "Check Footage Tools...",
    );
    expect(item).toBeDefined();
    expect(item?.accelerator).toBeUndefined();
    item?.click?.(
      ...([] as unknown as Parameters<NonNullable<MenuItemConstructorOptions["click"]>>),
    );
    expect(onCheckFootageTools).toHaveBeenCalledTimes(1);
  });

  it("puts Quit in the first menu", () => {
    const [first] = build();
    expect(first?.label).toBe(platform === "darwin" ? "pb-tokei" : "File");
    expect(roles(Array.isArray(first?.submenu) ? first.submenu : [])).toContain("quit");
  });
});

describe("buildMenuTemplate window menu", () => {
  it("offers Minimize and Zoom on macOS and Minimize elsewhere", () => {
    const mac = buildMenuTemplate({
      platform: "darwin",
      appName: "pb-tokei",
      onShowLogs: () => {},
    });
    const linux = buildMenuTemplate({
      platform: "linux",
      appName: "pb-tokei",
      onShowLogs: () => {},
    });
    expect(roles(submenuOf(mac, "Window"))).toEqual(["minimize", "zoom"]);
    expect(roles(submenuOf(linux, "Window"))).toEqual(["minimize"]);
  });

  it("offers About and Hide in the macOS app menu", () => {
    const [first] = buildMenuTemplate({
      platform: "darwin",
      appName: "pb-tokei",
      onShowLogs: () => {},
    });
    expect(roles(Array.isArray(first?.submenu) ? first.submenu : [])).toEqual([
      "about",
      "hide",
      "hideOthers",
      "unhide",
      "quit",
    ]);
  });
});
