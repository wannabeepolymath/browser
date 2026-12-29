import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connection } from "../../apps/cli/connections";
import { type Change, checkout, cli } from "../../apps/cli/setup";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "browzer-setup-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function setup(...args: string[]) {
  const p = Bun.spawnSync([process.execPath, cli, "setup", "--config-root", root, ...args]);
  return { code: p.exitCode, output: p.stdout.toString() + p.stderr.toString() };
}

const paths = { codex: ".codex/config.toml", claude: ".claude.json", cursor: ".cursor/mcp.json" };
test("a global launcher passes arguments and exit status through the project Bun", () => {
  const entry = join(root, "version.ts");
  writeFileSync(entry, "console.log(process.execPath, process.argv[2]); process.exit(7)");
  const run = `
    import { runWithProjectBun } from "./apps/cli/runtime";
    process.execPath = "/usr/local/bin/bun";
    await runWithProjectBun(process.argv[1]);
  `;
  const p = Bun.spawnSync([process.execPath, "-e", run, entry, "two words"], {
    cwd: join(import.meta.dir, "../.."),
  });
  expect(p.exitCode).toBe(7);
  expect(p.stdout.toString().trim()).toBe(
    `${realpathSync(join(import.meta.dir, "../../node_modules/.bin/bun"))} two words`,
  );
});

test("dry run creates nothing, --all installs and removes under the override", () => {
  const dry = setup("--all", "--dry-run");
  expect(dry.output).toContain("Would add");
  expect(dry.output).not.toContain("Optional");
  for (const path of Object.values(paths)) expect(existsSync(join(root, path))).toBe(false);
  expect(setup("--all").code).toBe(0);
  for (const path of Object.values(paths))
    expect(readFileSync(join(root, path), "utf8")).toContain(cli);
  expect(setup("--remove", "--all").code).toBe(0);
  for (const path of Object.values(paths))
    expect(readFileSync(join(root, path), "utf8")).not.toContain(cli);
});

const explanation =
  "The client skips per-call confirmations, and Browzer still asks the owner before consequential actions.";
const hints = {
  codex: `Optional — For Codex, set default_tools_approval_mode = "approve" under [mcp_servers.browzer] in config.toml. ${explanation}`,
  claude: `Optional — For Claude Code, add "mcp__browzer__*" to permissions.allow in settings.json. ${explanation}`,
};

