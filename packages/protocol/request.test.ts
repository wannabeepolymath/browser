import { expect, test } from "bun:test";
import { actionRequest, inputMessage, operations } from ".";

test("input hints use only field names and rules, even if the validator includes private input", () => {
  const marker = "nothing-from-this-value";
  const secret = marker.repeat(6);
  for (const [schema, input] of [
    [operations.task_complete.input, { taskId: "t", result: secret }],
    [
      actionRequest,
      { tabId: "t", generation: 0, action: { kind: "fill", ref: "r", value: [secret] } },
    ],
    [actionRequest, { tabId: "t", generation: 0, action: { kind: secret } }],
  ] as const) {
    const result = schema.safeParse(input, { reportInput: true, error: () => marker });
    if (result.success) throw Error("Expected invalid parameters");
    expect(inputMessage(result.error.issues)).not.toContain(marker);
  }
  const keys = Object.fromEntries([1, 2, 3, 4].map((n) => [n + "x".repeat(80), secret]));
  const invalid = operations.tab_close.input.safeParse({ tabId: "t", ...keys });
  if (invalid.success) throw Error("Expected unknown fields");
  const hint = inputMessage(invalid.error.issues);
  expect(hint.match(/unknown field/g)).toHaveLength(3);
  expect(hint).toContain("x".repeat(39));
  expect(hint).not.toContain("x".repeat(40));
  expect(hint.length).toBeLessThanOrEqual(300);
});

test("clients can request bounded browser actions, only the host supplies authority", () => {
  const parse = (action: unknown) =>
    actionRequest.safeParse({ tabId: "tab", generation: 0, action }).success;
  for (const action of [
    { kind: "goto", url: "https://store.example/orders" },
    { kind: "click", ref: "r3" },
    { kind: "drag", from: "r2", to: "r3" },
    { kind: "screenshot", width: 640, height: 480 },
    { kind: "wait", ms: 200 },
  ])
    expect(parse(action)).toBe(true);
  for (const action of [
    { kind: "goto", url: "file:///etc/hosts" },
    { kind: "click", ref: "r3", approved: true },
    { kind: "drag", from: "r2", to: "r3", approved: true },
    { kind: "drag", from: "r2" },
    { kind: "fill", value: "missing target" },
    { kind: "wait", ms: -1 },
    { kind: "screenshot", width: 50000 },
    { kind: "evaluate" },
  ])
    expect(parse(action)).toBe(false);
});
