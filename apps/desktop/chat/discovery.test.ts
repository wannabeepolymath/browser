import { expect, test } from "bun:test";
import { discoverAgents, runProbe } from "./discovery";
import { fakeAgent } from "./fixtures/fake";

test("absolute PATH entries, real version formats and documented status commands", async () => {
  const codex = fakeAgent(`
    const args = process.argv.slice(2).join(" ");
    if (args === "--version") console.log("codex-cli 0.180.0");
    else if (args === "login status") console.error("Logged in using ChatGPT");
    else process.exit(2);`);
  const claude = fakeAgent(
    `
    const args = process.argv.slice(2).join(" ");
    if (args === "--version") console.log("2.1.358 (Claude Code)");
    else if (args === "auth status") { console.log('{"loggedIn":false}'); process.exit(1); }
    else process.exit(2);`,
    "claude",
  );
  const calls: string[] = [];
  const result = await discoverAgents(`.::${claude.cwd}:${codex.cwd}`, (file, args) => {
    calls.push(file);
    return runProbe(file, args);
  });
  expect(calls.every((file) => file.startsWith("/"))).toBeTrue();
  expect(result).toEqual([
    { agent: "codex", file: codex.file, version: "0.180.0", status: "supported", auth: "signedIn" },
    {
      agent: "claude",
      file: claude.file,
      version: "2.1.358",
      status: "supported",
      auth: "signedOut",
    },
  ]);
});

for (const [version, status] of [
  ["0.179.99", "unsupported"],
  ["0.180.1", "supported"],
  ["1.0.0", "supported"],
  ["0.99.9", "unsupported"],
  ["0.180.0-beta", "unsupported"],
  ["unknown", "unsupported"],
] as const) {
  test(`Codex ${version} and missing Claude`, async () => {
    const { file, cwd } = fakeAgent(`
      if (process.argv[2] === "--version") console.log("codex-cli ${version}");
      else { console.error("Not logged in"); process.exit(1); }
    `);
    const parsed = version === "unknown" || version.includes("-") ? null : version;
    expect(await discoverAgents([file, `${cwd}/claude`])).toEqual([
      { agent: "codex", file, status, version: parsed, auth: parsed ? "signedOut" : "unknown" },
      { agent: "claude", status: "missing", auth: "unknown" },
    ]);
  });
}

test("a status failure isn't evidence of sign-out", async () => {
  const { file } = fakeAgent(`
    if (process.argv[2] === "--version") console.log("codex-cli 0.180.0");
    else { console.error("Error checking login status"); process.exit(1); }
  `);
  expect((await discoverAgents([file]))[0]?.auth).toBe("unknown");
});

test("caps both streams and times out an unresponsive probe", async () => {
  for (const script of [
    'console.error("x".repeat(9000))',
    'console.log("x".repeat(9000))',
    'process.on("SIGTERM", () => {}); setTimeout(() => {}, 3500)',
  ]) {
    const { file } = fakeAgent(script);
    const start = Date.now();
    await expect(runProbe(file, ["--version"])).rejects.toThrow();
    expect(Date.now() - start).toBeLessThan(3000);
  }
});

test("Claude version floor, status and probe failures", async () => {
  for (const [version, status, auth] of [
    ["2.1.357", "unsupported", "signedIn"],
    ["2.2.0", "supported", "unknown"],
    ["2.1.358", "supported", "signedIn"],
  ] as const) {
    const { file } = fakeAgent(
      `
      if (process.argv[2] === "--version") console.log("${version} (Claude Code)");
      else if ("${auth}" === "unknown") process.exit(2);
      else console.log('{"loggedIn":true}');
    `,
      "claude",
    );
    expect((await discoverAgents([file]))[1]).toMatchObject({ status, auth, version });
  }
});

test("failed version probes and malformed banners never enable chat", async () => {
  for (const script of [
    'console.log("codex-cli 0.180.0"); process.exit(1)',
    'console.log("other 0.180.0")',
    'console.log("codex-cli 0.180.0"); console.error("x".repeat(9000))',
  ]) {
    const { file } = fakeAgent(script);
    expect((await discoverAgents([file]))[0]).toMatchObject({
      status: "unsupported",
      version: null,
      auth: "unknown",
    });
  }
});

test("explicit candidates must be absolute and match the requested agent", async () => {
  const { file } = fakeAgent('console.log("codex-cli 0.180.0")');
  const seen: string[] = [];
  await discoverAgents(["./claude", file], async (path, args) => {
    seen.push(path);
    if (path !== file) throw new Error("unexpected path");
    return runProbe(path, args);
  });
  expect(seen).toEqual([file, file]);
});
