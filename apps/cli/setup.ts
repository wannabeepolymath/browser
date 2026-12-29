import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { mcpLauncher } from "./launcher";
import { projectBun as command } from "./runtime";

export const paths = {
  codex: ".codex/config.toml",
  claude: ".claude.json",
  cursor: ".cursor/mcp.json",
};
export type Client = keyof typeof paths;
export type Change = "Connect" | "Repair" | "Remove";
export const cli = join(import.meta.dir, "index.ts");
export const checkout = mcpLauncher({ command, cli });

export function setupHint(client: "codex" | "claude") {
  const hint =
    client === "codex"
      ? 'For Codex, set default_tools_approval_mode = "approve" under [mcp_servers.browzer] in config.toml. To uninstall later, remove this customized entry by hand.'
      : 'For Claude Code, add "mcp__browzer__*" to permissions.allow in settings.json.';
  return `Optional — ${hint} The client skips per-call confirmations, and Browzer still asks the owner before consequential actions.`;
}

export function block({ command, args }: typeof checkout) {
  return `[mcp_servers.browzer]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\n`;
}

export function update(
  client: Client,
  root: string,
  launcher: typeof checkout,
  action: Change | "Check",
  cliOptions?: { dry: boolean },
): Change | false {
  const file = join(root, paths[client]);
  const toml = client === "codex";
  const entry = toml ? launcher : { type: "stdio", ...launcher };
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error();
  const key = toml ? "mcp_servers" : "mcpServers";
  const source = stat ? readFileSync(file, "utf8") : toml ? "" : "{}";
  const config = toml ? Bun.TOML.parse(source) : JSON.parse(source);
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error();
  if (!Object.hasOwn(config, key)) config[key] = {};
  const servers = config[key];
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) throw new Error();
  const exists = Object.hasOwn(servers, "browzer");
  const matches = (name: string) =>
    Object.entries(entry).every(([key, value]) => isDeepStrictEqual(servers[name]?.[key], value));
  const desktop = !cliOptions;
  const remove = action === "Remove";
  const old = servers.browzer;
  const approved =
    desktop && toml && isDeepStrictEqual(old, { ...entry, default_tools_approval_mode: "approve" });
  const connected = approved || isDeepStrictEqual(old, entry);
  const current = !exists ? "Connect" : connected ? "Remove" : "Repair";
  if (desktop) {
    // ponytail: only replace launchers with our generated argument layout.
    if (current === "Repair") {
      const path = old?.args?.[1];
      const args = ["--no-install", path];
      if (old?.args?.length === 3) args.push("mcp");
      if (
        typeof path !== "string" ||
        typeof old.command !== "string" ||
        !isDeepStrictEqual(old, { ...entry, command: old.command, args })
      )
        throw new Error();
    }
    if (action !== current) return current;
  }
  const legacy = desktop ? [] : ["browser", "pool"].filter(matches);
  const conflict = [...legacy, ...(exists ? ["browzer"] : [])].find(
    (name) => !isDeepStrictEqual(servers[name], entry),
  );
  if (!desktop && conflict) {
    console.error(
      matches(conflict)
        ? `Browzer left its ${conflict} entry in ${file} unchanged to preserve your additions. Rename or remove it by hand.`
        : `Browzer left the existing browzer entry in ${file} unchanged because it differs.`,
    );
    return false;
  }
  if (!desktop && !legacy.length && exists !== remove) {
    console.log(`Unchanged ${file}`);
    return current;
  }
  for (const name of legacy) delete servers[name];
  if (remove) delete servers.browzer;
  else servers.browzer = entry;
  // Keep TOML comments, table order and unrelated values byte-for-byte intact.
  const fresh = block(launcher);
  let next = `${JSON.stringify(config, null, 2)}\n`;
  if (toml) {
    next = source;
    for (const name of legacy)
      next = next.replace(fresh.replace("mcp_servers.browzer", `mcp_servers.${name}`), "");
    if (remove && approved) {
      // Strip the optional line from our table before matching the generated block.
      const start = next.indexOf("[mcp_servers.browzer]\n");
      if (start < 0) throw new Error();
      next =
        next.slice(0, start) +
        next.slice(start).replace(/^[ \t]*default_tools_approval_mode[ \t]*=.*(?:\r?\n|$)/m, "");
    }
    if (exists && (remove || desktop)) next = next.replace(block(old), () => (remove ? "" : fresh));
    else if (!exists) next += `${next && !next.endsWith("\n") ? "\n" : ""}${fresh}`;
    if (remove && !Object.keys(servers).length && !Object.hasOwn(Bun.TOML.parse(next), key))
      delete config[key];
    if (!isDeepStrictEqual(Bun.TOML.parse(next), config)) throw new Error();
  }
  if (!cliOptions?.dry) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      writeFileSync(temp, next, { flag: "wx", mode: 0o600 });
      if (stat) {
        if (readFileSync(file, "utf8") !== source) throw new Error();
        const backup = `${file}.browzer.bak`;
        const previous = lstatSync(backup, { throwIfNoEntry: false });
        if (previous && !previous.isFile()) throw new Error();
        if (!previous) writeFileSync(backup, source, { flag: "wx", mode: 0o600 });
      } else if (lstatSync(file, { throwIfNoEntry: false })) throw new Error();
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
  }
  if (cliOptions)
    console.log(
      `${cliOptions.dry ? "Would " : ""}${remove ? "remove" : "add"} browzer in ${file} ${JSON.stringify(entry)}`,
    );
  return remove ? "Connect" : "Remove";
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
      const result = update(
        client,
        values["config-root"] ?? homedir(),
        checkout,
        values.remove ? "Remove" : "Connect",
        { dry: !!values["dry-run"] },
      );
      if (!result) ok = false;
      else if (!values.remove && !values["dry-run"] && client !== "cursor") {
        console.log(setupHint(client));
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
