import { constants } from "node:fs";
import { open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
export async function pull(folder: string) {
  return sharePack.parse(await readThemeFile(join(folder, filename)));
}
export async function publish(folder: string, value: Pack) {
  const data = JSON.stringify(sharePack.parse(value));
  const temp = join(folder, ".browzer-" + crypto.randomUUID());
  await writeFile(temp, data, { flag: "wx", mode: 0o600 });
  try {
    await rename(temp, join(folder, filename));
  } finally {
    await rm(temp, { force: true });
  }
}
