// Run with the project Bun. Hosted clients must request engine: "hosted" at session creation.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Action, Observation, Output } from "@browzer/protocol";
import { type Client, connect } from "@browzer/sdk";
import { projectBun } from "../apps/cli/runtime";
import { until } from "../tests/client";
import { startFixtureServer } from "../tests/fixtures/server";

const { values: options } = parseArgs({
  options: {
    hosted: { type: "boolean" },
    "approve-after": { type: "string" },
    "no-owner": { type: "boolean" },
    dir: { type: "string" },
    "self-check": { type: "boolean" },
  },
});
const { hosted, "no-owner": noOwner, "self-check": check } = options;
const delay = Number(options["approve-after"] ?? 3) * 1000;
assert(!noOwner || options["approve-after"] === undefined, "Choose --no-owner or --approve-after");
assert(!check || !noOwner, "--self-check needs an owner");
assert(Number.isFinite(delay) && delay >= 0, "Expected nonnegative seconds for --approve-after");
const root = resolve(import.meta.dir, "..");
const desktop = join(root, "apps/desktop");
const bundle = ["main.cjs", "preload.cjs", "page.cjs", "chrome.js", "style.css"];
if (hosted && bundle.some((file) => !fs.existsSync(join(desktop, "dist", file))))
  throw Error(
    "Missing desktop bundle. Run ../../node_modules/.bin/bun run bundle in apps/desktop.",
  );
const engine = hosted ? "hosted" : "headless";
const dir =
  options.dir === undefined ? fs.mkdtempSync("/tmp/browzer-trial-") : resolve(options.dir);
const path = (name: string) => join(dir, name);
// The hidden desktop uses its data directory for downloads. On case-insensitive
// volumes its Browzer folder would collide with the browzer launcher.
const data = path("data");
const socketPath = join(data, "agents/browzer.sock");
const env = { HOME: dir, TMPDIR: dir, BROWZER_SOCKET: socketPath, BROWZER_TEST_SERVICE: "1" };
const cli = path("browzer");
const stop = Promise.withResolvers<undefined>();
const children: Bun.Subprocess[] = [];
let closing = false;
let client: Client | undefined;
let fixture: Awaited<ReturnType<typeof startFixtureServer>> | undefined;
let step = "setup";

function spawn(cmd: string[], extra = {}, cwd = dir) {
  assert(!closing);
  const child = Bun.spawn(cmd, {
    cwd,
    env: { PATH: process.env.PATH, ...env, ...extra },
    stdout: cmd[0] === cli ? "pipe" : "ignore",
    stderr: cmd[0] === cli ? "pipe" : "inherit",
  });
  children.push(child);
  fs.appendFileSync(path("pids"), `${child.pid}\n`);
  return child;
}

function wrappers(fixtureUrl: string) {
  const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  const exports = Object.entries(env)
    .map(([k, v]) => `export ${k}=${quote(v)}`)
    .join("\n");
  function wrapper(file: string, command: string) {
    fs.writeFileSync(
      path(file),
      `#!/bin/sh\nunset BROWZER_CONTROL_TOKEN BROWZER_RESUME_TOKEN\n${exports}\nexec ${command} "$@"\n`,
      { mode: 0o700 },
    );
  }
  wrapper("browzer", `${quote(projectBun)} --no-install ${quote(join(root, "apps/cli/index.ts"))}`);
  wrapper(
    "run-ts",
    `env NODE_PATH=${quote(join(root, "node_modules"))} ${quote(projectBun)} --no-install`,
  );
  wrapper("run-py", `env PYTHONPATH=${quote(dir)} python3`);
  fs.copyFileSync(join(root, "packages/python/browzer.py"), path("browzer.py"));
  const mcp = { command: cli, args: ["mcp"], env };
  const info = JSON.stringify({ dir, fixtureUrl, socketPath, engine, mcp }, null, 2);
  fs.writeFileSync(path("trial.json"), `${info}\n`);
  console.log(info);
}

