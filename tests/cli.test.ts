import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actionKinds, operationHelp } from "../apps/cli/help";
import { cli } from "../apps/cli/setup";
import { description, isOperation, type Operation, operations } from "../packages/protocol";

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
  expect(operationHelp("handoff_request", false)).toMatch(/reason: .*1–256 characters/);
  expect(operationHelp("action_run", false, "wait")).toMatch(/text: .*1–1024 characters/);
  expect(operationHelp("action_run", false, "fill")).toMatch(/ref: .*at least 1 character/);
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

test("CLI accepts older sessions, prints page lines and preserves JSON bytes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-"));
  const path = join(dir, "cli.sock");
  let result: unknown;
  const server = createServer((socket) =>
    socket.on("data", (line) => {
      const { id, method } = JSON.parse(line.toString());
      const hello = { agentId: "a", connectionId: "c", resumeToken: "r" };
      socket.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, result: method === "hello" ? hello : result })}\n`,
      );
    }),
  );
  await new Promise<void>((resolve) => server.listen(path, resolve));
  const invoke = async (commands: string[], json = false) => {
    const args = [process.execPath, cli, ...commands];
    if (json) args.push("--json");
    const child = Bun.spawn(args, {
      env: { BROWZER_SOCKET: path, BROWZER_TEST_SERVICE: "1" },
      stdout: "pipe",
    });
    const out = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    return out;
  };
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
          /dismiss.*prompt\(\).*popup tab per click.*download export.*private.*shared.*iframe.*viewport/i,
        );
        expect(plain.split(output.limits.join("\n"))).toHaveLength(2);
      } else {
        expect(output).not.toHaveProperty("limits");
        expect(plain).not.toMatch(/popup tab|download export|prompt\(\)/);
      }
    }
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
