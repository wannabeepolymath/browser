import { expect, test } from "bun:test";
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
  expect(usage).toMatch(
    /120 characters.*--local-origin.*30 seconds.*unauthorized.*browzer operations/s,
  );
  expect(usage).toContain(actionKinds.join(", "));
  expect(usage).toMatch(/task_complete.*verified.*session close/);
  expect(examples.pop()).toBe("browzer session close SESSION");
  examples.forEach(checkExample);
  for (const name of names) checkExample(operationHelp(name, false) ?? "");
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