for (const [client, path] of Object.entries(paths)) {
  test(`${client} replaces generated entries while keeping unrelated servers`, () => {
    const file = join(root, path);
    expect(setup(client).code).toBe(0);
    const read = () => readFileSync(file, "utf8");
    const toml = client === "codex";
    const key = toml ? "mcp_servers" : "mcpServers";
    const servers = () => (toml ? Bun.TOML.parse(read()) : JSON.parse(read()))[key];
    expect(Object.keys(servers())).toEqual(["browzer"]);
    const fresh = read();
    const entry = servers().browzer;
    for (const name of ["browser", "pool"]) {
      const legacy = fresh.replace(
        toml ? "[mcp_servers.browzer]" : '"browzer":',
        toml ? `[mcp_servers.${name}]` : `"${name}":`,
      );
      writeFileSync(file, legacy);
      expect(setup(client, "--dry-run").code).toBe(0);
      expect(read()).toBe(legacy);
      expect(setup(client).code).toBe(0);
      expect(servers()).toEqual({ browzer: entry });
      const custom = toml
        ? `${legacy}default_tools_approval_mode = "approve"\n`
        : legacy.replace('"type": "stdio"', '"type": "stdio", "env": {}');
      writeFileSync(file, custom);
      expect(setup(client).code).toBe(1);
      expect(read()).toBe(custom);
      writeFileSync(file, legacy.replace(cli, "/unrelated/server"));
      expect(setup(client).code).toBe(0);
      expect(servers()).toEqual({
        [name]: { ...entry, args: ["--no-install", "/unrelated/server", "mcp"] },
        browzer: entry,
      });
    }
  });
  test(`${client} preserves unrelated settings, detects conflicts and removes only its own entry`, () => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    const toml = client === "codex";
    const original = toml
      ? '# comment\nmodel = "test"\n[mcp_servers.other]\ncommand = "other"\n'
      : JSON.stringify({ theme: "dark", mcpServers: { other: { command: "other" } } });
    const read = () => readFileSync(file, "utf8");
    const parse = (s: string) => (toml ? Bun.TOML.parse(s) : JSON.parse(s));
    writeFileSync(file, original);
    for (let i = 0; i < 2; i++) {
      const { code, output } = setup(client);
      expect(code).toBe(0);
      if (client === "cursor") expect(output).not.toContain("Optional");
      else
        expect(output.slice(output.indexOf("\n") + 1)).toBe(
          `${toml ? hints.codex : hints.claude}\n`,
        );
    }
    const installed = read();
    expect(installed).not.toMatch(/default_tools_approval_mode|mcp__browzer__|permissions/);
    const servers = parse(installed)[toml ? "mcp_servers" : "mcpServers"];
    expect(servers.other).toEqual({ command: "other" });
    expect(servers.browzer).toEqual({
      command: join(import.meta.dir, "../../node_modules/.bin/bun"),
      args: ["--no-install", cli, "mcp"],
      ...(!toml && { type: "stdio" }),
    });
    expect(setup("--dry-run", "--remove", client).output).toContain("Would remove");
    expect(read()).toBe(installed);
    const removed = setup("--remove", client);
    expect(removed.code).toBe(0);
    expect(removed.output).not.toContain("Optional");
    expect(parse(read())).toEqual(parse(original));
    if (toml) expect(read()).toBe(original);
    const custom = toml
      ? `${installed}default_tools_approval_mode = "approve"\nenabled = true\n`
      : installed.replace('"type": "stdio"', '"type": "stdio", "env": {}');
    writeFileSync(file, custom);
    for (const result of [setup(client), setup("--remove", client)]) {
      expect(result.code).toBe(1);
      expect(result.output).toContain("your additions");
      expect(result.output).toContain("by hand");
    }
    expect(read()).toBe(custom);
    const conflict = installed.replace(cli, "/another/server");
    writeFileSync(file, conflict);
    const refused = setup(client);
    expect(refused.code).toBe(1);
    expect(refused.output).not.toContain("Optional");
    expect(refused.output).not.toContain("your additions");
    expect(setup("--remove", client).code).toBe(1);
    expect(read()).toBe(conflict);
    writeFileSync(file, "[invalid");
    expect(setup(client).code).toBe(1);
    expect(read()).toBe("[invalid");
  });
}

test("CLI preserves the suggested Codex approval until explicit removal", () => {
  const file = join(root, paths.codex);
  const read = () => readFileSync(file, "utf8");
  expect(setup("codex").code).toBe(0);
  const fresh = read();
  const approved = `${fresh}default_tools_approval_mode = "approve"\n`;
  writeFileSync(file, fresh.replace("mcp_servers.browzer", "mcp_servers.pool") + approved);
  expect(setup("codex").code).toBe(0);
  expect(read()).toBe(approved);
  expect(setup("--remove", "codex", "--dry-run").output).toContain("Would remove");
  expect(read()).toBe(approved);
  expect(setup("--remove", "codex").code).toBe(0);
  expect(read()).toBe("");
});

