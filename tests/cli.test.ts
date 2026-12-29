import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { actionKinds, operationHelp } from "../apps/cli/help";
import { cli } from "../apps/cli/setup";
import { startService } from "../apps/service";
import { description, isOperation, type Operation, operations } from "../packages/protocol";
import { connect } from "../packages/sdk";
import { until } from "./client";
import { startFixtureServer } from "./fixtures/server";

function run(...args: string[]) {
  const p = Bun.spawnSync([process.execPath, cli, ...args], {
    env: { BROWZER_SOCKET: "/dev/null/offline" },
  });
  return { code: p.exitCode, out: p.stdout.toString().trim(), error: p.stderr.toString().trim() };
}

function checkExample(line: string) {
  const [, name, json] = line.match(/ call (\w+) '(.*)'$/) ?? [];
  if (!isOperation(name) || !json) throw Error(line);
  expect(operations[name].input.safeParse(JSON.parse(json)).success).toBeTrue();
}

test("offline help and every example match the agent protocol", () => {
  const names = (Object.keys(operations) as Operation[]).filter(
    (n) => operations[n].role !== "human",
  );
  const catalog = names.map((name) => ({ name, description: description(name) }));
  const { usage, examples, operations: list } = JSON.parse(run("--json", "--help").out);
  expect(list).toEqual(catalog);
  expect(JSON.parse(run("operations", "--json").out)).toEqual(list);
  expect(run("operations").out).toBe(catalog.map((o) => `${o.name}  ${o.description}`).join("\n"));
  expect(run("call", "--help").out).toBe(run("operations").out);
  expect(run("--help").out).toBe([usage, ...examples].join("\n"));
  expect(run("help")).toEqual({ code: 0, out: run("--help").out, error: "" });
  expect(run("--json", "help")).toEqual(run("--json", "--help"));
  expect(usage).toMatch(/call task_complete .*Report saved.*\n\n[^\n]*result.*120 characters/i);
  expect(usage).toContain("Objectives are limited to 120 characters.");
  expect(usage).toMatch(
    /120 characters.*--local-origin.*30 seconds.*unauthorized.*browzer operations/s,
  );
  expect(usage).toContain(actionKinds.join(", "));
  expect(usage).toMatch(/task_complete.*verified.*session close/);
  expect(examples.pop()).toBe("browzer session close SESSION");
  examples.forEach(checkExample);
  for (const name of names)
    if (name !== "session_create") checkExample(operationHelp(name, false) ?? "");
  for (const kind of actionKinds) {
    const line = operationHelp("action_run", false, kind) ?? "";
    expect(line).toContain(`"kind":"${kind}"`);
    checkExample(line);
  }
  expect(run("help", "approval_decide")).toEqual({
    code: 1,
    out: "",
    error: "browzer: approval_decide is owner-only.",
  });
});

test("operation help works without a session or service", () => {
  const create = run("help", "session_create").out;
  expect(create).toMatch(/browzer session start.*save.*resume.*--session/s);
  expect(create).not.toContain("browzer call session_create '{}'");
  expect(JSON.parse(run("--json", "help", "session_create").out)).toEqual(
    operations.session_create.input.toJSONSchema({ io: "input" }),
  );
  const tab = run("help", "tab_create").out;
  expect(tab).toContain("sessionId: string (required)");
  expect(run("call", "tab_create", "--help").out).toBe(tab);
  expect(run("--session", "missing", "call", "tab_create", "--help").out).toBe(tab);
  expect(run("help", "approval_status").out).toMatch(
    /approvalId: string \(required\).*waitMs: integer \(optional\)/s,
  );
  expect(run("help", "action_run").out).toMatch(/goto.*url.*wait.*ms.*wait.*text.*fill.*value/s);
  const go = run("help", "action_run", "goto").out;
  expect(go).toContain("url: string (required)");
  expect(go).not.toContain("click");
  expect(go).not.toContain("CSS pixels");
  expect(run("help", "session_status").out).toMatch(/disconnect.*resume.*owner/i);
  expect(operationHelp("action_run", false, "snapshot")).toMatch(/truncated.*since.*full/i);
  expect(operationHelp("action_run", false, "select")).toMatch(/label.*value attribute/i);
  expect(operationHelp("action_run", false, "scroll")).toMatch(
    /CSS pixels.*right.*down.*"x":0,"y":600/s,
  );
  for (const kind of ["click", "fill", "select", "submit"])
    expect(operationHelp("action_run", false, kind)).toContain(
      'null on success. Add "observe":"snapshot"',
    );
  expect(JSON.parse(run("--json", "help", "action_run").out)).toEqual(
    operations.action_run.input.toJSONSchema({ io: "input" }),
  );
  expect(
    JSON.parse(run("--json", "help", "action_run", "click").out).properties.action.anyOf,
  ).toMatchObject([{ properties: { kind: { const: "click" } } }]);
  expect(run("help", "action_run", "missing").code).toBe(1);
});

test("help shows schema limits, table calls and how to verify a click or submit", () => {
  const session = operationHelp("session_create", false);
  expect(session).toMatch(/objective: .*at most 120 characters/);
  expect(session).toMatch(/profile: .*1–256 characters/);
  expect(session).toMatch(/localOrigins: .*at most 128 items/);
  expect(operationHelp("task_complete", false)).toMatch(/result: .*at most 120 characters/);
  expect(operationHelp("task_progress", false)).toMatch(/message: .*1–256 characters/);
  expect(description("action_run")).toMatch(
    /owner can choose files.*handoff_request.*control_status.*fresh snapshot.*without retrying/,
  );
  expect(operationHelp("handoff_request", false)).toMatch(/reason: .*1–256 characters/);
  expect(operationHelp("action_run", false, "wait")).toMatch(/text: .*1–1024 characters/);
  expect(operationHelp("action_run", false, "fill")).toMatch(/ref: .*at least 1 character/);
  expect(operationHelp("action_run", false, "click")).toMatch(
    /canvas.*offset.*CSS pixels.*top-left/,
  );
  const table = operationHelp("action_run", false, "table") ?? "";
  expect(table).toMatch(/Without ref.*lists tables.*with ref.*columns and rows/);
  const calls = table.split("\n").filter((line) => line.startsWith("browzer "));
  expect(calls).toHaveLength(2);
  calls.forEach(checkExample);
  expect(calls[0]).toContain('"kind":"table"}');
  expect(calls[1]).toContain('"kind":"table","ref":"REF"');
  for (const kind of [undefined, "click", "submit"]) {
    expect(operationHelp("action_run", false, kind)).toMatch(verify);
    expect(operationHelp("action_run", false, kind)).toMatch(
      /nothing changes.*submit.*snapshot.*marked invalid.*repeating.*asking again/i,
    );
  }
  expect(operationHelp("action_run", false, "fill")).toMatch(
    /snapshots omit entered values.*visible page feedback.*submit.*marked invalid/i,
  );
  expect(operationHelp("action_run", false)).toContain("Without ref, table lists tables");
  expect(operationHelp("action_run", false, "fill")).not.toMatch(verify);
});

