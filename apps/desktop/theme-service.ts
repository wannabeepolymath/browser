import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { app, type BrowserWindow, dialog, nativeImage } from "electron";
import { z } from "zod";
import { namedTheme, pack, resolveLook } from "./appearance";
import type { ThemeReply } from "./contract";
import type { Profile } from "./profile";
import { contribute, gallery, publish, pull, readThemeFile } from "./theme-files";

const request = z.union([
  z.tuple([
    z.enum([
      "wallpaper",
      "icon",
      "resetIcon",
      "import",
      "gallery",
      "upload",
      "download",
      "disconnect",
      "connect",
    ]),
  ]),
  z.tuple([z.enum(["export", "contribute"]), namedTheme]),
]);
// Only the active image persists. Keep recent JPEGs in memory for the 16-step undo history.
type Wallpaper = { id: string; jpg: string };
const recent = new Map<string, Wallpaper>();
function remember(image: Wallpaper) {
  recent.set(image.id, image);
  if (recent.size > 16) recent.delete(recent.keys().next().value!);
}
export function selectWallpaper(profile: Profile, id: string | undefined) {
  if (profile.privateMode) return false;
  const current = profile.store.get("wallpaper") as Wallpaper | null;
  if (current?.id === id) return true;
  const next = id ? recent.get(id) : null;
  if (next === undefined) return false;
  if (id) recent.delete(id);
  if (current) remember(current);
  profile.store.set("wallpaper", next);
  return true;
}
export function restoreIcon(profile: Profile) {
  const icon = profile.store.get("dockIcon");
  if (typeof icon === "string" && app.dock) app.dock.setIcon(nativeImage.createFromDataURL(icon));
}
export async function manageThemes(
  profile: Profile,
  win: BrowserWindow,
  args: unknown[],
  active: () => boolean,
): Promise<ThemeReply> {
  const parsed = request.safeParse(args);
  if (!parsed.success || profile.privateMode || !active()) return {};
  const [cmd, item] = parsed.data;
  const db = profile.store;
  try {
    if (cmd === "resetIcon") {
      db.set("dockIcon", null);
      if (!process.env.BROWZER_SMOKE_DIR)
        app.dock?.setIcon(
          app.isPackaged
            ? await app.getFileIcon(process.execPath)
            : join(app.getAppPath(), "../../scripts/Browzer.png"),
        );
      return { message: "App icon reset." };
    }
    if (cmd === "disconnect") {
      db.set("themeFolder", null);
      return { message: "Sync folder disconnected." };
    }
    if (cmd === "upload" || cmd === "download") {
      const folder = db.get("themeFolder");
      if (typeof folder !== "string") return { message: "Choose a sync folder first." };
      if (cmd === "download") return { pack: await pull(folder) };
      const p = profile.prefs;
      const look = p.appearance ?? {};
      await publish(
        folder,
        pack(
          !look.layout && p.layout === "horizontal"
            ? { ...look, layout: resolveLook(p, "").arrangement }
            : look,
          p.theme,
        ),
      );
      return { message: "Appearance sent to the sync folder." };
    }
    if (cmd === "export") {
      if (!item) return {};
      const choice = await dialog.showSaveDialog(win, {
        defaultPath: "Theme.browzer.json",
        filters: [{ name: "Browzer theme", extensions: ["json"] }],
      });
      if (choice.canceled || !choice.filePath || !active()) return {};
      await writeFile(choice.filePath, JSON.stringify(item, null, 2));
      return { message: "Theme saved. Share the JSON file with another Browzer user." };
    }
    const directory = cmd === "gallery" || cmd === "contribute" || cmd === "connect";
    const { filePaths } = await dialog.showOpenDialog(
      win,
      directory
        ? { properties: ["openDirectory", "createDirectory"] }
        : {
            properties: ["openFile"],
            filters:
              cmd === "import"
                ? [{ name: "Browzer theme", extensions: ["json"] }]
                : [{ name: "Image", extensions: ["png", "jpg", "jpeg", "webp"] }],
          },
    );
    const path = filePaths[0];
    if (!path || !active()) return {};
    if (cmd === "connect") {
      db.set("themeFolder", path);
      return { message: "Sync folder connected. Choose Send or Receive." };
    }
    if (cmd === "gallery") return { gallery: await gallery(path) };
    if (cmd === "contribute") {
      await contribute(path, item);
      return { message: "Theme added to the shared folder." };
    }
    if (cmd === "import") return { gallery: [namedTheme.parse(await readThemeFile(path))] };
    if (cmd === "icon" && !app.dock) return { message: "Custom Dock icons require macOS." };
    const image = nativeImage.createFromPath(path);
    if (image.isEmpty()) return { message: "Choose a PNG, JPEG or WebP image." };
    const { width, height } = image.getSize();
    const limit = cmd === "icon" ? 512 : 2400;
    const scaled =
      Math.max(width, height) <= limit
        ? image
        : image.resize(width >= height ? { width: limit } : { height: limit });
    if (cmd === "icon") {
      db.set("dockIcon", scaled.toDataURL());
      if (!process.env.BROWZER_SMOKE_DIR) app.dock?.setIcon(scaled);
      return { message: "Dock icon updated." };
    }
    const wallpaper = crypto.randomUUID();
    remember({ id: wallpaper, jpg: scaled.toJPEG(87).toString("base64") });
    return { wallpaper };
  } catch {
    return {
      message: "Couldn’t open or save this theme. Check the format and folder permissions.",
    };
  }
}
