import { expect, test } from "bun:test";
import { actionRequest, inputMessage, observation, operations } from ".";

test("owner summary fields allow web origins and basenames only", () => {
  const state = { type: "state", taskId: "t", at: 1, state: "running" };
  const valid = (fields: object) =>
    operations.events_list.output.safeParse([{ ...state, ...fields }]).success;
  expect(
    valid({ actionOrigin: "https://shop.example:8443", savedName: "bill (2).pdf" }),
  ).toBeTrue();
  for (const actionOrigin of ["ftp://shop.example", "https://shop.example/pay?q=secret"])
    expect(valid({ actionOrigin })).toBeFalse();
  for (const savedName of ["/tmp/bill.pdf", "dir\\bill.pdf"])
    expect(valid({ savedName })).toBeFalse();
});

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
    { kind: "click", ref: "canvas", offset: { x: 0, y: 60.5 } },
    { kind: "drag", from: "r2", to: "r3" },
    { kind: "screenshot", width: 640, height: 480 },
    { kind: "wait", ms: 200 },
  ])
    expect(parse(action)).toBe(true);
  for (const action of [
    { kind: "goto", url: "file:///etc/hosts" },
    ...[-1, Number.NaN, Infinity].flatMap((n) => [
      { kind: "click", ref: "canvas", offset: { x: n, y: 1 } },
      { kind: "click", ref: "canvas", offset: { x: 1, y: n } },
    ]),
    { kind: "click", ref: "canvas", offset: { x: 80 } },
    { kind: "click", ref: "canvas", offset: { x: 80, y: 60, z: 1 } },
    { kind: "hover", ref: "canvas", offset: { x: 80, y: 60 } },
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

test("only committing or moving actions can request an immediate outer snapshot", () => {
  const { input } = operations.action_run;
  const tab = { tabId: "cart", generation: 2 };
  for (const action of [
    { kind: "goto", url: "https://store.example/orders" },
    ...["back", "forward", "reload"].map((kind) => ({ kind })),
    ...["click", "submit", "hover"].map((kind) => ({ kind, ref: "r3" })),
    ...["fill", "select"].map((kind) => ({ kind, ref: "r3", value: "ten" })),
    { kind: "drag", from: "r2", to: "r3" },
    { kind: "scroll", x: 0, y: 100 },
  ]) {
    const legacy = { ...tab, action };
    expect<unknown>(input.parse(legacy)).toStrictEqual(legacy);
    const combined = { ...legacy, observe: "snapshot" };
    expect<unknown>(input.parse(combined)).toEqual(combined);
    expect(input.safeParse({ ...legacy, observe: "text" }).success).toBeFalse();
    expect(
      input.safeParse({ ...tab, action: { ...action, observe: "snapshot" } }).success,
    ).toBeFalse();
  }
  for (const action of [
    ...["snapshot", "text", "table", "screenshot"].map((kind) => ({ kind })),
    { kind: "wait", ms: 5 },
    { kind: "wait", text: "Thanks" },
    { kind: "paste", ref: "r3" },
  ]) {
    const legacy = { ...tab, action };
    expect<unknown>(input.parse(legacy)).toStrictEqual(legacy);
    const result = input.safeParse({ ...legacy, observe: "snapshot" });
    if (result.success) throw Error("Unexpected observation");
    expect(inputMessage(result.error.issues)).toContain("not reads or waits");
  }
});

test("observed actions carry a snapshot or an error code, never both", () => {
  const { output } = operations.action_run;
  const observation = {
    id: "sample",
    url: "https://store.example/orders",
    title: "Orders",
    text: "Review",
    truncated: false,
    elements: [{ ref: "r3", tag: "button", label: "Review", testId: null }],
  };
  const success = { actionResult: null, observation };
  const failed = { actionResult: null, observation: null, observationError: "timeout" };
  for (const value of [null, "Orders", observation, success, failed])
    expect<unknown>(output.parse(value)).toStrictEqual(value);
  for (const value of [
    { actionResult: null, observation: null },
    { ...success, observationError: "timeout" },
    { ...success, observation: { elements: [] } },
    { ...failed, observationError: "sensitive" },
    { ...success, actionResult: "ok" },
    { observation },
  ])
    expect(output.safeParse(value).success).toBeFalse();
});

test("since applies only to a snapshot or to a requested observation", () => {
  const tab = { tabId: "tab", generation: 2 };
  const snapshot = { kind: "snapshot", since: "previous" };
  const click = { kind: "click", ref: "next" };
  for (const request of [
    { action: snapshot },
    { action: click, observe: "snapshot", since: "previous" },
  ])
    expect<unknown>(actionRequest.parse({ ...tab, ...request })).toEqual({ ...tab, ...request });
  for (const request of [
    { action: click, since: "previous" },
    { action: { ...snapshot, since: "" } },
    { action: snapshot, since: "duplicate" },
    { action: { ...click, since: "previous" } },
  ])
    expect(actionRequest.safeParse({ ...tab, ...request }).success).toBeFalse();
});

test("full and delta snapshots are strict, legacy readers can ignore the id", () => {
  const { output } = operations.action_run;
  const shared = { id: "next", url: "about:blank", title: "Trip", truncated: false, elements: [] };
  const full = { ...shared, text: "Trip\n" };
  const delta = { ...shared, prefix: 2, suffix: 0, lines: ["Done"], refLines: [] };
  for (const view of [full, delta]) {
    expect<unknown>(output.parse(view)).toStrictEqual(view);
    const observed = { actionResult: null, observation: view };
    expect<unknown>(output.parse(observed)).toStrictEqual(observed);
  }
  const { id: _, ...legacy } = full;
  expect(observation.omit({ id: true }).strip().parse(full)).toEqual(legacy);
  for (const view of [
    legacy,
    { ...full, other: true },
    { ...delta, text: "" },
    { ...delta, prefix: -1 },
    { ...delta, suffix: 1.5 },
    { ...delta, lines: [0] },
    { ...delta, truncated: true },
    { ...delta, refLines: [2] },
    { ...delta, met: true },
  ]) {
    expect(output.safeParse(view).success).toBeFalse();
    expect(output.safeParse({ actionResult: null, observation: view }).success).toBeFalse();
  }
});