// Runs in Bun for headless, or in the isolated chrome renderer for hosted.
async function approve(
  ms: number,
  pending: () => Promise<string[]>,
  allow: (id: string) => Promise<unknown>,
) {
  const due = new Map<string, number>();
  for (;;) {
    const ids = await pending();
    for (const id of due.keys()) if (!ids.includes(id)) due.delete(id);
    for (const id of ids) {
      if (!due.has(id)) due.set(id, Date.now() + ms);
      if (Date.now() >= (due.get(id) ?? Infinity) && (await allow(id)) !== false)
        due.set(id, Infinity);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function launchHeadless(token: string) {
  // The standalone service has no export destination. Give only this trial one.
  const entry = `
    import { startService } from ${JSON.stringify(join(root, "apps/service/index.ts"))};
    const controlToken = process.env.BROWZER_CONTROL_TOKEN;
    delete process.env.BROWZER_CONTROL_TOKEN;
    const service = await startService({ controlToken, downloads: ${JSON.stringify(data)} });
    for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => service.close());
  `;
  return spawn([projectBun, "--no-install", "-e", entry], {
    BROWZER_CONTROL_TOKEN: token,
    PLAYWRIGHT_BROWSERS_PATH:
      process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), "Library/Caches/ms-playwright"),
  });
}

function launchDesktop() {
  const cwd = path("desktop");
  fs.mkdirSync(cwd);
  // Like shared-journey.ts, skip the service's eager, unused Chromium. Scope this
  // Bun preload to the desktop child's cwd, never the CLI or an agent's SDK.
  fs.writeFileSync(join(cwd, "bunfig.toml"), 'preload = ["./hosted.ts"]\n');
  fs.writeFileSync(
    join(cwd, "hosted.ts"),
    `
    import { Runtime } from ${JSON.stringify(join(root, "packages/browser-runtime"))};
    import { appendFileSync } from "node:fs";
    appendFileSync(${JSON.stringify(path("pids"))}, process.pid + "\\n");
    Runtime.start = async () => ({ onDisconnect() {}, async close() {} });
  `,
  );
  // The token belongs to Control. Use the same bridge and prompt delay as Allow once.
  const owner = `
    new Promise(resolve => {
      let ids = [];
      window.browzer.subscribe(({ agents }) => {
        if (!agents.centre || agents.status !== "connected") return;
        ids = agents.centre.approvals.filter(a => a.status === "pending").map(a => a.id);
        resolve(true);
      });
      window.browzer.send("command", "agents");
      (${approve})(${delay}, async () => ids, id => window.browzer.agent("approve_once", id));
    })
  `;
  const preload = join(cwd, "hidden.cjs");
  fs.writeFileSync(
    preload,
    `
    const { app } = require("electron");
    const fail = e => { console.error(e); app.exit(1); };
    process.on("SIGTERM", () => app.quit());
    app.on("browser-window-created", (_, win) => {
      const visible = () => fail("Hidden Electron window shown or focused");
      if (win.isVisible() || win.isFocused()) visible();
      for (const event of ["show", "focus", "enter-full-screen", "enter-html-full-screen"])
        win.on(event, visible);
      const wc = win.webContents;
      wc.once("did-finish-load", async () => {
        if (wc.getURL() !== "browzer://chrome/") return;
        try {
          wc.setBackgroundThrottling(false);
          await wc.executeJavaScript(${JSON.stringify(noOwner ? "true" : owner)});
          require("node:fs").writeFileSync("ready", "");
        } catch (e) { fail(e); }
      });
    });
  `,
  );
  return spawn(
    [
      require("electron"),
      "-r",
      preload,
      desktop,
      `--user-data-dir=${data}`,
      "--use-mock-keychain",
      "--password-store=basic",
      "--use-fake-device-for-media-stream",
      "--disable-audio-output",
      "--no-error-dialogs",
      "--no-proxy-server",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    ],
    { BROWZER_SMOKE_DIR: data, BROWZER_SMOKE_APPROVAL_MS: "60000", PLAYWRIGHT_BROWSERS_PATH: cwd },
    cwd,
  );
}

async function command(args: string[], review = false) {
  step = args.join(" ");
  const child = spawn([cli, ...args, "--json"]);
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  assert.equal(code, review ? 1 : 0, err || out);
  if (!review) return JSON.parse(out || "null");
  const { error } = JSON.parse(err);
  assert.equal(error.code, "approval_required");
  assert(error.approvalId);
  return error;
}

type ExportClient = Pick<
  Client,
  "tab_create" | "action_run" | "diagnostics" | "download_export" | "approval_status"
>;

async function approved(approvalId: string, status: Client["approval_status"]) {
  let review: Output<"approval_status">;
  do {
    review = await status({ approvalId, waitMs: 30000 });
  } while (review.status === "pending");
  assert.equal(review.status, "approved", review.reason);
  return review;
}

async function checkExport(
  origin: string,
  sessionId: string,
  agent: ExportClient,
  expected: string,
) {
  const { id: tabId, ownership } = await agent.tab_create({ sessionId });
  const tab = { tabId, generation: ownership.generation };
  const act = (action: Action) => agent.action_run({ ...tab, action });
  await act({ kind: "goto", url: `${origin}/files` });
  const snapshot = (await act({ kind: "snapshot" })) as Observation;
  const ref = snapshot.elements.find((e) => e.testId === "download")?.ref;
  assert(ref, "Missing download link");
  await act({ kind: "click", ref });
  let downloadId: string | undefined;
  await until(async () => {
    const file = (await agent.diagnostics({ tabId })).downloads?.[0];
    if (file?.state !== "completed") return false;
    downloadId = file.downloadId;
    return true;
  });
  assert(downloadId, "Missing completed download ID");
  const request = { ...tab, downloadId };
  const first = await agent.download_export(request).catch((error) => error);
  assert.equal(first.code, "approval_required");
  const { approvalId } = first;
  assert(approvalId);
  await approved(approvalId, agent.approval_status);
  const saved = await agent.download_export({ ...request, approvalId });
  const destination = join(data, "Browzer", expected);
  assert.equal(saved.path, destination);
  assert.deepEqual(fs.readFileSync(destination), Buffer.from("North pier, sample 42\n"));
}

async function selfCheck(origin: string) {
  const start = ["session", "start", "--engine", engine, "--local-origin", origin];
  const { id: sessionId, taskId } = await command([...start, "Register for Bird count"]);
  const call = (op: string, input: object, review = false) =>
    command(["--session", sessionId, "call", op, JSON.stringify(input)], review);
  const { id: tabId, ownership } = await call("tab_create", { sessionId });
  const act = (action: Action, review = false) =>
    call("action_run", { tabId, generation: ownership.generation, action }, review);
  async function snapshot() {
    const { elements }: Observation = await act({ kind: "snapshot" });
    return (id: string) => {
      const ref = elements.find((e) => e.testId === id)?.ref;
      assert(ref, `Missing ${id}`);
      return ref;
    };
  }
  await act({ kind: "goto", url: `${origin}/form` });
  let ref = await snapshot();
  await act({ kind: "fill", ref: ref("name"), value: "Ada" });
  await act({ kind: "fill", ref: ref("email"), value: "ada@example.test" });
  await act({ kind: "click", ref: ref("next") });
  ref = await snapshot();
  await act({ kind: "select", ref: ref("workshop"), value: "birds" });
  await act({ kind: "click", ref: ref("review") });
  ref = await snapshot();
  const submit = { kind: "submit", ref: ref("submit") } as const;
  const before = Date.now();
  const { approvalId } = await act(submit, true);
  const after = Date.now();
  const review = await approved(approvalId, (input) => call("approval_status", input));
  assert(
    review.expiresAt >= before + 60000 && review.expiresAt <= after + 60000,
    "Expected a 60-second review",
  );
  await act(submit);
  assert((await act({ kind: "wait", text: "Registration confirmed" })).met);
  const id = /Confirmation ID\s+(registration-\d+)/.exec(await act({ kind: "text" }))?.[1];
  assert(id, "Missing confirmation ID");
  await checkExport(
    origin,
    sessionId,
    {
      tab_create: (input) => call("tab_create", input),
      action_run: (input) => call("action_run", input),
      diagnostics: (input) => call("diagnostics", input),
      approval_status: (input) => call("approval_status", input),
      download_export: (input) => call("download_export", input, !input.approvalId),
    },
    "sample.txt",
  );
  await call("task_complete", { taskId, result: id });
  step = "export over one connection";
  const agent = await connect({ name: "Export check", socketPath });
  try {
    const session = await agent.session_create({ engine, localOrigins: [origin] });
    await checkExport(origin, session.id, agent, "sample (2).txt");
    await agent.task_complete({ taskId: session.task.id });
  } finally {
    await agent.close();
  }
  return `${id} exports (CLI and SDK)`;
}

async function run() {
  assert(!fs.readdirSync(dir).length, "--dir must be an existing empty directory");
  assert(Buffer.byteLength(socketPath) < 104, "Use a shorter directory for the service socket");
  fs.mkdirSync(data, { mode: 0o700 });
  fixture = await startFixtureServer();
  fs.writeFileSync(path("pids"), `${process.pid}\n`);
  step = `start ${engine}`;
  const token = crypto.randomUUID();
  const service = hosted ? launchDesktop() : launchHeadless(token);
  void service.exited.then((code) => stop.reject(Error(`${engine} exited (${code})`)));
  await until(
    () =>
      closing || (fs.existsSync(socketPath) && (!hosted || fs.existsSync(path("desktop/ready")))),
    20000,
  );
  if (closing) return undefined;
  const owner = !hosted && !noOwner;
  const controlToken = owner ? token : undefined;
  const connection = await connect({ name: "Trial", socketPath, controlToken });
  client = connection;
  const status = await connection.status();
  if (closing) return undefined;
  assert.equal(status.hostedAvailable, !!hosted);
  void connection.closed.then(() => stop.reject(Error("Trial service disconnected")));
  if (owner)
    void approve(
      delay,
      async () => (await connection.approvals_list()).map((a) => a.id),
      (approvalId) => connection.approval_decide({ approvalId, decision: "approve_once" }),
    ).catch(stop.reject);
  wrappers(fixture.url);
  return check ? selfCheck(fixture.url) : stop.promise;
}

for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.on(signal, () => stop.resolve(undefined));
let result: string | undefined;
try {
  result = await Promise.race([run(), stop.promise]);
  if (check) assert(result, "Interrupted");
} catch (error) {
  console.error(`FAIL ${step}`, error);
  process.exitCode = 1;
} finally {
  closing = true;
  await client?.close();
  for (const child of children.reverse()) {
    if (child.exitCode !== null || child.signalCode) continue;
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 8000);
    await child.exited;
    clearTimeout(timer);
  }
  await fixture?.close();
  if (options.dir === undefined) fs.rmSync(dir, { recursive: true, force: true });
}
if (result) console.log(`PASS ${engine} ${result}`);