const verify =
  /page may still be updating.*wait with the expected text.*fresh snapshot.*before repeating/i;

async function invokeCli(
  path: string,
  commands: string[],
  code = 0,
  diagnostic?: string | { exact: string },
) {
  const child = Bun.spawn([process.execPath, cli, ...commands], {
    env: { BROWZER_SOCKET: path, BROWZER_TEST_SERVICE: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, error] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(await child.exited, error || out).toBe(code);
  if (code && commands.includes("screenshot")) expect(out).toBe("");
  if (typeof diagnostic === "object") expect(error).toBe(diagnostic.exact);
  else if (diagnostic === "") expect(error).toBe("");
  else if (diagnostic) expect(error).toContain(diagnostic);
  if (code && commands.includes("--url") && error.includes("approval_required"))
    expect(commands.includes("--json") ? JSON.parse(out).taskId : out).toContain("task");
  return code ? error : out;
}

test("CLI accepts older sessions, prints page lines and preserves JSON bytes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-"));
  const path = join(dir, "cli.sock");
  let result: unknown;
  const listings: unknown[] = [];
  const handoffs: unknown[] = [];
  const server = createServer((socket) =>
    socket.on("data", (line) => {
      const { id, method, params } = JSON.parse(line.toString());
      if (method === "handoff_request") {
        handoffs.push(params);
        if (handoffs.length === 1 && params.suggestedFile)
          return socket.write(
            `${JSON.stringify({ jsonrpc: "2.0", id, error: { data: { code: "invalid_request" } } })}\n`,
          );
      }
      if (method === "tab_list") {
        listings.push(params);
        if (listings.length === 1 && params.details)
          return socket.write(
            `${JSON.stringify({ jsonrpc: "2.0", id, error: { data: { code: "invalid_request" } } })}\n`,
          );
      }
      const hello = { agentId: "a", connectionId: "c", resumeToken: "r" };
      socket.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, result: method === "hello" ? hello : result })}\n`,
      );
    }),
  );
  await new Promise<void>((resolve) => server.listen(path, resolve));
  const invoke = (commands: string[], json = false) =>
    invokeCli(path, json ? [...commands, "--json"] : commands);
  const runCall = (name: string, input: object, json = false) =>
    invoke(["call", name, JSON.stringify(input)], json);
  try {
    const task = { id: "s", agent: { id: "a" }, state: "running" };
    const session = { id: "s", task, identityId: null, mode: "private" };
    result = session;
    expect(JSON.parse(await runCall("session_create", {}, true))).toEqual(result);
    expect(JSON.parse(await runCall("session_status", { sessionId: "s" }, true))).toEqual(result);
    result = [session];
    expect(JSON.parse(await runCall("session_list", {}, true))).toEqual([
      { ...session, engine: "headless" },
    ]);
    const by = { sessionId: "s" };
    const ownership = { controller: task.agent, generation: 0, observers: [] };
    const listed = { id: "t", ...by, ownership };
    result = [listed];
    expect(JSON.parse(await runCall("tab_list", by, true))).toEqual(result);
    expect(listings).toEqual([{ ...by, details: true }, by]);
    result = null;
    const manual = { tabId: "t", reason: "Attach the invoice to Billing" };
    const suggestion = { ...manual, suggestedFile: "invoice.pdf" };
    await runCall("handoff_request", suggestion, true);
    await runCall("handoff_request", suggestion, true);
    expect(handoffs).toEqual([suggestion, manual, suggestion]);
    result = [{ ...listed, url: "http://localhost:8000/cart", title: "Cart" }];
    expect(JSON.parse(await runCall("tab_list", by, true))).toEqual(result);
    expect(await runCall("tab_list", by)).toContain("http://localhost:8000/cart");
    expect(await runCall("tab_list", by)).toContain("Cart");
    for (const engine of ["hosted", "headless"]) {
      result = { ...session, id: crypto.randomUUID(), engine };
      const start = ["session", "start", "Read the survey"];
      const plain = await invoke(start);
      const output = JSON.parse(await invoke(start, true));
      expect(plain).toBe(
        `${output.id} (private, ${engine})\nWithin 30 seconds run browzer --session ${output.id} call tab_create '{"sessionId":"${output.id}"}'\nUse taskId s for task_complete, which also closes the session.\n${output.limits ? `${output.limits.join("\n")}\n` : ""}`,
      );
      if (engine === "hosted") {
        expect(output.limits).toHaveLength(3);
        expect(output.limits.join(" ")).toMatch(
          /dismiss.*prompt\(\).*popup tab per click.*shared saves only same-origin HTTPS or blob downloads.*iframe.*viewport/i,
        );
        expect(plain.split(output.limits.join("\n"))).toHaveLength(2);
      } else {
        expect(output).not.toHaveProperty("limits");
        expect(plain).not.toMatch(/popup tab|download export|prompt\(\)/);
      }
    }
    result = { ...session, id: crypto.randomUUID(), engine: "hosted", mode: "shared" };
    const shared = ["session", "start", "--shared", "Read the survey"];
    const { limits } = JSON.parse(await invoke(shared, true));
    expect(limits).toHaveLength(4);
    expect(limits[3]).toMatch(
      /diagnostics.*downloads only.*--local-origin.*each consequential action.*every time/i,
    );
    expect(await invoke(shared)).toContain(limits.join("\n"));
    const text = `${"A paragraph with spaces and %s\n".repeat(100)}Last line`;
    const element = { ref: "r", tag: "button", label: "Send", testId: null };
    const elements = [element];
    const snapshot = { id: "s", url: "", title: "Page", text, truncated: false, elements };
    const page = `${text}\nid: s\nurl: \ntitle: Page\ntruncated: false\nelement: ${JSON.stringify(element)}\n`;
    const tab = { tabId: "t", generation: 0 };
    const small = { met: true };
    for (const [action, value, plain] of [
      [{ kind: "text" }, text, `${text}\n`],
      [{ kind: "wait", text: "Last line" }, small, Bun.inspect.table([small])],
      [{ kind: "snapshot" }, snapshot, page],
    ] as const) {
      const input = { ...tab, action };
      result = value;
      expect(await runCall("action_run", input)).toBe(plain);
      expect(await runCall("action_run", input, true)).toBe(`${JSON.stringify(value)}\n`);
    }
    const click = { ...tab, action: { kind: "click", ref: "r" }, observe: "snapshot" };
    result = { actionResult: null, observation: snapshot };
    expect(await runCall("action_run", click)).toBe(`${page}actionResult: null\n`);
    expect(await runCall("action_run", click, true)).toBe(`${JSON.stringify(result)}\n`);
    const blockedOrigin = "https://example.com";
    result = { actionResult: { actionResult: null, observation: snapshot }, blockedOrigin };
    expect(await runCall("action_run", click)).toBe(
      `${page}actionResult: null\nblockedOrigin: ${blockedOrigin}\n`,
    );
    result = { actionResult: null, observation: null, observationError: "cancelled" };
    expect(await runCall("action_run", click)).toBe(Bun.inspect.table([result]));
    result = null;
    const scroll = { ...tab, action: { kind: "scroll", x: 40, y: -200 } };
    expect(await runCall("action_run", scroll)).toBe("OK\n");
    expect(await runCall("action_run", scroll, true)).toBe("null\n");
    result = { base64: "iVBORw0KGgo=" };
    expect(await runCall("action_run", { ...tab, action: { kind: "screenshot" } })).toBe(
      "Screenshot (8 bytes). Save with browzer --session SESSION screenshot FILE.png\n",
    );
    result = { controller: { id: "a" }, observers: [], generation: 2 };
    expect(await runCall("control_status", { tabId: "t", afterGeneration: 1 })).toContain(
      `browzer call action_run '{"tabId":"t","generation":2,"action":{"kind":"snapshot"}}'`,
    );
    result = { actionResult: null, blockedOrigin };
    expect(await runCall("action_run", click)).toBe(Bun.inspect.table([result]));
    result = { id: "a", status: "approved", expiresAt: 1234 };
    const hint = JSON.parse(await runCall("approval_status", { approvalId: "a" }, true)).next;
    expect(hint).toMatch(verify);
    expect(hint).toContain("0 seconds remaining");
    expect(hint).toMatch(
      /has not run yet.*repeat the reviewed command now, once and unchanged.*exports.*approvalId.*then.*page may still be updating/i,
    );
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bare public operations suggest call syntax without contacting the service", () => {
  expect(run("status")).toEqual({
    code: 1,
    out: "",
    error: "browzer: invalid_request\nTry browzer call status '{}' or browzer help status.",
  });
  expect(JSON.parse(run("--json", "tab_create").error).hint).toContain(
    `browzer call tab_create '{"sessionId":"SESSION"}' or browzer help tab_create`,
  );
  expect(run("approval_decide").error).not.toContain("browzer call");
  expect(run("help", "unknown").error).toContain("Unknown operation.");
});

test("call diagnostics preserve the error and suggest an operation or its fields", () => {
  for (const name of ["navigate", "tab_navigate", "goto"])
    expect(run("call", name).error).toMatch(
      /Unknown operation.*action_run goto.*browzer operations/,
    );
  expect(JSON.parse(run("--json", "call", "tab_creat").error).hint).toContain("tab_create");
  const args = ["call", "tab_create", '{"sessionId":"s","url":"secret"}'];
  const message = 'params: unknown field "url"';
  const hint = "Run browzer help tab_create.";
  expect(run(...args)).toEqual({ code: 1, out: "", error: `browzer: ${message}\n${hint}` });
  expect(JSON.parse(run("--json", ...args).error)).toEqual({
    error: { code: "invalid_request", message },
    hint,
  });
  expect(run("call", "tab_create", "{").error).toContain(hint);
});

test("screenshot explains the file and rejects invalid arguments offline", () => {
  const usage = "screenshot <file.png> [<ref>]";
  expect(run("--help").out).toContain(` | ${usage} | `);
  const help = run("help", "screenshot").out;
  expect(help).toStartWith(`browzer --session SESSION [--tab TAB] ${usage}`);
  expect(help).toMatch(/entered values.*visual state.*snapshots omit.*replaces an existing file/i);
  expect(help).not.toContain("--since");
  expect(run("screenshot", "--help").out).toBe(help);
  const refused = { code: 1, out: "", error: `browzer: ${help}` };
  const shot = ["--session", "s", "screenshot"];
  for (const args of [[], ["out.png.jpg"], ["out.png", "r", "extra"], ["out.png", "--since", "x"]])
    expect(run(...shot, ...args)).toEqual(refused);
  expect(run("screenshot", "out.png")).toEqual(refused);
});

test("page help and argument errors work offline", () => {
  expect(run("--help").out).toMatch(
    /start --url.*click.*downloads.*export DOWNLOAD_ID.*task_complete.*wait.*--no-wait/s,
  );
  expect(run("--help").out).toContain(" | scroll [<ref>] <pixels> | ");
  expect(run("help", "click").out).toMatch(
    /click <ref> \[<x> <y>\].*canvas.*CSS pixels.*top-left/is,
  );
  for (const args of [
    ["1"],
    ["1", "2", "3"],
    ["-1", "3"],
    ["0", "-5"],
    ["-.5", "-2"],
    ["-Infinity", "5"],
    ["--", "-1", "2"],
    ["a", "3"],
    ["2", "Infinity"],
    ["", "2"],
  ])
    expect(run("--session", "s", "click", "r", ...args).error).toMatch(
      /^browzer: .*canvas.*pixels[^\n]*$/i,
    );
  const scroll = run("help", "scroll").out;
  expect(scroll).toMatch(/scroll \[<ref>\] <pixels>.*element.*negative.*up/is);
  for (const args of [[], ["many"], ["r", "1.5"], ["r", "1", "2"], [""], ["9007199254740992"]])
    expect(run("--session", "s", "scroll", ...args).error).toBe(`browzer: ${scroll}`);
  expect(run("--session", "s", "fill", "scroll", "-200").error).toBe(run("--help").out);
  expect(run("--session", "s", "scroll", "-200", "10").error).toBe(run("--help").out);
  expect(run("scroll", "30").error).toBe(`browzer: ${scroll}`);
  const wait = run("help", "wait").out;
  expect(wait).toMatch(/wait <ms>.*--text.*case-sensitive.*met: false/s);
  for (const args of [[], ["1.5"], [""], ["--text", ""], ["5", "--text", "Ready"], ["1", "2"]])
    expect(run("--session", "s", "wait", ...args).error).toBe(`browzer: ${wait}`);
  for (const kind of [
    "goto",
    "snapshot",
    "text",
    "wait",
    "click",
    "fill",
    "select",
    "submit",
    "scroll",
    "downloads",
    "export",
  ]) {
    const help = run("help", kind).out;
    expect(help).toContain(`[--tab TAB] ${kind}`);
    expect(run(kind, "--help").out).toBe(help);
    expect(help.includes("--since")).toBe(!["text", "wait", "downloads", "export"].includes(kind));
    expect(help.includes("page may still be updating")).toBe(["click", "submit"].includes(kind));
  }
  for (const args of [
    ["click", "r"],
    ["--session", "s", "text", "extra"],
    ["--session", "s", "select", "r"],
    ["--session", "s", "downloads", "extra"],
    ["--session", "s", "export"],
  ])
    expect(run(...args).error).toContain("browzer --session SESSION [--tab TAB]");
  for (const args of [
    ["--tab", "t", "sessions"],
    ["--url", "x", "sessions"],
    ["--since", "a", "--session", "s", "text"],
    ["--since", "a", "--session", "s", "downloads"],
    ["--since", "a", "--session", "s", "wait", "100"],
    ["--text", "Ready", "--session", "s", "snapshot"],
  ])
    expect(run(...args).error).toStartWith("browzer: browzer session start --url");
});

test("page commands remember only the current tab, preserve refs and never replay an action", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-"));
  const path = join(dir, "cli.sock");
  const id = crypto.randomUUID();
  const file = `${path}.${id}.resume`;
  const task = { id: "task", agent: { id: "a" }, state: "running" };
  const session = { id, mode: "private", engine: "headless", task, identityId: null };
  const ownership = {
    controller: task.agent as "human" | typeof task.agent,
    observers: [],
    generation: 2,
  };
  const tab = { id: "one", sessionId: id, ownership };
  const url = "https://example.com/";
  const element = { ref: "r", label: "Next", tag: "button", testId: null };
  const text = "button Next [ref=r]";
  const snapshot = { id: "view", url, title: "Form", text, elements: [element], truncated: false };
  const observed = { actionResult: null, observation: snapshot };
  const diagnostics = { console: [], errors: ["private"], network: [] };
  const results: Record<string, unknown> = {
    hello: { agentId: "a", connectionId: "c", resumeToken: "secret" },
    session_create: session,
    session_resume: session,
    session_close: null,
    tab_create: tab,
    tab_list: [tab, { ...tab, id: "two" }],
    action_run: observed,
    handoff_request: null,
    diagnostics,
  };
  const requests: { method: string; params: unknown }[] = [];
  let opened: string | null | undefined;
  let refusal = "";
  let message: string | undefined;
  let approvalId: string | undefined = "review";
  const server = createServer((socket) =>
    socket.on("data", (line) => {
      const { id, method, params } = JSON.parse(line.toString());
      requests.push({ method, params });
      if (method === "action_run" && opened !== undefined)
        results.tab_list = opened ? [tab, { ...tab, id: opened }] : null;
      const response =
        method === "action_run" && refusal
          ? { error: { data: { code: refusal, approvalId, message } } }
          : { result: results[method] };
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...response })}\n`);
      if (method === "action_run" && results.action_run === failedObservation)
        results.action_run = snapshot;
    }),
  );
  await new Promise<void>((resolve) => server.listen(path, resolve));
  const start = ["session", "start", "Register"];
  const use = (args: string[], code = 0) => invokeCli(path, ["--session", id, ...args], code);
  const current = () => readFileSync(file, "utf8");
  const failedObservation = {
    actionResult: null,
    observation: null,
    observationError: "cancelled",
  };
  try {
    await invokeCli(path, start);
    expect(current()).toBe("secret");
    expect(await use(["snapshot"], 1)).toMatch(/tab_not_found.*tab_create.*--tab/);
    await use(["call", "tab_create", JSON.stringify({ sessionId: id })]);
    expect(current()).toBe("secret\none");
    const full = { id, mode: "private", engine: "headless", taskId: "task", tabId: "one" };
    const open = [...start, "--url", url];
    expect(JSON.parse(await invokeCli(path, [...open, "--json"]))).toEqual({
      ...full,
      ...observed,
    });
    const target = { tabId: "one", generation: 2 };
    expect(requests.at(-1)?.params).toEqual({
      ...target,
      action: { kind: "goto", url },
      observe: "snapshot",
    });
    const compact = `${snapshot.text}\nid: view\nurl: ${url}\ntitle: Form\ntruncated: false\n`;
    expect(await invokeCli(path, open)).toBe(
      `${id} (private, headless)\ntaskId: task\ntabId: one\n${compact}`,
    );
    expect(await use(["click", "canvas", "0", "60.5"])).toBe(compact);
    expect(requests.findLast((r) => r.method === "action_run")?.params).toEqual({
      ...target,
      action: { kind: "click", ref: "canvas", offset: { x: 0, y: 60.5 } },
      observe: "snapshot",
    });
    const down = { ...target, action: { kind: "scroll", x: 0, y: 10000 }, observe: "snapshot" };
    expect(await use(["scroll", "10000"])).toBe(compact);
    expect(requests.at(-1)?.params).toEqual(down);
    const up = ["--tab", "two", "scroll", "r", "-200", "--since", "view", "--json"];
    expect(JSON.parse(await use(up))).toEqual(observed);
    expect(requests.at(-1)?.params).toEqual({
      ...down,
      tabId: "two",
      action: { kind: "scroll", ref: "r", x: 0, y: -200 },
      since: "view",
    });
    expect(current()).toBe("secret\ntwo");
    expect(await use(["fill", "r", "--", "-200"])).toBe(compact);
    expect(requests.at(-1)?.params).toMatchObject({ action: { kind: "fill", value: "-200" } });
    results.action_run = failedObservation;
    requests.length = 0;
    expect(await use(["--tab", "one", "scroll", "-50"])).toBe(compact);
    expect(requests.filter((r) => r.method === "action_run").map((r) => r.params)).toEqual([
      { ...down, action: { kind: "scroll", x: 0, y: -50 } },
      { ...target, action: { kind: "snapshot" } },
    ]);
    const image = {
      base64:
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    };
    const bytes = Buffer.from(image.base64, "base64");
    const png = join(dir, "field value.png");
    const shot = { ...target, action: { kind: "screenshot" } };
    const rawShot = ["call", "action_run", JSON.stringify(shot)];
    results.action_run = image;
    expect(await use([...rawShot, "--json"])).toBe(`${JSON.stringify(image)}\n`);
    const hint = `Screenshot (${bytes.length} bytes). Save with browzer --session ${id} screenshot FILE.png\n`;
    expect(await use(rawShot)).toBe(hint);
    expect(requests.at(-1)).toEqual({ method: "action_run", params: shot });
    const save = ["screenshot", relative(process.cwd(), png)];
    const saved = `${png} (${bytes.length} bytes)\n`;
    expect(await use(save)).toBe(saved);
    expect(requests.at(-1)).toEqual({ method: "action_run", params: shot });
    expect(readFileSync(png)).toEqual(bytes);
    await Bun.write(png, "old contents".repeat(20));
    expect(await use(["--tab", "two", ...save, "r"])).toBe(saved);
    expect(requests.at(-1)).toEqual({
      method: "action_run",
      params: { tabId: "two", generation: 2, action: { kind: "screenshot", ref: "r" } },
    });
    expect(readFileSync(png)).toEqual(bytes);
    expect(current()).toBe("secret\ntwo");
    const jsonFile = join(dir, "json.png");
    results.action_run = { actionResult: image, blockedOrigin: "https://example.com" };
    const warning = { exact: "blockedOrigin: https://example.com\n" };
    expect(await invokeCli(path, ["--session", id, ...save], 0, warning)).toBe(saved);
    expect(await invokeCli(path, ["--session", id, ...rawShot], 0, warning)).toBe(hint);
    expect(await use(["--tab", "one", "screenshot", jsonFile, "--json"])).toBe(
      `${JSON.stringify(results.action_run)}\n`,
    );
    expect(readFileSync(jsonFile)).toEqual(bytes);
    results.action_run = image;
    const missing = join(dir, "missing", "out.png");
    expect(await use(["screenshot", missing], 1)).toBe(
      `browzer: Could not write screenshot to ${missing}\n`,
    );
    for (const other of [null, "Next", { met: true }]) {
      results.action_run = other;
      expect(await use(save, 1)).toBe("browzer: No screenshot returned.\n");
    }
    for (const action of [
      { kind: "goto", url },
      { kind: "click", ref: "r" },
      { kind: "fill", ref: "r", value: "Ada L" },
      { kind: "select", ref: "r", value: "birds" },
      { kind: "submit", ref: "r" },
      { kind: "snapshot" },
      { kind: "text" },
    ]) {
      requests.length = 0;
      const read = action.kind === "text" || action.kind === "snapshot";
      results.action_run = action.kind === "text" ? "Next" : read ? snapshot : observed;
      expect(await use(Object.values(action))).toBe(action.kind === "text" ? "Next\n" : compact);
      if (action.kind === "click" || action.kind === "submit") {
        expect(requests.pop()).toEqual({ method: "tab_list", params: { sessionId: id } });
        expect(requests.pop()).toEqual({ method: "diagnostics", params: { tabId: "one" } });
      }
      expect(requests.map((r) => r.method).join(" ")).toBe(
        "hello tab_list session_resume action_run",
      );
      expect(requests[0]?.params).toMatchObject({ resumeToken: "secret" });
      expect(requests[1]?.params).toEqual({ sessionId: id });
      expect(requests.at(-1)?.params).toEqual({
        ...target,
        action,
        ...(!read && { observe: "snapshot" }),
      });
    }
    results.action_run = null;
    expect(await use(["wait", "250"])).toBe("OK\n");
    expect(requests.at(-1)?.params).toEqual({ ...target, action: { kind: "wait", ms: 250 } });
    results.action_run = { met: true };
    const phrase = "Survey received";
    expect(JSON.parse(await use(["wait", "--text", phrase, "--json"]))).toEqual({ met: true });
    expect(requests.at(-1)?.params).toEqual({ ...target, action: { kind: "wait", text: phrase } });
    requests.length = 0;
    for (const args of [["30001"], ["--text", "private".repeat(150)]])
      expect(await use(["wait", ...args], 1)).not.toContain("private");
    expect(requests.some((r) => r.method === "action_run")).toBeFalse();
    const select = { ...element, tag: "select", label: "Workshop" };
    for (const count of [12, 13]) {
      const names = Array.from({ length: count }, (_, i) =>
        i ? `Workshop ${i}` : "A".repeat(130),
      );
      const rows = names.map((name) => `  option ${name}`).join("\n");
      const text = ` combobox Workshop [ref=r]\n${rows}\n button Next`;
      const view = { ...snapshot, text, elements: [select] };
      results.action_run = { ...observed, observation: view };
      const shown = [`${"A".repeat(119)}…`, ...names.slice(1, 12)].join(" | ");
      expect(await use(["click", "r"])).toStartWith(
        ` combobox Workshop (${shown}${count === 13 ? " and 1 more" : ""}) [ref=r]\n button Next\n`,
      );
      expect(JSON.parse(await use(["click", "r", "--json"])).observation).toEqual(view);
      results.action_run = { ...view, elements: [element, { ...select, ref: "other" }] };
      expect(await use(["snapshot"])).toStartWith(text);
    }
    const referenced = "combobox Workshop [ref=r]\n option Birds [ref=o]";
    results.action_run = {
      ...snapshot,
      text: referenced,
      elements: [select, { ...element, ref: "o" }],
    };
    expect(await use(["snapshot"])).toStartWith(referenced);
    results.action_run = { ...snapshot, truncated: true };
    await invokeCli(path, ["--session", id, "snapshot"], 0, `--session ${id} text`);
    const blockedOrigin = "https://example.com";
    results.action_run = { actionResult: observed, blockedOrigin };
    expect(await use(["click", "r"])).toBe(`${compact}blockedOrigin: ${blockedOrigin}\n`);
    results.action_run = observed;
    expect(JSON.parse(await use(["--tab", "two", "click", "r", "--json"]))).toEqual(observed);
    expect(current()).toBe("secret\ntwo");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await use(["--tab", "missing", "text"], 1)).toBe("browzer: tab_not_found\n");
    await use(["fill", "r", "Ada", "--since", "view"]);
    expect(requests.at(-1)?.params).toMatchObject({ tabId: "two", since: "view" });
    await use(["call", "action_run", JSON.stringify({ ...target, action: { kind: "snapshot" } })]);
    expect(current()).toBe("secret\none");
    results.action_run = {
      ...snapshot,
      text: undefined,
      id: "new",
      lines: ["button Send"],
      prefix: 1,
      suffix: 2,
      refLines: [0, 1],
      elements: [element, { ...element, ref: "s", label: "Send" }],
    };
    expect(await use(["snapshot", "--since", "view"])).toMatch(
      /1 before and 2 after unchanged\):\nLine 1: button Next \[ref=r\]\nbutton Send \[ref=s\]\nid: new/,
    );
    expect(requests.at(-1)?.params).toMatchObject({ action: { kind: "snapshot", since: "view" } });
    tab.ownership.controller = "human";
    requests.length = 0;
    expect(await use(["submit", "r"], 1)).toBe("browzer: not_owner\n");
    expect(requests.map((r) => r.method)).toEqual(["hello", "tab_list"]);
    tab.ownership.controller = { id: "a" };
    refusal = "stale_snapshot";
    requests.length = 0;
    expect(await use(["submit", "r"], 1)).toBe("browzer: stale_snapshot\n");
    expect(requests.filter((r) => r.method === "action_run")).toHaveLength(1);
    refusal = "invalid_request";
    approvalId = undefined;
    const submitHint = "Use the ref of a field or submit button instead of the form itself.";
    expect(await use(["submit", "r"], 1)).toBe(`browzer: invalid_request\n${submitHint}\n`);
    expect(JSON.parse(await use(["submit", "r", "--json"], 1))).toEqual({
      error: { code: "invalid_request" },
      hint: submitHint,
    });
    const rawSubmit = JSON.stringify({ ...target, action: { kind: "submit", ref: "r" } });
    expect(JSON.parse(await use(["call", "action_run", rawSubmit, "--json"], 1)).hint).toBe(
      submitHint,
    );
    expect(await use(["click", "r"], 1)).toBe("browzer: invalid_request\n");
    const fillHint = `Only the owner can choose files. Run browzer --session ${id} call handoff_request '{"tabId":"one","reason":"Attach the file to <destination>","suggestedFile":"<filename>"}', wait for handback via control_status, then verify with a fresh snapshot without retrying the control.`;
    const fill = ["fill", "r", "note.txt"];
    expect(await use(fill, 1)).toBe(`browzer: invalid_request\n${fillHint}\n`);
    expect(JSON.parse(await use([...fill, "--json"], 1))).toEqual({
      error: { code: "invalid_request" },
      hint: fillHint,
    });
    message = "Invalid generation.";
    expect(await use(fill, 1)).toBe(`browzer: ${message}\n`);
    expect(await use(["submit", "r"], 1)).toBe(`browzer: ${message}\n`);
    message = undefined;
    refusal = "permission_denied";
    const local = "http://127.0.0.1:3000/form";
    const denied = "browzer: permission_denied. Do not retry.\n";
    const shared = "Do not retry. Shared site access must be granted for this session.";
    expect(await use(fill, 1)).toBe(denied);
    expect(await use(["goto", url], 1)).toBe(denied);
    const call = [
      "call",
      "action_run",
      JSON.stringify({ ...target, action: { kind: "goto", url } }),
    ];
    expect(await invokeCli(path, call, 1)).toBe(denied);
    for (const mode of ["private", "profile", "shared"]) {
      results.session_resume = {
        ...session,
        mode,
        engine: mode === "profile" ? "headless" : "hosted",
      };
      const message = mode === "shared" ? `browzer: permission_denied. ${shared}\n` : denied;
      expect(await use(["click", "r"], 1)).toBe(message);
      expect(await use(["submit", "r"], 1)).toBe(message);
      expect(await use(call, 1)).toBe(message);
    }
    results.session_resume = session;
    results.session_create = { ...session, mode: "shared", engine: "hosted" };
    expect(await invokeCli(path, [...start, "--shared", "--url", url], 1)).toContain(shared);
    results.session_create = session;
    expect(await invokeCli(path, open, 1)).toBe(denied);
    expect(await invokeCli(path, [...start, "--url", local], 1)).toContain(
      "private session with --local-origin http://127.0.0.1:3000.",
    );
    expect(existsSync(file)).toBeFalse();
    expect(requests.at(-1)?.method).toBe("session_close");
    expect(await invokeCli(path, [...start, "--url", "bad"], 1)).toContain("an HTTP or HTTPS URL");
    refusal = "approval_required";
    approvalId = "review";
    const prompt = await invokeCli(path, [...start, "--shared", "--url", url], 1);
    expect(prompt).toContain(`--session ${id} call approval_status`);
    expect(prompt).toContain(`--session ${id} goto`);
    expect(requests.at(-1)?.method).toBe("action_run");
    const review = await invokeCli(path, [...open, "--json"], 1);
    expect(JSON.parse(review).hint).toContain(`--session ${id} goto`);
    expect(current()).toBe("secret\none");
    const short = ["--session", id];
    const click = [...short, "click", "r"];
    approvalId = undefined;
    expect(await invokeCli(path, click, 1)).toBe("browzer: approval_required\n");
    approvalId = "review";
    const decision = { id: "review", expiresAt: Date.now() + 60000 };
    const waiting = "Waiting for the owner's review (up to 30 seconds)…";
    const status = { method: "approval_status", params: { approvalId: "review", waitMs: 30000 } };
    for (const [result, message] of [
      [{ status: "denied", reason: "rejected" }, "The owner refused. Do not retry."],
      [
        { status: "denied", reason: "expired" },
        "The owner did not answer in time. The action was not performed. Do not retry.",
      ],
      [{ status: "denied", reason: "cancelled" }, "The request was withdrawn."],
      [{ status: "consumed" }, "Already attempted. Verify the result. Do not retry."],
      [{ status: "approved", expiresAt: 1 }, "The owner did not answer in time."],
      [
        { status: "pending" },
        `--session ${id} call approval_status '{"approvalId":"review","waitMs":30000}'`,
      ],
    ] as const) {
      results.approval_status = { ...decision, ...result };
      requests.length = 0;
      const error = await invokeCli(path, click, 1, waiting);
      const code = result.status === "pending" ? "approval_required" : "permission_denied";
      expect(error).toStartWith(`${waiting}\nbrowzer: ${code}. `);
      expect(error).toContain(message);
      expect(requests.slice(3).map((r) => r.method)).toEqual(["action_run", "approval_status"]);
      expect(requests.at(-1)).toEqual(status);
    }
    results.approval_status = { ...decision, status: "denied", reason: "rejected" };
    expect(await use(["goto", local], 1)).toContain("The owner refused. Do not retry.");
    expect(await use(save, 1)).toContain("The owner refused. Do not retry.");
    results.approval_status = { ...decision, status: "approved" };
    requests.length = 0;
    expect(await invokeCli(path, click, 1, waiting)).toContain("approval_required");
    const attempt = {
      method: "action_run",
      params: { ...target, action: { kind: "click", ref: "r" }, observe: "snapshot" },
    };
    expect(requests.slice(3)).toEqual([attempt, status, attempt]);
    const raw = [
      "call",
      "action_run",
      JSON.stringify({ ...target, action: { kind: "click", ref: "r" } }),
    ];
    for (const args of [["--no-wait", "click", "r"], raw, ["snapshot"], ["text"]]) {
      requests.length = 0;
      const error = await use(args, 1);
      expect(error).toContain("repeat the reviewed action once unchanged");
      expect(error).not.toContain(waiting);
      expect(requests.at(-1)?.method).toBe("action_run");
      expect(requests.some((r) => r.method === "approval_status")).toBeFalse();
    }
    refusal = "";
    results.action_run = observed;
    expect(await use(["downloads"])).toBe("No downloads on this tab.\n");
    for (const value of [diagnostics, { ...diagnostics, downloads: [] }, null]) {
      results.diagnostics = value;
      expect(await invokeCli(path, click, 0, "")).toBe(compact);
    }
    results.diagnostics = diagnostics;
    const note =
      "Only the owner can choose files. Use handoff_request with the file and destination, wait for handback via control_status, then verify with a fresh snapshot without retrying the control.";
    const upload = { ...element, tag: "input", label: "One file" };
    results.action_run = {
      ...observed,
      observation: { ...snapshot, text: `button One file ${note} [ref=r]`, elements: [upload] },
    };
    expect(await use(["click", "r"])).toContain(`button One file ${fillHint} [ref=r]`);
    results.action_run = observed;
    const before = results.tab_list;
    for (const [kind, ...flags] of [["click"], ["submit", "--json"]] as const) {
      opened = crypto.randomUUID();
      const exact = `A new tab opened: ${opened}. Read it with browzer --session ${id} --tab ${opened} snapshot.\n`;
      const out = await invokeCli(path, [...short, kind, "r", ...flags], 0, { exact });
      if (flags.length) expect(JSON.parse(out)).toEqual(observed);
      else expect(out).toBe(compact);
      expect(current()).toBe("secret\none");
      results.tab_list = before;
      opened = undefined;
    }
    opened = null;
    expect(await invokeCli(path, click, 0, "")).toBe(compact);
    results.tab_list = before;
    opened = undefined;
    const partial = {
      name: "invoice.pdf",
      state: "in_progress",
      bytes: 4,
      downloadId: crypto.randomUUID(),
    };
    results.diagnostics = { ...diagnostics, downloads: [partial] };
    expect(await use(["downloads"])).toBe("invoice.pdf in_progress 4 bytes\n");
    const pointer = `This tab has downloads. Run browzer --session ${id} downloads.`;
    expect(await invokeCli(path, click, 0, pointer)).toBe(compact);
    const files = ["a.pdf", "b.csv"].map((name) => ({
      name,
      state: "completed",
      bytes: 8,
      downloadId: crypto.randomUUID(),
    }));
    results.diagnostics = { ...diagnostics, downloads: files };
    expect(
      JSON.parse(await invokeCli(path, [...short, "submit", "r", "--json"], 0, pointer)),
    ).toEqual(observed);
    expect(await use(["--tab", "two", "downloads"])).toBe(
      files.map((f) => `${f.name} completed 8 bytes ${f.downloadId}\n`).join(""),
    );
    expect(requests.at(-1)).toEqual({ method: "diagnostics", params: { tabId: "two" } });
    expect(JSON.parse(await use(["downloads", "--json"]))).toEqual(files);
    const ask = ["call", "handoff_request", '{"tabId":"two","reason":"Choose a file"}'];
    const control = (afterGeneration?: number) =>
      JSON.stringify({ tabId: "two", afterGeneration, waitMs: 30000 });
    const wait = (generation?: number) =>
      `browzer --session ${id} call control_status '${control(generation)}'`;
    requests.length = 0;
    expect(await use(ask)).toBe(`The owner has been asked to take over. Wait with ${wait()}\n`);
    expect(requests.map((r) => r.method)).toEqual(["hello", "session_resume", "handoff_request"]);
    expect(await use([...ask, "--json"])).toBe("null\n");
    results.control_status = ownership;
    const check = async (after: number | undefined, expected: string) => {
      const args = ["call", "control_status", control(after)];
      requests.length = 0;
      expect(await use(args)).toBe(`${expected}\n`);
      expect(requests.map((r) => r.method)).toEqual(["hello", "control_status"]);
      expect(await use([...args, "--json"])).toBe(`${JSON.stringify(ownership)}\n`);
    };
    const generation = (n: number) =>
      `generation ${n}, the number of times control has changed hands`;
    ownership.generation = 0;
    const unchanged = `You control the tab (${generation(0)}). The owner has not taken over yet. Wait again with ${wait(0)}`;
    await check(undefined, unchanged);
    await check(0, unchanged);
    ownership.controller = "human";
    ownership.generation = 1;
    await check(
      0,
      `The owner controls the tab (${generation(1)}). Wait for handback with ${wait(1)}`,
    );
    ownership.controller = task.agent;
    ownership.generation = 2;
    await check(
      1,
      `You control the tab again (${generation(2)}). After handback, short commands use this generation automatically. Take a fresh snapshot and verify the result with browzer --session ${id} snapshot`,
    );
    expect(await use(["call", "control_status", '{"tabId":"one","afterGeneration":1}'])).toContain(
      `browzer --session ${id} call action_run '{"tabId":"one","generation":2,"action":{"kind":"snapshot"}}'`,
    );
    results.action_run = snapshot;
    expect(await use(["snapshot"])).toBe(compact);
    expect(requests.at(-1)?.params).toEqual({
      tabId: "two",
      generation: 2,
      action: { kind: "snapshot" },
    });
    await check(
      undefined,
      `You control the tab (${generation(2)}). To wait for a change, run ${wait(2)}`,
    );
    await check(
      2,
      `You control the tab (${generation(2)}). The owner has not taken over yet. Wait again with ${wait(2)}`,
    );
    ownership.controller = { id: "c" };
    await check(1, `Another agent controls the tab (${generation(2)}). Wait with ${wait(2)}`);
    await invokeCli(path, ["session", "close", id]);
    expect(existsSync(file)).toBeFalse();
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

