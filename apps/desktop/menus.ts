import { type MenuItemConstructorOptions as Item, Menu } from "electron";
import type { Command, State } from "./contract";

export function updateRecent(rows: State["recent"]) {
  const parent = Menu.getApplicationMenu()?.getMenuItemById("recent");
  if (!parent) return;
  parent.enabled = rows.length > 0;
  parent.submenu?.items.forEach((item, index) => {
    const row = rows[index];
    item.visible = !!row;
    item.id = row?.id ?? "";
    item.label = (row?.title || row?.url || "").slice(0, 100);
  });
}

export const translateLabel = "Translate Page on This Mac";

export function menus(
  run: (command: Command) => void,
  select: (index: number) => void,
  takeover: () => void,
  reopen: (id: string) => void,
  translate: () => void,
) {
  const item = (label: string, command: Command, accelerator?: string): Item => ({
    label,
    click: () => run(command),
    ...(accelerator ? { accelerator } : {}),
  });
  const sep: Item = { type: "separator" };
  const file = [
    item("New Tab", "new", "CmdOrCtrl+T"),
    item("New Window", "window", "CmdOrCtrl+N"),
    item("New Private Window", "private", "CmdOrCtrl+Shift+N"),
    item("New Workspace…", "workspace"),
    sep,
    item("Reopen Closed Tab", "reopen", "CmdOrCtrl+Shift+T"),
    item("Close Tab", "close", "CmdOrCtrl+W"),
    { label: "Close Window", role: "close", accelerator: "CmdOrCtrl+Shift+W" } as Item,
  ];
  const view = [
    item("Reload", "reload", "CmdOrCtrl+R"),
    item("Stop", "stop"),
    item("Show or Hide Browser Controls", "revealChrome", "CmdOrCtrl+Shift+F"),
    item("Toggle Sidebar", "sidebar", "CmdOrCtrl+S"),
    item("Toggle Bookmarks Bar", "bar", "CmdOrCtrl+Shift+B"),
    sep,
    item("Actual Size", "zoomReset", "CmdOrCtrl+0"),
    item("Zoom In", "zoomIn", "CmdOrCtrl+Plus"),
    item("Zoom Out", "zoomOut", "CmdOrCtrl+-"),
    sep,
    { ...item("Toggle Reader", "reader", "CmdOrCtrl+Shift+R"), id: "reader", enabled: false },
    { label: translateLabel, id: "translate", enabled: false, click: translate },
    item("Picture in Picture", "pictureInPicture", "CmdOrCtrl+Shift+P"),
    item("Toggle Agent Chat", "chat"),
    item("View Source", "source", "CmdOrCtrl+Alt+U"),
    item("Developer Tools", "tools", "CmdOrCtrl+Alt+I"),
  ];
  const library: Item[] = [
    { ...item("Bookmark This Page", "bookmark", "CmdOrCtrl+D"), id: "bookmark" },
    item("Bookmarks", "bookmarks", "CmdOrCtrl+Alt+B"),
    item("History", "history", "CmdOrCtrl+Y"),
    {
      id: "recent",
      label: "Recently Closed",
      enabled: false,
      submenu: Array.from({ length: 25 }, () => ({
        label: "",
        visible: false,
        click: (item: Electron.MenuItem) => reopen(item.id),
      })),
    },
    item("Downloads", "downloads", "CmdOrCtrl+Shift+J"),
    sep,
    item("Stop All Agents", "stopAgents", "CmdOrCtrl+Alt+Shift+."),
  ];
  const settings = item("Settings…", "settings", "CmdOrCtrl+,");
  const palette = item("Command Palette…", "palette", "CmdOrCtrl+K");
  const print = item("Print…", "print", "CmdOrCtrl+P");
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: "Browzer",
        submenu: [
          settings,
          { ...item("Check for Updates…", "checkUpdates"), id: "checkUpdates" },
          sep,
          { role: "hide" },
          { role: "hideOthers" },
          { role: "unhide" },
          sep,
          { role: "quit" },
        ],
      },
      {
        label: "File",
        submenu: [
          ...file,
          sep,
          item("Screenshot Visible Page", "screenshot", "CmdOrCtrl+Shift+E"),
          item("Screenshot Full Page", "fullScreenshot", "CmdOrCtrl+Alt+Shift+E"),
          item("Copy Visible Screenshot", "copyScreenshot"),
          sep,
          item("Save Page as PDF…", "savePDF", "CmdOrCtrl+Alt+Shift+P"),
          print,
        ],
      },
      {
        label: "Edit",
        submenu: [
          { role: "undo" },
          { role: "redo" },
          sep,
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectAll" },
          sep,
          item("Find…", "find", "CmdOrCtrl+F"),
          item("Find Next", "findNext", "CmdOrCtrl+G"),
          item("Find Previous", "findPrevious", "CmdOrCtrl+Shift+G"),
        ],
      },
      { label: "View", submenu: [...view, { role: "togglefullscreen" }] },
      {
        label: "Go",
        submenu: [
          palette,
          item("Open Location…", "address", "CmdOrCtrl+L"),
          item("Back", "back", "CmdOrCtrl+["),
          item("Forward", "forward", "CmdOrCtrl+]"),
          sep,
          ...library,
          {
            id: "takeover",
            label: "Take Over Watched Tab",
            accelerator: "CmdOrCtrl+Alt+Shift+T",
            enabled: false,
            click: takeover,
          },
        ],
      },
      {
        label: "Tab",
        submenu: [
          item("Previous Tab", "previous", "CmdOrCtrl+Alt+Left"),
          item("Next Tab", "next", "CmdOrCtrl+Alt+Right"),
          item("Toggle Split View", "split", "CmdOrCtrl+Alt+S"),
          item("Focus Other Pane", "otherPane", "CmdOrCtrl+Alt+P"),
          item("Duplicate", "duplicate"),
          item("Toggle Pin", "pin"),
          item("Toggle Mute", "mute"),
          sep,
          ...Array.from({ length: 9 }, (_, i) => ({
            label: i === 8 ? "Last Tab" : `Tab ${i + 1}`,
            accelerator: `CmdOrCtrl+${i + 1}`,
            click: () => select(i),
          })),
        ],
      },
      { role: "windowMenu" },
    ]),
  );
  return () =>
    Menu.buildFromTemplate([
      palette,
      sep,
      ...file.slice(0, 4),
      sep,
      ...library.filter((item) => item.id !== "recent"),
      item("Toggle Agent Chat", "chat"),
      sep,
      print,
      ...view.slice(4, 8),
      sep,
      settings,
    ]);
}
