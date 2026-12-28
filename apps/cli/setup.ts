import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { projectBun as command } from "./runtime";

const paths = { codex: ".codex/config.toml", claude: ".claude.json", cursor: ".cursor/mcp.json" };
export const cli = join(import.meta.dir, "index.ts");
const args = ["--no-install", cli, "mcp"];

function update(client: keyof typeof paths, root: string, remove: boolean, dry: boolean) {
  const file = join(root, paths[client]);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error();
  const toml = client === "codex";
  const key = toml ? "mcp_servers" : "mcpServers";
  const entry = toml ? { command, args } : { type: "stdio", command, args };
  const source = stat ? readFileSync(file, "utf8") : toml ? "" : "{}";
  const config = toml ? Bun.TOML.parse(source) : JSON.parse(source);
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error();
  if (!Object.hasOwn(config, key)) config[key] = {};
  const servers = config[key];
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) throw new Error();
  const exists = Object.hasOwn(servers, "browzer");
  const matches = (name: string) =>
    Object.entries(entry).every(([key, value]) => isDeepStrictEqual(servers[name]?.[key], value));
  const legacy = ["browser", "pool"].filter(matches);
  const conflict = [...legacy, ...(exists ? ["browzer"] : [])].find(
    (name) => !isDeepStrictEqual(servers[name], entry),
  );
  if (conflict) {
    console.error(
      matches(conflict)
        ? `Browzer left its ${conflict} entry in ${file} unchanged to preserve your additions. Rename or remove it by hand.`
        : `Browzer left the existing browzer entry in ${file} unchanged because it differs.`,
    );
    return false;
  }
  if (!legacy.length && exists !== remove) {
    console.log(`Unchanged ${file}`);
    return true;
  }
  for (const name of legacy) delete servers[name];
  if (remove) delete servers.browzer;
  else servers.browzer = entry;
  // Keep TOML comments, table order and unrelated values byte-for-byte intact.
  const block = `[mcp_servers.browzer]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\n`;
  let next = `${JSON.stringify(config, null, 2)}\n`;
  if (toml) {
    next = source;
    for (const name of legacy)
      next = next.replace(block.replace("mcp_servers.browzer", `mcp_servers.${name}`), "");
    if (remove) next = next.replace(block, "");
    else if (!exists) next += `${next && !next.endsWith("\n") ? "\n" : ""}${block}`;
    if (remove && !Object.keys(servers).length && !Object.hasOwn(Bun.TOML.parse(next), key))
      delete config[key];
    if (!isDeepStrictEqual(Bun.TOML.parse(next), config)) throw new Error();
  }
  if (!dry) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      writeFileSync(temp, next, { flag: "wx", mode: 0o600 });
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
  }
  console.log(
    `${dry ? "Would " : ""}${remove ? "remove" : "add"} browzer in ${file} ${JSON.stringify(entry)}`,
  );
  return true;
}

export async function run() {
  if (process.argv[2] === "mcp") {
    await (await import("../mcp")).serve();
    return 0;
  }
  try {
    const { values, positionals } = parseArgs({
      args: process.argv.slice(3),
      allowPositionals: true,
      options: {
        all: { type: "boolean" },
        remove: { type: "boolean" },
        "config-root": { type: "string" },
        "dry-run": { type: "boolean" },
      },
    });
    if (
      values.all
        ? positionals.length
        : positionals.length !== 1 || !Object.hasOwn(paths, positionals[0] ?? "")
    )
      throw new Error();
    let ok = true;
    for (const client of (values.all
      ? Object.keys(paths)
      : positionals) as (keyof typeof paths)[]) {
      if (!update(client, values["config-root"] ?? homedir(), !!values.remove, !!values["dry-run"]))
        ok = false;
      else if (!values.remove && !values["dry-run"] && client !== "cursor") {
        const hint =
          client === "codex"
            ? 'For Codex, set default_tools_approval_mode = "approve" under [mcp_servers.browzer] in config.toml. To uninstall later, remove this customized entry by hand.'
            : 'For Claude Code, add "mcp__browzer__*" to permissions.allow in settings.json.';
        console.log(
          `Optional — ${hint} The client skips per-call confirmations, and Browzer still asks the owner before consequential actions.`,
        );
      }
    }
    return ok ? 0 : 1;
  } catch {
    console.error(
      "Check the config file and arguments. Use browzer setup [--remove] (codex|claude|cursor|--all) [--dry-run] [--config-root DIR].",
    );
    return 1;
  }
}
