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
import { dirname, join } from "node:path";
import { cli } from "../../apps/cli/setup";

let root: string;
beforeEach(() => {
  root = mkdtempSync("/tmp/pool-setup-");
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
  expect(setup("--all", "--dry-run").output).toContain("Would add");
  for (const path of Object.values(paths)) expect(existsSync(join(root, path))).toBe(false);
  expect(setup("--all").code).toBe(0);
  for (const path of Object.values(paths))
    expect(readFileSync(join(root, path), "utf8")).toContain(cli);
  expect(setup("--remove", "--all").code).toBe(0);
  for (const path of Object.values(paths))
    expect(readFileSync(join(root, path), "utf8")).not.toContain(cli);
});

for (const [client, path] of Object.entries(paths)) {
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
    expect(setup(client).code).toBe(0);
    const installed = read();
    const servers = parse(installed)[toml ? "mcp_servers" : "mcpServers"];
    expect(servers.other).toEqual({ command: "other" });
    expect(servers.browser).toEqual({
      command: join(import.meta.dir, "../../node_modules/.bin/bun"),
      args: ["--no-install", cli, "mcp"],
      ...(!toml && { type: "stdio" }),
    });
    expect(setup(client).code).toBe(0);
    expect(setup("--dry-run", "--remove", client).output).toContain("Would remove");
    expect(read()).toBe(installed);
    expect(setup("--remove", client).code).toBe(0);
    expect(parse(read())).toEqual(parse(original));
    if (toml) expect(read()).toBe(original);
    const conflict = installed.replace(cli, "/another/server");
    writeFileSync(file, conflict);
    expect(setup(client).code).toBe(1);
    expect(setup("--remove", client).code).toBe(1);
    expect(read()).toBe(conflict);
    writeFileSync(file, "[invalid");
    expect(setup(client).code).toBe(1);
    expect(read()).toBe("[invalid");
  });
}
