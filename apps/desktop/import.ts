import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Bookmark, Visit } from "./contract";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { web } from "./model.ts";

// Relative to ~/Library/Application Support. Arc's sidebar pins live outside Chromium.
export const roots = {
  Chrome: "Google/Chrome",
  Brave: "BraveSoftware/Brave-Browser",
  Edge: "Microsoft Edge",
  Arc: "Arc/User Data",
};

export type ImportRows<T> = { rows: T[]; skipped: number };

export function listProfiles(root: string) {
  if (!existsSync(root)) return [];
  let names: Record<string, { name?: unknown }> = {};
  try {
    names = JSON.parse(readFileSync(join(root, "Local State"), "utf8"))?.profile?.info_cache ?? {};
  } catch {
    // Profile labels are optional, including while Chromium is replacing Local State.
  }
  return readdirSync(root, { withFileTypes: true })
    .filter(({ name: dir }) => /^(Default|Profile \d+)$/.test(dir))
    .filter(
      (entry) =>
        entry.isDirectory() &&
        ["Bookmarks", "History"].some((file) =>
          statSync(join(root, entry.name, file), { throwIfNoEntry: false })?.isFile(),
        ),
    )
    .map(({ name: dir }) => {
      const name = names[dir]?.name;
      return { dir, name: typeof name === "string" && name.trim() ? name : dir };
    });
}

export function readBookmarks(profileDir: string): ImportRows<Bookmark> {
  const { roots } = JSON.parse(readFileSync(join(profileDir, "Bookmarks"), "utf8"));
  const rows: Bookmark[] = [];
  let skipped = 0;
  function walk(node: unknown, folder: string, root = false) {
    if (node && typeof node === "object" && "type" in node) {
      const title = "name" in node && typeof node.name === "string" ? node.name : "";
      if (node.type === "folder" && "children" in node && Array.isArray(node.children)) {
        const path = root ? "" : [folder, title].filter(Boolean).join(" / ").slice(0, 80);
        for (const child of node.children) walk(child, path);
        return;
      }
      if (node.type === "url" && "url" in node && typeof node.url === "string" && web(node.url)) {
        rows.push({ url: node.url, title: title || node.url, folder });
        return;
      }
    }
    skipped++;
  }
  for (const root of Object.values(roots)) walk(root, "", true);
  return { rows, skipped };
}

export function readHistory(profileDir: string): ImportRows<Visit> {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(join(profileDir, "History"), { readOnly: true, timeout: 100 });
    db.exec("BEGIN");
    const total = Number(db.prepare("SELECT count(*) AS n FROM visits").get()?.n);
    // ponytail: cap synchronous reads and FTS inserts at the newest 5,000 visits
    // to bound main-thread work. Move full imports to a worker if needed.
    const recent = db.prepare(`
      SELECT u.url, u.title, v.visit_time / 1000 - 11644473600000 AS time
      FROM (SELECT url, visit_time FROM visits ORDER BY visit_time DESC LIMIT 5000) v
      JOIN urls u ON u.id = v.url ORDER BY v.visit_time DESC
    `);
    const rows: Visit[] = [];
    for (const { url, title, time } of recent.iterate()) {
      if (typeof url === "string" && web(url) && typeof time === "number")
        rows.push({ url, title: typeof title === "string" ? title : url, time });
    }
    return { rows, skipped: total - rows.length };
  } catch {
    throw Object.assign(new Error("Cannot read browser history"), { code: "HISTORY_UNAVAILABLE" });
  } finally {
    db?.close();
  }
}
