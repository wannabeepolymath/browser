import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { link, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { namedTheme, type Pack, sharePack } from "./appearance";

// Only portable display options cross the folder boundary. Never follow a
// gallery entry to another file, or let a theme name supply a path.
export async function readThemeFile(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 65536) throw Error("Choose a Browzer theme under 64 KB.");
    const buffer = Buffer.alloc(65537);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead > 65536 || bytesRead !== stat.size) throw Error("Theme changed while reading.");
    return JSON.parse(buffer.toString("utf8", 0, bytesRead)) as unknown;
  } finally {
    await file.close();
  }
}
export async function gallery(folder: string) {
  const list = [];
  for (const entry of (await readdir(folder, { withFileTypes: true }))
    .filter((e) => e.isFile() && e.name.endsWith(".browzer.json"))
    .slice(0, 100)) {
    try {
      const parsed = namedTheme.safeParse(await readThemeFile(join(folder, entry.name)));
      if (parsed.success) list.push(parsed.data);
    } catch {
      /* Ignore unreadable contributions. */
    }
  }
  return list;
}
export async function contribute(folder: string, value: unknown) {
  const item = namedTheme.parse(value);
  await writeFile(join(folder, crypto.randomUUID() + ".browzer.json"), JSON.stringify(item), {
    flag: "wx",
    mode: 0o600,
  });
}
const filename = "Browzer Appearance.json";
export const snapshot = sharePack.extend({
  revision: z.string().length(64),
  previous: z.array(z.string().length(64)).max(64),
});
export type Snapshot = z.infer<typeof snapshot>;
// Keep the original file readable by older releases. Metadata is useful only
// when both files have arrived and refer to exactly the same settings.
const historyFile = "Browzer Appearance.sync.json";
const history = snapshot.pick({ revision: true, previous: true });
function digest(data: string) {
  return createHash("sha256").update(data).digest("hex");
}
export async function pull(folder: string) {
  return sharePack.parse(await readThemeFile(join(folder, filename)));
}
export async function readSnapshot(folder: string): Promise<Snapshot> {
  const data = await pull(folder);
  const meta = history.safeParse(
    await readThemeFile(join(folder, historyFile)).catch(() => null),
  ).data;
  // A device can identify the base even when the companion file arrives late.
  const text = JSON.stringify(data);
  if (meta?.previous[0] && meta.revision === digest(meta.previous[0] + text))
    return { ...data, ...meta };
  return { ...data, revision: digest(text), previous: [] };
}
async function replace(
  folder: string,
  name: string,
  data: string,
  current: () => boolean,
  createOnly = false,
) {
  const temp = join(folder, ".browzer-" + crypto.randomUUID());
  try {
    await writeFile(temp, data, { flag: "wx", mode: 0o600 });
    if (!current()) throw Error("Disconnected");
    // A simultaneous first sync must never clobber the file another peer just created.
    if (createOnly) await link(temp, join(folder, name));
    else await rename(temp, join(folder, name));
  } finally {
    await rm(temp, { force: true });
  }
}
export async function publish(
  folder: string,
  value: Pack,
  current = () => true,
  parent?: Snapshot | null,
) {
  const clean = sharePack.parse(value);
  const data = JSON.stringify(clean);
  // Manual Send explicitly replaces even a missing or unreadable copy.
  const prior = parent === undefined ? await readSnapshot(folder).catch(() => undefined) : parent;
  // Returning to an old palette is a new decision. Its identity depends on
  // the immediate predecessor, not only the resulting colors.
  const revision = digest((prior?.revision ?? "") + data);
  const previous = prior ? [prior.revision, ...prior.previous.slice(0, 63)] : [];
  if (prior) {
    try {
      await replace(folder, historyFile, JSON.stringify({ revision, previous }), current);
    } catch (error) {
      // Manual Send works with the legacy file alone. Automatic peers will
      // request confirmation when they cannot establish common history.
      if (parent !== undefined) throw error;
    }
  }
  await replace(folder, filename, data, current, parent === null);
  return { ...clean, revision, previous };
}