test("register on the local form in nine commands with one approved submit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-"));
  const socketPath = join(dir, "service.sock");
  const controlToken = crypto.randomUUID();
  const site = await startFixtureServer();
  const service = await startService({ socketPath, controlToken, downloads: dir });
  const owner = await connect({ name: "owner", socketPath, controlToken });
  try {
    let count = 0;
    async function command(args: string[], code = 0) {
      count++;
      return JSON.parse(await invokeCli(socketPath, ["--json", ...args], code));
    }
    const { url } = site;
    const start = ["session", "start", "--local-origin", url, "--url", `${url}/form`, "Register"];
    const { id, taskId, tabId, observation } = await command(start);
    const use = (args: string[], code = 0) => command(["--session", id, ...args], code);
    let view = observation;
    function ref(testId: string) {
      const el = view.elements.find((e: { testId: string }) => e.testId === testId);
      expect(el, view.text).toBeDefined();
      return el.ref;
    }
    for (const [kind, field, ...value] of [
      ["fill", "name", "Ada"],
      ["fill", "email", "ada@example.test"],
      ["click", "next"],
      ["select", "workshop", "birds"],
      ["click", "review"],
    ] as const)
      view = (await use([kind, ref(field), ...value])).observation;
    expect(view.text).toContain("Bird count");
    const submit = ["submit", ref("submit")];
    const pending = use(submit);
    await until(async () => (await owner.approvals_list()).length === 1);
    const [approval] = await owner.approvals_list();
    if (!approval) throw Error("Missing review");
    expect(approval.review.request).toEqual({
      tabId,
      generation: 0,
      action: { kind: "submit", ref: submit[1] },
    });
    await owner.approval_decide({ approvalId: approval.id, decision: "approve_once" });
    const done = await pending;
    expect(done.actionResult).toBeNull();
    const events = await owner.events_list({ taskId });
    expect(events.filter((e) => e.kind === "submit" && e.outcome === "completed")).toHaveLength(1);
    expect(await use(["text"])).toMatch(/Registration confirmed.*registration-1/s);
    await use(["call", "task_complete", JSON.stringify({ taskId, result: "Registered" })]);
    expect(count).toBe(9);
    expect(existsSync(`${socketPath}.${id}.resume`)).toBeFalse();
    const next = await command(start);
    const by = { sessionId: next.id };
    const list = () => command(["--session", next.id, "call", "tab_list", JSON.stringify(by)]);
    expect(await list()).toMatchObject([{ id: next.tabId, url: `${url}/form` }]);
    await owner.session_pause(by);
    expect((await list())[0]).not.toHaveProperty("url");
    await owner.session_resume(by);
    const stale = await command(["--session", next.id, "click", "unknown"], 1);
    expect(stale.error.code).toBe("stale_snapshot");
    const scroll = (args: string[]) => invokeCli(socketPath, ["--session", next.id, ...args]);
    await scroll(["goto", `${url}/scroll`]);
    await until(async () => (await scroll(["text"])).includes("Observation 25"));
    expect(await scroll(["scroll", "10000"])).toMatch(/Observation 25.*\nid: .*\nurl: .*\/scroll/s);
    await until(async () => (await scroll(["text"])).includes("Observation 50"));
    await scroll(["goto", `${url}/quiet`]);
    const wait = ["wait", "--text", "Station"];
    expect(await scroll(wait)).toBe("met: true\n");
    // The autofocus field now contains the same private value as the visible label.
    const { generation } = await owner.takeover({ tabId: next.tabId });
    const period = { tabId: next.tabId, generation };
    await owner.human_input({ ...period, input: { kind: "text", text: "Station" } });
    await owner.handback(period);
    expect(await scroll(["snapshot"])).not.toContain("Station");
    expect(await scroll(wait)).toBe("met: false\n");
    await command(["session", "close", next.id]);
  } finally {
    await owner.close();
    await service.close();
    await site.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
