import * as fs from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Refusal } from "@browzer/core";

export const exportTypes = "pdf txt csv json xml md png jpg jpeg gif webp zip docx xlsx pptx".split(
  " ",
);

function deny(): never {
  throw new Refusal("denied", "Ineligible download");
}

export function filename(raw: string) {
  const base = raw
    .replace(/^.*[\\/]/s, "")
    .normalize()
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
    .replace(/[:*?"<>|]/g, "_")
    .replace(/[.\s]+$/u, "");
  const ext = base.slice(base.lastIndexOf(".")).toLowerCase();
  if (!exportTypes.includes(ext.slice(1))) deny();
  let stem = base
    .slice(0, -ext.length)
    .replace(/^[.\s]+|[.\s]+$/gu, "")
    .replaceAll(".", "_");
  if (!stem || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem)) stem = "download";
  return fit(stem, ext);
}

function fit(stem: string, ext: string) {
  let name = "";
  for (const c of stem) {
    if (Buffer.byteLength(name + c + ext) > 160) break;
    name += c;
  }
  return name + ext;
}

export function verify(path: string, bytes: number) {
  const file = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!file?.isFile() || bytes < 1 || bytes > 100 * 1024 ** 2 || file.size !== bytes) deny();
}

export async function publish(
  root: string,
  source: string,
  name: string,
  bytes: number,
  signal: AbortSignal,
  check: () => void,
) {
  const folder = join(root, "Browzer");
  const current = fs.lstatSync(folder, { throwIfNoEntry: false });
  if (!current) fs.mkdirSync(folder, { mode: 0o700 });
  else if (!current.isDirectory()) deny();
  const temp = join(folder, `.${crypto.randomUUID()}`);
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    await pipeline(fs.createReadStream(source), fs.createWriteStream(temp, { fd }), { signal });
    verify(temp, bytes);
    signal.throwIfAborted();
    check();
    for (let i = 1; i <= 100; i++) {
      const dot = name.lastIndexOf(".");
      const final = i === 1 ? name : fit(name.slice(0, dot), ` (${i})${name.slice(dot)}`);
      const path = join(folder, final);
      try {
        fs.linkSync(temp, path);
        return { path, name: final, bytes };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
    }
    throw Error("Name unavailable");
  } finally {
    fs.unlinkSync(temp);
  }
}
