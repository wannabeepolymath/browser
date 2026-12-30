import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { type PlistValue, parse } from "plist";
import type { Bookmark, Visit } from "./contract";
import type { ImportRows } from "./import";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { web } from "./model.ts";

export const sources = {
  chromium: {
    bookmarks: "Bookmarks",
    history: "History",
    visits: "visits",
    query: `SELECT u.url, u.title, v.visit_time / 1000 - 11644473600000 AS time
      FROM visits v JOIN urls u ON u.id = v.url ORDER BY v.visit_time DESC`,
  },
  firefox: {
    bookmarks: "places.sqlite",
    history: "places.sqlite",
    visits: "moz_historyvisits",
    query: `SELECT p.url, p.title, v.visit_date / 1000 AS time
      FROM moz_historyvisits v JOIN moz_places p ON p.id = v.place_id ORDER BY v.visit_date DESC`,
  },
  safari: {
    bookmarks: "Bookmarks.plist",
    history: "History.db",
    visits: "history_visits",
    query: `SELECT i.url, v.title, CAST(ROUND(v.visit_time * 1000) AS INTEGER) + 978307200000 AS time
      FROM history_visits v JOIN history_items i ON i.id = v.history_item ORDER BY v.visit_time DESC`,
  },
};
export type Format = keyof typeof sources;

export async function readHistory(
  profileDir: string,
  check = () => {},
  format: Format = "chromium",
  all = false,
): Promise<ImportRows<Visit>> {
  const { history, visits, query } = sources[format];
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(join(profileDir, history), { readOnly: true, timeout: 100 });
    db.exec("BEGIN");
    const total = Number(db.prepare(`SELECT count(*) AS n FROM ${visits}`).get()?.n);
    const recent = db.prepare(`${query} LIMIT ?`);
    const rows: Visit[] = [];
    let scanned = 0;
    for (const { url, title, time } of recent.iterate(all ? -1 : 100000)) {
      if (++scanned % 1000 === 0) {
        await yieldTurn();
        check();
      }
      if (
        typeof url === "string" &&
        web(url) &&
        typeof time === "number" &&
        Number.isSafeInteger(time)
      )
        rows.push({ url, title: typeof title === "string" ? title : url, time });
    }
    return { rows, skipped: total - rows.length };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    throw Object.assign(new Error("Cannot read browser history"), { code: "HISTORY_UNAVAILABLE" });
  } finally {
    db?.close();
  }
}

export async function firefoxBookmarks(
  path: string,
  check: () => void,
): Promise<ImportRows<Bookmark>> {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 100 });
  try {
    // Start at user bookmark roots, excluding the duplicate links under Tags.
    // UNION stops repeated folder paths if a damaged profile contains a cycle.
    const links = db.prepare(`
      WITH RECURSIVE folders(id, path) AS (
        SELECT id, '' FROM moz_bookmarks
        WHERE guid IN ('toolbar_____', 'menu________', 'unfiled_____', 'mobile______')
        UNION
        SELECT b.id, substr(CASE WHEN f.path = '' THEN '' ELSE f.path || ' / ' END || coalesce(b.title,''),1,80)
        FROM folders f JOIN moz_bookmarks b ON b.parent=f.id WHERE b.type=2
      )
      SELECT p.url, coalesce(nullif(b.title,''),p.title) AS title, f.path AS folder
      FROM folders f JOIN moz_bookmarks b ON b.parent=f.id JOIN moz_places p ON p.id=b.fk
      WHERE b.type=1 ORDER BY b.parent,b.position`);
    const rows: Bookmark[] = [];
    let skipped = 0;
    for (const { url, title, folder } of links.iterate()) {
      if (typeof url === "string" && web(url))
        rows.push({ url, title: typeof title === "string" ? title : url, folder: String(folder) });
      else skipped++;
      if ((rows.length + skipped) % 1000 === 0) {
        await yieldTurn();
        check();
      }
    }
    return { rows, skipped };
  } finally {
    db.close();
  }
}

function dictionary(item: PlistValue | undefined): item is Record<string, PlistValue> {
  return (
    !!item &&
    typeof item === "object" &&
    !Array.isArray(item) &&
    !(item instanceof Date) &&
    !(item instanceof Uint8Array)
  );
}

export function safariBookmarks(path: string): ImportRows<Bookmark> {
  const data = readFileSync(path);
  const root = parse(data.toString("ascii", 0, 6) === "bplist" ? data : data.toString("utf8"));
  if (!dictionary(root) || !Array.isArray(root.Children)) throw new Error("Invalid bookmarks");
  const rows: Bookmark[] = [];
  let skipped = 0;
  function walk(node: PlistValue, folder: string) {
    if (!dictionary(node) || node.WebBookmarkType === "WebBookmarkTypeProxy") return;
    if (Array.isArray(node.Children)) {
      const name =
        node.Title === "com.apple.ReadingList"
          ? "Reading List"
          : node.Title === "BookmarksBar" || node.Title === "BookmarksMenu"
            ? ""
            : typeof node.Title === "string"
              ? node.Title
              : "";
      const path = [folder, name].filter(Boolean).join(" / ").slice(0, 80);
      for (const child of node.Children) walk(child, path);
    } else {
      const url = node.URLString;
      const title = dictionary(node.URIDictionary) && node.URIDictionary.title;
      if (typeof url === "string" && web(url))
        rows.push({ url, title: typeof title === "string" && title ? title : url, folder });
      else skipped++;
    }
  }
  for (const child of root.Children) walk(child, "");
  return { rows, skipped };
}
