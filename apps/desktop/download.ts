import { basename, join, parse } from "node:path";
export function filePath(folder: string, filename: string, taken: (file: string) => boolean) {
  const safe = basename(filename).replace(/^\.+/, "") || "download";
  const { name, ext } = parse(safe);
  let path = join(folder, safe);
  for (let i = 1; taken(path); i++) path = join(folder, `${name} (${i})${ext}`);
  return path;
}
