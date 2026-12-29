import { type BigIntStats, constants, createWriteStream, lstatSync, realpathSync } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileOrigin, suggestedFile } from "@browzer/protocol";
import type { MessageBoxOptions } from "electron";

function identity(file: BigIntStats) {
  if (!file.isFile() || file.nlink !== 1n) throw Error("Choose an individual file");
  return `${file.dev}:${file.ino}:${file.ctimeNs}:${file.size}`;
}

export async function confirmUpload(
  folder: string,
  name: string,
  origin: string,
  confirm: (options: MessageBoxOptions) => Promise<boolean>,
) {
  fileOrigin.parse(origin);
  suggestedFile.parse(name);
  if (!lstatSync(folder).isDirectory()) throw Error("Choose a folder");
  const path = join(realpathSync.native(folder), name);
  const file = lstatSync(path, { bigint: true });
  const fileId = identity(file);
  if (realpathSync.native(path) !== path) throw Error("File changed");
  const share = await confirm({
    type: "warning",
    message: `Allow ${origin} to read “${name}”?`,
    detail: `${path}\n${file.size} bytes\n\nThe site can read this file immediately. It won’t get access to the folder.`,
    buttons: ["Cancel", "Share file"],
    defaultId: 0,
    cancelId: 0,
  });
  return share ? { paths: [path], fileId } : null;
}

// Chromium can reopen a path long after selection. Give it a private, session-owned
// copy of the version the owner confirmed, never the original mutable path.
export async function stageUpload(
  path: string,
  fileId: string,
  directory: string,
  signal: AbortSignal,
) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
  const file = await open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  let staging: string | undefined;
  try {
    async function check() {
      const stat = await file.stat({ bigint: true });
      if (identity(stat) !== fileId || realpathSync.native(path) !== path)
        throw Error("File changed");
      signal.throwIfAborted();
    }
    await check();
    staging = await mkdtemp(join(directory, "upload-"));
    const target = join(staging, basename(path));
    await pipeline(
      file.createReadStream({ autoClose: false }),
      createWriteStream(target, { flags: "wx", mode: 0o600 }),
      { signal },
    );
    await check();
    return target;
  } catch (error) {
    if (staging) await rm(staging, { recursive: true, force: true });
    throw error;
  } finally {
    await file.close();
  }
}
