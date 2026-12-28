import { closeSync, openSync, readdirSync, readSync } from "node:fs";
import { basename, join } from "node:path";
import { app } from "./package-mac";

export type Run = (...command: string[]) => string;

export const run: Run = (...cmd) => {
  const { APPLE_APP_PASSWORD: _, ...env } = process.env;
  const interactive = cmd[1] === "notarytool";
  const result = Bun.spawnSync(cmd, {
    env,
    stdin: "inherit",
    stderr: interactive ? "inherit" : "pipe",
  });
  const output = result.stdout.toString().trim();
  if (!result.success)
    throw Error(result.stderr?.toString().trim() || output || `${cmd[0]} failed`);
  return output;
};

export function identity(team: string, exec: Run) {
  const output = exec("security", "find-identity", "-v", "-p", "codesigning");
  const ids = output.matchAll(
    /^\s*\d+\) ([\da-fA-F]{40}) "Developer ID Application: .+ \(([A-Z0-9]+)\)"\s*$/gm,
  );
  const matches = Array.from(ids).filter((match) => match[2] === team);
  const id = matches[0]?.[1];
  if (!id || matches.length !== 1)
    throw Error(`Install exactly one valid Developer ID Application identity for ${team}`);
  return id;
}

// Inspect actual file headers, including fat binaries and extensionless helpers such as ShipIt.
const magic = new Set([0xfeedface, 0xfeedfacf, 0xcafebabe, 0xcafebabf]);
function machO(path: string) {
  const fd = openSync(path, "r");
  try {
    const bytes = Buffer.alloc(4);
    return (
      readSync(fd, bytes) === 4 &&
      (magic.has(bytes.readUInt32LE()) || magic.has(bytes.readUInt32BE()))
    );
  } finally {
    closeSync(fd);
  }
}

function* nested(dir: string): Generator<string> {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, item.name);
    if (item.isDirectory()) yield* nested(path);
    else if (item.isFile() && machO(path)) yield path;
  }
  if (/\.(app|framework|xpc)$/.test(dir)) yield dir;
}

function entitlements(path: string) {
  const name = basename(path);
  if (name === "Browzer.app" || name === "Browzer" || /^Browzer Helper(\.app)?$/.test(name))
    return "desktop";
  if (name === "bun" || name.includes("Helper (Plugin)")) return "jit-memory";
  if (name.startsWith("Browzer Helper") || name === "chrome-headless-shell") return "jit";
}

export function sign(path: string, id: string, exec: Run) {
  const args = ["--force", "--sign", id, "--timestamp"];
  if (!path.endsWith(".dmg")) {
    args.push("--options", "runtime");
    const role = entitlements(path);
    if (role) args.push("--entitlements", join(import.meta.dir, `${role}.plist`));
  }
  exec("codesign", ...args, path);
}

export function signApp(id: string, exec: Run, root = app) {
  for (const path of nested(root)) sign(path, id, exec);
}

if (import.meta.main) signApp(identity(process.env.APPLE_TEAM_ID ?? "", run), run);
