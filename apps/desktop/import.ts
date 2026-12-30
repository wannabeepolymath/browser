import {
  accessSync,
  constants,
  createReadStream,
  lstatSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { z } from "zod";
import type { Bookmark, Visit } from "./contract";
import type { Format } from "./import-sources";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { firefoxBookmarks, readHistory, safariBookmarks, sources } from "./import-sources.ts";

// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { web } from "./model.ts";
import type { Store } from "./store";

export { readHistory };

// Relative to ~/Library/Application Support. Arc's sidebar pins live outside Chromium.
export const roots = {
  Chrome: "Google/Chrome",
  Brave: "BraveSoftware/Brave-Browser",
  Edge: "Microsoft Edge",
  Arc: "Arc/User Data",
  Chromium: "Chromium",
  Vivaldi: "Vivaldi",
  Opera: "com.operasoftware.Opera",
  "Opera GX": "com.operasoftware.OperaGX",
  "Chrome Beta": "Google/Chrome Beta",
  "Chrome Canary": "Google/Chrome Canary",
  "Brave Beta": "BraveSoftware/Brave-Browser-Beta",
  "Brave Nightly": "BraveSoftware/Brave-Browser-Nightly",
  Firefox: "Firefox/Profiles",
  Zen: "zen/Profiles",
  LibreWolf: "LibreWolf/Profiles",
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
        ["Bookmarks", "History", "Preferences"].some((key) => file(join(root, entry.name), key)),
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

async function readExport(path: string, limitMB: number) {
  const limit = limitMB * 1024 * 1024;
  const chunks: Buffer[] = [];
  // Inclusive end reads one extra byte, even if the file grows after selection.
  for await (const chunk of createReadStream(path, { end: limit })) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  return bytes.length > limit ? undefined : bytes.toString("utf8").replace(/^\uFEFF/, "");
}

// Safari and Chrome Takeout both use Unix microseconds, with different array names.
async function readHistoryFile(
  path: string,
  check: () => void,
): Promise<ImportRows<Visit> | string> {
  const text = await readExport(path, 64);
  if (text === undefined) return "Choose a history file of 64 MB or less.";
  const data = JSON.parse(text);
  const entries = data?.history ?? data?.["Browser History"];
  if (!Array.isArray(entries)) return "Choose a history JSON file from Safari or Chrome.";
  const rows: Visit[] = [];
  for (const [index, entry] of entries.entries()) {
    if (index % 1000 === 0) {
      await yieldTurn();
      check();
    }
    const { url, title, time_usec: time } = entry ?? {};
    if (typeof url !== "string" || !web(url) || !Number.isSafeInteger(time) || time <= 0) continue;
    rows.push({
      url,
      title: typeof title === "string" ? title : url,
      time: Math.floor(time / 1000),
    });
  }
  return { rows, skipped: entries.length - rows.length };
}

async function readBookmarkFile(path: string) {
  const html = await readExport(path, 20);
  if (html === undefined) return "Choose a bookmarks file of 20 MB or less.";
  const rows: Bookmark[] = [];
  const folders: string[] = [];
  let heading = "";
  let skipped = 0;
  // Read list structure and text only. Exports often omit closing DT and P tags.
  const tags =
    /<!--[\s\S]*?(?:-->|$)|<dd\b[\s\S]*?(?=<\/?d[ldt]\b|$)|<(\/?dl|h3|a)(?=\s|>)([^<>]*)>([^<]*)/gi;
  for (const [, tag, attrs = "", text = ""] of html.matchAll(tags)) {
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

const file = (dir: string, name: string) => stat(join(dir, name))?.isFile();
type Browser = keyof typeof roots | "Safari" | "Selected folder";
const browser = z.enum([...Object.keys(roots), "Safari", "Selected folder"] as Browser[]);
export type FolderChoice = { id: string; path: string };
type Location = {
  safari?: string;
  selected?: FolderChoice | undefined;
  choose?: () => Promise<FolderChoice | undefined>;
};

function formatOf(dir: string): Format | undefined {
  if (!stat(dir)?.isDirectory()) return;
  for (const format of ["firefox", "safari", "chromium"] as const) {
    const source = sources[format];
    if (file(dir, source.bookmarks) || file(dir, source.history)) return format;
  }
  if (file(dir, "Preferences")) return "chromium";
}

function profilesAt(root: string, name: keyof typeof roots) {
  if (name === "Firefox" || name === "Zen" || name === "LibreWolf") {
    const profiles = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && file(join(root, entry.name), "places.sqlite"))
      .map(({ name }) => ({ dir: name, name }));
    return { format: "firefox", profiles } as const;
  }
  const profiles = listProfiles(root);
  if ((name === "Opera" || name === "Opera GX") && formatOf(root) === "chromium")
    profiles.push({ dir: ".", name: "Main profile" });
  return { format: "chromium", profiles } as const;
}

function startupBookmarks(dir: string): ImportRows<Bookmark> {
  if (!file(dir, "Preferences")) return { rows: [], skipped: 0 };
  const urls: unknown = JSON.parse(readFileSync(join(dir, "Preferences"), "utf8"))?.session
    ?.startup_urls;
  const rows: Bookmark[] = [];
  let skipped = 0;
  if (Array.isArray(urls))
    for (const url of urls) {
      if (typeof url === "string" && web(url))
        rows.push({ url, title: url, folder: "Startup pages" });
      else skipped++;
    }
  return { rows, skipped };
}
const importRequest = z.union([
  z.strictObject({ op: z.enum(["list", "cancel", "file", "historyFile"]) }),
  z.strictObject({ op: z.literal("undo"), id: z.uuid() }),
  z.strictObject({ op: z.literal("profiles"), browser }),
  z.strictObject({
    op: z.enum(["preview", "import"]),
    browser,
    dir: z.string(),
    bookmarks: z.boolean(),
    history: z.boolean(),
    allHistory: z.boolean().optional(),
    startup: z.boolean().optional(),
  }),
]);
export type ImportRequest = z.infer<typeof importRequest>;
export type ImportReply = {
  file?: { history?: true; added: number; duplicates: number; skipped: number };
  browsers?: Browser[] | undefined;
  format?: Format | undefined;
  profiles?: ReturnType<typeof listProfiles> | undefined;
  counts?: { bookmarks: number; visits: number; newBookmarks: number; newVisits: number };
  startup?: { found: number; added: number } | undefined;
  runs?: ImportRun[] | undefined;
  error?: string;
};
export async function browserImport(
  store: Store,
  base: string,
  input: unknown,
  progress: (percent: number) => void,
  pickFile?: (kind: "file" | "historyFile") => Promise<string | undefined>,
  location: Location = {},
): Promise<ImportReply> {
  const parsed = importRequest.safeParse(input);
  if (!parsed.success) return { error: "Choose a browser and profile." };
  const q = parsed.data;
  const runs = () =>
    store.runs
      .filter((r) => r.imported)
      .map(({ id, label, imported, skipped }) => ({ id, label, imported, skipped }));
  try {
    if (q.op === "file" || q.op === "historyFile") {
      const path = await pickFile?.(q.op);
      if (!path) return {};
      progress(0);
      const empty = { rows: [], skipped: 0 };
      const bookmarks = q.op === "file" ? await readBookmarkFile(path) : empty;
      const history =
        q.op === "historyFile" ? await readHistoryFile(path, () => progress(0)) : empty;
      if (typeof bookmarks === "string") return { error: bookmarks };
      if (typeof history === "string") return { error: history };
      const { imported: added } = await store.importData(
        bookmarks,
        history,
        progress,
        false,
        q.op === "file" ? "Bookmarks file" : "History file",
      );
      const file = {
        ...(q.op === "historyFile" && { history: true as const }),
        added,
        duplicates: bookmarks.rows.length + history.rows.length - added,
        skipped: bookmarks.skipped + history.skipped,
      };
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
    if (q.op === "list") {
      const browsers: Browser[] = (Object.keys(roots) as (keyof typeof roots)[]).filter(available);
      // Do not touch Safari's protected folder until the user chooses Safari.
      if (location.safari) browsers.push("Safari");
      return { browsers, runs: runs() };
    }
    if (!("browser" in q)) return {};
    let dir: string;
    let format: Format;
    let profiles: ReturnType<typeof listProfiles>;
    if (q.browser === "Selected folder" || q.browser === "Safari") {
      const selected =
        q.browser === "Safari"
          ? location.safari && { id: "Safari", path: location.safari }
          : q.op === "profiles"
            ? await location.choose?.()
            : location.selected;
      if (!selected)
        return q.op === "profiles" ? {} : { error: "Choose the profile folder again." };
      progress(0);
      dir = selected.path;
      const detected = formatOf(dir);
      if (!detected || (q.browser === "Safari" && detected !== "safari"))
        return {
          error:
            "No browser data found. Choose a folder containing Bookmarks, History, places.sqlite, Bookmarks.plist or History.db.",
        };
      format = detected;
      profiles = [{ dir: selected.id, name: basename(dir) }];
    } else {
      if (!available(q.browser)) return { error: "No browser data found." };
      const root = join(base, roots[q.browser]);
      ({ profiles, format } = profilesAt(root, q.browser));
      dir = q.op === "profiles" ? root : join(root, q.dir);
    }
    if (q.op === "profiles") return { profiles, format };
    const profile = profiles.find((p) => p.dir === q.dir);
    if (
      !profile ||
      !(q.bookmarks || q.history || q.startup) ||
      (q.startup && format !== "chromium")
    )
      return { error: "Choose a profile and what to import." };
    const empty = { rows: [], skipped: 0 };
    const source = sources[format];
    for (const key of [
      q.bookmarks && source.bookmarks,
      q.history && source.history,
      q.startup && "Preferences",
    ]) {
      if (!key) continue;
      const suffixes = key === source.history ? ["", "-wal", "-shm", "-journal"] : [""];
      if (suffixes.some((s) => stat(join(dir, key + s))?.isSymbolicLink()))
        return { error: "Choose a profile without linked files." };
      if (file(dir, key)) accessSync(join(dir, key), constants.R_OK);
    }
    const check = () => progress(0);
    const path = join(dir, source.bookmarks);
    const bookmarks =
      !q.bookmarks || !file(dir, source.bookmarks)
        ? empty
        : format === "firefox"
          ? await firefoxBookmarks(path, check)
          : format === "safari"
            ? safariBookmarks(path)
            : readBookmarks(dir);
    const history =
      q.history && file(dir, source.history)
        ? await readHistory(dir, check, format, q.allHistory)
        : empty;
    const startup = q.startup ? startupBookmarks(dir) : empty;
    const saved = new Set(bookmarks.rows.map((b) => b.url));
    const combined = {
      rows: [...bookmarks.rows, ...startup.rows],
      skipped: bookmarks.skipped + startup.skipped,
    };
    const label = `${q.browser} · ${profile.name}`;
    const result = await store.importData(combined, history, progress, q.op === "preview", label);
    if (q.op === "import") return { runs: runs() };
    const newBookmarks = result.bookmarkUrls.filter((url) => saved.has(url)).length;
    const visits = history.rows.length;
    const newVisits = result.imported - result.bookmarkUrls.length;
    const extra = q.startup
      ? {
          startup: { found: startup.rows.length, added: result.bookmarkUrls.length - newBookmarks },
        }
      : {};
    return {
      ...extra,
      counts: { bookmarks: bookmarks.rows.length, visits, newBookmarks, newVisits },
    };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") return {};
    if (q.op === "historyFile")
      return {
        error:
          "Couldn’t read this history file. Choose a history JSON export from Safari or Chrome.",
      };
    if (q.op === "file") return { error: "Couldn’t open or import this bookmarks file." };
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES")
      return {
        error:
          "macOS blocked access. Import exported files instead, or check Browzer’s Full Disk Access in System Settings → Privacy & Security.",
      };
    if (code === "HISTORY_UNAVAILABLE" && "browser" in q)
      return {
        error: `Quit ${q.browser === "Selected folder" ? "the source browser" : q.browser} and try again.`,
      };
    return { error: "Couldn’t import this data. Check the profile and try again." };
  }
}