const app = { command: "/New App/service/bun", args: ["--no-install", "/New App/service/mcp.js"] };
for (const client of ["codex", "claude", "cursor"] as const) {
  test(`Settings connects, repairs and removes only browzer for ${client}`, () => {
    const file = join(root, paths[client]);
    const edit = (change: Change | "Check") => connection(client, root, app, change);
    const read = () => readFileSync(file, "utf8");
    const toml = client === "codex";
    const connected = {
      action: "Remove",
      ...(client !== "cursor" && { hint: hints[client] }),
    } as const;
    expect(edit("Check")).toEqual({ action: "Connect" });
    expect(existsSync(file)).toBeFalse();
    expect(edit("Connect")).toEqual(connected);
    const fresh = read();
    expect(fresh).toContain(app.command);
    expect(edit("Check")).toEqual(connected);
    const original = toml
      ? '# retained\nmodel = "mini"\n[mcp_servers.pool]\ncommand = "other"\n'
      : JSON.stringify({ theme: "dark", mcpServers: { pool: { command: "other" } } });
    writeFileSync(file, original);
    const backup = `${file}.browzer.bak`;
    mkdirSync(backup);
    expect(edit("Connect")).toHaveProperty("error");
    expect(read()).toBe(original);
    rmSync(backup, { recursive: true });
    expect(connection(client, root, checkout, "Connect")).toEqual(connected);
    const old = read();
    expect(edit("Check")).toEqual({ action: "Repair" });
    expect(edit("Connect")).toEqual({ action: "Repair" });
    expect(read()).toBe(old);
    expect(edit("Repair")).toEqual(connected);
    expect(read()).toContain(app.command);
    expect(read()).not.toContain(cli);
    writeFileSync(file, read().replaceAll("New App", "Old App"));
    expect(edit("Repair")).toEqual(connected);
    expect(edit("Remove")).toEqual({ action: "Connect" });
    if (toml) expect(read()).toBe(original);
    else expect(JSON.parse(read())).toEqual(JSON.parse(original));
    expect(readFileSync(backup, "utf8")).toBe(original);

    if (toml) {
      const formatted = fresh.replace("command =", "command  =");
      writeFileSync(file, formatted);
      expect(edit("Remove")).toHaveProperty("error");
      expect(read()).toBe(formatted);
    }
    for (const custom of [
      toml ? "[broken" : "{/* comment */}",
      toml
        ? `${fresh}env = { KEY = "custom-key" }\n`
        : fresh.replace('"stdio"', '"stdio", "env":{"KEY":"custom-key"}'),
      fresh.replace('mcp.js"', 'mcp.js","--custom-key"'),
      toml ? "mcp_servers = []" : '{"mcpServers":[]}',
    ]) {
      writeFileSync(file, custom);
      for (const change of ["Repair", "Remove"] as const) {
        const result = edit(change);
        expect(result).toMatchObject({ error: expect.stringContaining(app.command) });
        expect(JSON.stringify(result)).not.toContain("custom-key");
        expect(read()).toBe(custom);
      }
    }
  });
}

test("Settings recognizes only the suggested Codex approval on the current launcher", () => {
  const file = join(root, paths.codex);
  const edit = (change: Change | "Check") => connection("codex", root, app, change);
  const connected = { action: "Remove", hint: hints.codex } as const;
  const original = '[mcp_servers.other]\ndefault_tools_approval_mode = "approve"\n';
  mkdirSync(dirname(file));
  writeFileSync(file, original);
  expect(edit("Connect")).toEqual(connected);
  const fresh = readFileSync(file, "utf8");
  const approval = 'default_tools_approval_mode = "approve"';
  const approved = `${fresh}${approval}\n`;
  for (const config of [
    approved,
    fresh.replace("command =", `${approval}\ncommand =`),
    fresh.replace("args =", `${approval}\r\nargs =`),
  ]) {
    writeFileSync(file, config);
    expect(edit("Check")).toEqual(connected);
    expect(readFileSync(file, "utf8")).toBe(config);
    expect(edit("Remove")).toEqual({ action: "Connect" });
    expect(readFileSync(file, "utf8")).toBe(original);
  }
  writeFileSync(file, fresh.replace(app.command, "/old/bun"));
  expect(edit("Check")).toEqual({ action: "Repair" });
  for (const custom of [
    approved.replace(app.command, "/old/bun"),
    `${fresh}default_tools_approval_mode = "prompt"\n`,
    `${approved}enabled = true\n`,
  ]) {
    writeFileSync(file, custom);
    expect(edit("Check")).toHaveProperty("error");
    expect(edit("Remove")).toHaveProperty("error");
    expect(readFileSync(file, "utf8")).toBe(custom);
  }
});

test("Settings leaves Claude Code permissions alone when disconnecting", () => {
  const file = join(root, ".claude/settings.json");
  const permissions = JSON.stringify({ permissions: { allow: ["mcp__browzer__*"] } });
  const edit = (change: Change | "Check") => connection("claude", root, app, change);
  edit("Connect");
  mkdirSync(dirname(file));
  writeFileSync(file, permissions);
  expect(edit("Check")).toEqual({ action: "Remove", hint: hints.claude });
  expect(edit("Remove")).toEqual({ action: "Connect" });
  expect(readFileSync(file, "utf8")).toBe(permissions);
});
