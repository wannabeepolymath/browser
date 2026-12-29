import {
  accessSync,
  constants,
  createReadStream,
  lstatSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { z } from "zod";
import type { Bookmark, Visit } from "./contract";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { web } from "./model.ts";
import type { Store } from "./store";

// Relative to ~/Library/Application Support. Arc's sidebar pins live outside Chromium.
export const roots = {
  Chrome: "Google/Chrome",
  Brave: "BraveSoftware/Brave-Browser",
  Edge: "Microsoft Edge",
  Arc: "Arc/User Data",
};

export type ImportRun = { id: string; label: string; imported: number; skipped: number };
export type ImportRows<T> = { rows: T[]; skipped: number };

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
export function listProfiles(root: string) {
  if (!stat(root)?.isDirectory()) return [];
  let names: Record<string, { name?: unknown }> = {};
  try {
    if (file(root, "Local State"))
      names =
        JSON.parse(readFileSync(join(root, "Local State"), "utf8"))?.profile?.info_cache ?? {};
  } catch {
    // Profile labels are optional, including while Chromium is replacing Local State.
  }
  return readdirSync(root, { withFileTypes: true })
    .filter(({ name: dir }) => /^(Default|Profile \d+)$/.test(dir))
    .filter(
      (entry) =>
        entry.isDirectory() &&
        ["Bookmarks", "History"].some((key) => file(join(root, entry.name), key)),
    )
    .map(({ name: dir }) => {
      const name = names[dir]?.name;
      return { dir, name: typeof name === "string" && name.trim() ? name : dir };
    });
}

const folderPath = (folder: string, title: string) =>
  [folder, title].filter(Boolean).join(" / ").slice(0, 80);

export function readBookmarks(profileDir: string): ImportRows<Bookmark> {
  const { roots } = JSON.parse(readFileSync(join(profileDir, "Bookmarks"), "utf8"));
  const rows: Bookmark[] = [];
  let skipped = 0;
  function walk(node: unknown, folder: string, root = false) {
    if (node && typeof node === "object" && "type" in node) {
      const title = "name" in node && typeof node.name === "string" ? node.name : "";
      if (node.type === "folder" && "children" in node && Array.isArray(node.children)) {
        const path = root ? "" : folderPath(folder, title);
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

const entities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
};
function decode(text: string) {
  return text.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-f]+);/gi, (match, name: string) => {
    if (name[0] !== "#") return entities[name.toLowerCase()] ?? match;
    const n = Number(name.slice(1).replace(/^x/i, "0x"));
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "�";
  });
}

async function readBookmarkFile(path: string) {
  const limit = 20 * 1024 * 1024;
  const chunks: Buffer[] = [];
  // Inclusive end reads one extra byte, even if the file grows after selection.
  for await (const chunk of createReadStream(path, { end: limit })) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  if (bytes.length > limit) return "Choose a bookmarks file of 20 MB or less.";
  const rows: Bookmark[] = [];
  const folders: string[] = [];
  let heading = "";
  let skipped = 0;
  // Read list structure and text only. Exports often omit closing DT and P tags.
  const tags =
    /<!--[\s\S]*?(?:-->|$)|<dd\b[\s\S]*?(?=<\/?d[ldt]\b|$)|<(\/?dl|h3|a)(?=\s|>)([^<>]*)>([^<]*)/gi;
  for (const [, tag, attrs = "", text = ""] of bytes.toString("utf8").matchAll(tags)) {
    const folder = folders.at(-1) ?? "";
    switch (tag?.toLowerCase()) {
      case "h3":
        heading = decode(text.trim());
        break;
      case "dl":
        folders.push(folderPath(folder, heading));
        heading = "";
        break;
      case "/dl":
        folders.pop();
        heading = "";
        break;
      case "a":
        if (!folders.length || /\sfeedurl\s*=/i.test(attrs)) break;
        for (const [, key, double, single, bare] of attrs.matchAll(
          /\s([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))/g,
        )) {
          if (key?.toLowerCase() !== "href") continue;
          const url = decode(double ?? single ?? bare ?? "");
          if (web(url)) rows.push({ url, title: decode(text.trim()) || url, folder });
          else skipped++;
          break;
        }
    }
  }
  return rows.length || skipped ? { rows, skipped } : "No bookmarks found in this file.";
}

export async function readHistory(
  profileDir: string,
  check = () => {},
): Promise<ImportRows<Visit>> {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(join(profileDir, "History"), { readOnly: true, timeout: 100 });
    db.exec("BEGIN");
    const total = Number(db.prepare("SELECT count(*) AS n FROM visits").get()?.n);
    // Process 1,000 rows per turn to leave time for UI events and cancellation.
    const recent = db.prepare(`
      SELECT u.url, u.title, v.visit_time / 1000 - 11644473600000 AS time
      FROM visits v JOIN urls u ON u.id = v.url ORDER BY v.visit_time DESC LIMIT 100000
    `);
    const rows: Visit[] = [];
    let scanned = 0;
    for (const { url, title, time } of recent.iterate()) {
      if (++scanned % 1000 === 0) {
        await yieldTurn();
        check();
      }
      if (typeof url === "string" && web(url) && typeof time === "number")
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

const file = (dir: string, name: string) => stat(join(dir, name))?.isFile();
const browser = z.enum(Object.keys(roots) as (keyof typeof roots)[]);
const importRequest = z.union([
  z.strictObject({ op: z.enum(["list", "cancel", "file"]) }),
  z.strictObject({ op: z.literal("undo"), id: z.uuid() }),
  z.strictObject({ op: z.literal("profiles"), browser }),
  z.strictObject({
    op: z.enum(["preview", "import"]),
    browser,
    dir: z.string(),
    bookmarks: z.boolean(),
    history: z.boolean(),
  }),
]);
export type ImportRequest = z.infer<typeof importRequest>;
export type ImportReply = {
  file?: { added: number; duplicates: number; skipped: number };
  browsers?: (keyof typeof roots)[] | undefined;
  profiles?: ReturnType<typeof listProfiles> | undefined;
  counts?: { bookmarks: number; visits: number; newBookmarks: number; newVisits: number };
  runs?: ImportRun[] | undefined;
  error?: string;
};
export async function browserImport(
  store: Store,
  base: string,
  input: unknown,
  progress: (percent: number) => void,
  pickFile?: () => Promise<string | undefined>,
): Promise<ImportReply> {
  const parsed = importRequest.safeParse(input);
  if (!parsed.success) return { error: "Choose a browser and profile." };
  const q = parsed.data;
  const runs = () =>
    store.runs
      .filter((r) => r.imported)
      .map(({ id, label, imported, skipped }) => ({ id, label, imported, skipped }));
  try {
    if (q.op === "file") {
      const path = await pickFile?.();
      if (!path) return {};
      progress(0);
      const bookmarks = await readBookmarkFile(path);
      if (typeof bookmarks === "string") return { error: bookmarks };
      const { imported: added } = await store.importData(
        bookmarks,
        { rows: [], skipped: 0 },
        progress,
        false,
        "Bookmarks file",
      );
      const file = { added, duplicates: bookmarks.rows.length - added, skipped: bookmarks.skipped };
      return { runs: runs(), file };
    }
    if (q.op === "undo") {
      store.undo(q.id);
      return { runs: runs() };
    }
    const available = (key: keyof typeof roots) => {
      let dir = base;
      return roots[key].split("/").every((part) => {
        dir = join(dir, part);
        return stat(dir)?.isDirectory();
      });
    };
    if (q.op === "list") return { browsers: browser.options.filter(available), runs: runs() };
    if (!("browser" in q)) return {};
    if (!available(q.browser)) return { error: "No browser data found." };
    const root = join(base, roots[q.browser]);
    const profiles = listProfiles(root);
    if (q.op === "profiles") return { profiles };
    const profile = profiles.find((p) => p.dir === q.dir);
    if (!profile || !(q.bookmarks || q.history))
      return { error: "Choose a profile and what to import." };
    const dir = join(root, profile.dir);
    const empty = { rows: [], skipped: 0 };
    for (const key of [q.bookmarks && "Bookmarks", q.history && "History"]) {
      if (key && stat(join(dir, key))?.isSymbolicLink())
        return { error: "Choose a profile without linked files." };
    }
    const bookmarks = q.bookmarks && file(dir, "Bookmarks") ? readBookmarks(dir) : empty;

    const hasHistory = q.history && file(dir, "History");
    if (hasHistory) accessSync(join(dir, "History"), constants.R_OK);
    const history = hasHistory ? await readHistory(dir, () => progress(0)) : empty;
    const label = `${q.browser} · ${profile.name}`;
    const result = await store.importData(bookmarks, history, progress, q.op === "preview", label);
    if (q.op === "import") return { runs: runs() };
    const newBookmarks = result.bookmarkUrls.length;
    const visits = history.rows.length;
    const newVisits = result.imported - newBookmarks;
    return { counts: { bookmarks: bookmarks.rows.length, visits, newBookmarks, newVisits } };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") return {};
    if (q.op === "file") return { error: "Couldn’t open or import this bookmarks file." };
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES")
      return {
        error:
          "Allow Browzer in System Settings → Privacy & Security → Full Disk Access, then reopen Browzer.",
      };
    if (code === "HISTORY_UNAVAILABLE" && "browser" in q)
      return { error: `Quit ${q.browser} and try again.` };
    return { error: "Couldn’t import this data. Check the profile and try again." };
  }
}
