import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { app, type BrowserWindow, dialog, nativeImage } from "electron";
import { z } from "zod";
import { namedTheme } from "./appearance";
import type { ThemeReply } from "./contract";
import type { Profile } from "./profile";
import { contribute, gallery, publish, pull, readThemeFile } from "./theme-files";
import { community } from "./theme-gallery";
import { portableLook, type ThemeSync } from "./theme-sync";

import { readWallpaper, type Wallpaper } from "./wallpaper";

const request = z.union([
  z.tuple([
    z.enum([
      "wallpaper",
      "icon",
      "resetIcon",
      "import",
      "gallery",
      "community",
      "upload",
      "download",
      "disconnect",
      "enableSync",
      "disableSync",
      "connect",
    ]),
  ]),
  z.tuple([z.enum(["export", "contribute"]), namedTheme]),
]);

// Keep the previous wallpaper and one pending selection, including original animation bytes.
const recent = new Map<string, Wallpaper>();
function remember(image: Wallpaper) {
  recent.set(image.id, image);
  if (recent.size > 2) recent.delete(recent.keys().next().value!);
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
  sync: ThemeSync,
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
    if (cmd === "community") {
      try {
        const gallery = await community();
        return {
          gallery,
          ...(!gallery.length && {
            message: "No public themes are available yet. You can still open a local gallery.",
          }),
        };
      } catch {
        return {
          message: "Couldn’t load GitHub themes. Check your connection or try again later.",
        };
      }
    }
    if (cmd === "enableSync") {
      await sync.enable();
      return {};
    }
    if (cmd === "disableSync") {
      sync.disable();
      return { message: "Automatic sync is off." };
    }
    if (cmd === "disconnect") {
      sync.disable();
      db.set("themeFolder", null);
      return { message: "Sync folder disconnected." };
    }
    if (cmd === "upload" || cmd === "download") {
      const folder = db.get("themeFolder");
      if (typeof folder !== "string") return { message: "Choose a sync folder first." };
      if (cmd === "download") {
        const pack = await pull(folder);
        return db.get("themeFolder") === folder ? { pack } : {};
      }
      if (sync.status !== "off")
        return { message: "Turn off automatic sync before sending manually." };
      await publish(
        folder,
        portableLook(profile.prefs),
        () => active() && db.get("themeFolder") === folder,
      );
      return { message: "Appearance sent to the sync folder." };
    }
    if (cmd === "export") {
      if (!item) return {};
      const choice = await dialog.showSaveDialog(win, {
        defaultPath: "theme.browzer.json",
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
                : [
                    {
                      name: "Image",
                      extensions:
                        cmd === "wallpaper"
                          ? ["png", "jpg", "jpeg", "gif", "webp"]
                          : ["png", "jpg", "jpeg", "webp"],
                    },
                  ],
          },
    );
    const path = filePaths[0];
    if (!path || !active()) return {};
    if (cmd === "connect") {
      sync.disable();
      db.set("themeFolder", path);
      return {};
    }
    if (cmd === "gallery") return { gallery: await gallery(path) };
    if (cmd === "contribute") {
      await contribute(path, item);
      return { message: "Theme added to the shared folder." };
    }
    if (cmd === "import") return { gallery: [namedTheme.parse(await readThemeFile(path))] };
    if (cmd === "wallpaper") {
      const image = await readWallpaper(path, win.webContents);
      if (!active()) return {};
      remember(image);
      return {
        wallpaper: image.id,
        message: image.motion
          ? "Animated wallpaper ready. Turn on motion to play it."
          : "Wallpaper updated.",
      };
    }
    if (!app.dock) return { message: "Custom Dock icons require macOS." };
    const image = nativeImage.createFromPath(path);
    if (image.isEmpty()) return { message: "Choose a PNG, JPEG or WebP image." };
    const { width, height } = image.getSize();
    const limit = 512;
    const scaled =
      Math.max(width, height) <= limit
        ? image
        : image.resize(width >= height ? { width: limit } : { height: limit });
    db.set("dockIcon", scaled.toDataURL());
    if (!process.env.BROWZER_SMOKE_DIR) app.dock.setIcon(scaled);
    return { message: "Dock icon updated." };
  } catch {
    if (cmd === "wallpaper")
      return {
        message:
          "Choose a PNG, JPEG, GIF or WebP up to 12 MB and 40 megapixels. Try a shorter animation or a smaller image.",
      };
    return {
      message: "Couldn’t open or save this theme. Check the format and folder permissions.",
    };
  }
}
