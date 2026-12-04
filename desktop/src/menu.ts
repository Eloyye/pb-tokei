import type { MenuItemConstructorOptions } from "electron";

export interface MenuTemplateOptions {
  readonly platform: NodeJS.Platform;
  readonly appName: string;
  readonly onShowLogs: () => void;
  readonly onCheckFootageTools?: () => void;
}

export function buildMenuTemplate(options: MenuTemplateOptions): MenuItemConstructorOptions[] {
  const isMac = options.platform === "darwin";

  const firstMenu: MenuItemConstructorOptions = isMac
    ? {
        label: options.appName,
        submenu: [
          { role: "about" },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { role: "quit" },
        ],
      }
    : {
        label: "File",
        submenu: [{ role: "quit" }],
      };

  const editMenu: MenuItemConstructorOptions = {
    label: "Edit",
    submenu: [
      { role: "undo", accelerator: "CmdOrCtrl+Z", registerAccelerator: false },
      { role: "redo", accelerator: "Shift+CmdOrCtrl+Z", registerAccelerator: false },
      { type: "separator" },
      { role: "cut" },
      { role: "copy" },
      { role: "paste" },
      { role: "selectAll" },
    ],
  };

  const viewSubmenu: MenuItemConstructorOptions[] = [
    { role: "reload" },
    { type: "separator" },
    { role: "resetZoom", label: "Actual Size" },
    { role: "zoomIn" },
    { role: "zoomOut" },
    { type: "separator" },
    { role: "togglefullscreen" },
    { role: "toggleDevTools" },
    { type: "separator" },
    { label: "Show Logs", click: options.onShowLogs },
  ];
  if (options.onCheckFootageTools !== undefined) {
    viewSubmenu.push({
      label: "Check Footage Tools...",
      click: options.onCheckFootageTools,
    });
  }

  const viewMenu: MenuItemConstructorOptions = {
    label: "View",
    submenu: viewSubmenu,
  };

  const windowMenu: MenuItemConstructorOptions = {
    label: "Window",
    submenu: isMac ? [{ role: "minimize" }, { role: "zoom" }] : [{ role: "minimize" }],
  };

  return [firstMenu, editMenu, viewMenu, windowMenu];
}
