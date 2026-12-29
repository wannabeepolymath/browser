import { expect, test } from "bun:test";
import type { ActionRequest, Observation, Output } from "@browzer/protocol";
import { BrowzerError, type Client, openSession } from ".";

const url = "http://127.0.0.1:8080";
const options = { objective: "Register", localOrigins: [url] };
const snapshot: Observation = {
  id: "sample",
  url,
  title: "Registration",
  text: "  textbox Full name [ref=a]\n  button Save [ref=b]\n  button Save draft [ref=c]",
  truncated: false,
  elements: [
    { tag: "input", label: "Full name", ref: "a", testId: null },
    { tag: "button", label: "Save", ref: "b", testId: null },
    { tag: "button", label: "Save draft", ref: "c", testId: null },
  ],
};

function fake(overrides: Partial<Client> = {}) {
  const calls: unknown[] = [];
  const client = {
    session_create: async (args: { mode?: string }) => {
      calls.push(args);
      return { id: "session", task: { id: "task" }, mode: args.mode ?? "private" };
    },
    tab_create: async (args: unknown) => {
      calls.push(args);
      return { id: "tab", ownership: { generation: 7 } };
    },
    action_run: async (request: ActionRequest) => {
      calls.push(request);
      return request.action.kind === "snapshot" ? snapshot : null;
    },
    tab_close: async (args: unknown) => calls.push(["close", args]),
    task_progress: async (args: unknown) => calls.push(["progress", args]),
    task_complete: async (args: unknown) => calls.push(["complete", args]),
    ...overrides,
  } as unknown as Client;
  return { client, calls };
}

test("invalid offsets reach the service instead of becoming centre clicks", async () => {
  const { client, calls } = fake();
  const page = await (await openSession(client, options)).newPage();
  for (const offset of [null, false, 0, ""]) {
    await page.click("canvas", { offset: offset as never });
    expect(calls.at(-1)).toMatchObject({ action: { kind: "click", ref: "canvas", offset } });
  }
  await page.click("canvas", { offset: undefined });
  expect(calls.at(-1)).toMatchObject({ action: { kind: "click", ref: "canvas" } });
  expect(calls.at(-1)).not.toHaveProperty("action.offset");
});

test("page and session forward protocol fields and keep the tab generation", async () => {
  const { client, calls } = fake();
  const session = await openSession(client, { ...options, waitForApproval: true });
  const page = await session.newPage();
  await page.goto(url);
  expect(await page.snapshot()).toEqual(snapshot);
  await page.snapshot({ ref: "a" });
  await page.text();
  await page.text({ ref: "a", offset: 2 });
  await page.click("b");
  await page.drag("b", "c");
  await page.fill("a", "Ada");
  await page.click("canvas", { offset: { x: 80, y: 60 } });
  await page.select("d", "birds");
  await page.submit("b");
  await page.hover("c");
  await page.scroll({ ref: "a", x: 1, y: -50 });
  await page.back();
  await page.forward();
  await page.reload();
  await page.wait({ ms: 10 });
  await page.wait({ text: "Saving", absent: true, timeoutMs: 500 });
  await page.screenshot();
  await page.screenshot({ ref: "a", width: 80, height: 60, fullPage: false });
  await page.close();
  await session.progress("Saved");
  await session.complete("Registered");
  const actions = [
    { kind: "goto", url },
    { kind: "snapshot" },
    { kind: "snapshot", ref: "a" },
    { kind: "text" },
    { kind: "text", ref: "a", offset: 2 },
    { kind: "click", ref: "b" },
    { kind: "drag", from: "b", to: "c" },
    { kind: "fill", ref: "a", value: "Ada" },
    { kind: "click", ref: "canvas", offset: { x: 80, y: 60 } },
    { kind: "select", ref: "d", value: "birds" },
    { kind: "submit", ref: "b" },
    { kind: "hover", ref: "c" },
    { kind: "scroll", ref: "a", x: 1, y: -50 },
    { kind: "back" },
    { kind: "forward" },
    { kind: "reload" },
    { kind: "wait", ms: 10 },
    { kind: "wait", text: "Saving", absent: true, timeoutMs: 500 },
    { kind: "screenshot" },
    { kind: "screenshot", ref: "a", width: 80, height: 60, fullPage: false },
  ];
  expect(calls).toStrictEqual([
    options,
    { sessionId: "session" },
    ...actions.map((action) => ({ tabId: "tab", generation: 7, action })),
    ["close", { tabId: "tab" }],
    ["progress", { taskId: "task", message: "Saved" }],
    ["complete", { taskId: "task", result: "Registered" }],
  ]);
  expect(JSON.stringify(calls.slice(7, 10))).toBe(
    '[{"tabId":"tab","generation":7,"action":{"kind":"click","ref":"b"}},' +
      '{"tabId":"tab","generation":7,"action":{"kind":"drag","from":"b","to":"c"}},' +
      '{"tabId":"tab","generation":7,"action":{"kind":"fill","ref":"a","value":"Ada"}}]',
  );
});

test("table lists refs and returns one page with masked cells and its cursor intact", async () => {
  const list = { tables: [{ ref: "xt1", caption: "Orders", total: 5 }] };
  const data = { columns: ["Name"], rows: [["…"]], total: 5 };
  const first = { ...data, offset: 0, truncated: true, nextOffset: 1 };
  const requests: ActionRequest[] = [];
  const { client } = fake({
    async action_run(request) {
      requests.push(request);
      return requests.length === 1 ? list : first;
    },
  });
  const page = await (await openSession(client, options)).newPage();
  const { tables } = await page.table();
  expect(tables).toEqual(list.tables);
  expect(await page.table("xt1")).toStrictEqual(first);
  expect(await page.table("xt1", { offset: 0 })).toStrictEqual(first);
  expect(requests.map((r) => r.action)).toStrictEqual([
    { kind: "table" },
    { kind: "table", ref: "xt1" },
    { kind: "table", ref: "xt1", offset: 0 },
  ]);
});

test.each([true, false])(
  "table stops without nextOffset even with truncated=%s",
  async (truncated) => {
    const requests: ActionRequest[] = [];
    const base = { columns: ["Name"], total: 7, truncated: true };
    const { client } = fake({
      async action_run(request) {
        requests.push(request);
        if (requests.length === 1)
          return { ...base, offset: 2, rows: [["Ada"], ["…"]], nextOffset: 4 };
        if (requests.length === 2) return { ...base, offset: 4, rows: [["  B "]], nextOffset: 6 };
        return { ...base, offset: 6, rows: [["Z"]], truncated };
      },
    });
    const page = await (await openSession(client, options)).newPage();
    expect(await page.table("xt1", { offset: 2, all: true })).toStrictEqual({
      ...base,
      offset: 2,
      rows: [["Ada"], ["…"], ["  B "], ["Z"]],
      truncated,
    });
    expect(requests.map((r) => r.action)).toStrictEqual(
      [2, 4, 6].map((offset) => ({ kind: "table", ref: "xt1", offset })),
    );
  },
);

test("table stops after 100 pages and leaves a cursor to resume", async () => {
  let calls = 0;
  const base = { columns: ["ID"], total: 101, truncated: true };
  const { client } = fake({
    async action_run() {
      const offset = calls++;
      if (calls > 100) throw Error("Extra page");
      return { ...base, rows: [[String(offset)]], offset, nextOffset: calls };
    },
  });
  const page = await (await openSession(client, options)).newPage();
  const result = await page.table("xt1", { all: true });
  expect(result).toMatchObject({ offset: 0, nextOffset: 100, truncated: true });
  expect(result.rows).toHaveLength(100);
});

test("paste sends one ref, preserves origins and surfaces blocked sites and approvals", async () => {
  const error = new BrowzerError("approval_required", "review");
  const origins = { sourceOrigin: "https://source.test", targetOrigin: "https://target.test" };
  const blockedOrigin = "https://other.test";
  const requests: ActionRequest[] = [];
  const { client } = fake({
    async action_run(request) {
      if (request.action.kind === "snapshot") return snapshot;
      requests.push(request);
      if (requests.length === 3) throw error;
      return requests.length === 1 ? origins : { actionResult: origins, blockedOrigin };
    },
  });
  const page = await (await openSession(client, { mode: "shared" })).newPage();
  await page.snapshot();
  expect(await page.paste("a")).toStrictEqual(origins);
  expect(page.find({ name: "Full name" })).toBe("a");
  expect(requests).toStrictEqual([
    { tabId: "tab", generation: 7, action: { kind: "paste", ref: "a" } },
  ]);
  expect(await page.paste("a")).toStrictEqual({ ...origins, blockedOrigin });
  expect(page.blockedOrigin).toBe(blockedOrigin);
  await expect(page.paste("a")).rejects.toBe(error);
  expect(requests).toHaveLength(3);
});

test("a name shared by a label and its control finds the control", async () => {
  const label = { tag: "label", label: "Full name", ref: "l", testId: null };
  const elements = [label, ...snapshot.elements];
  const { client } = fake({ action_run: async () => ({ ...snapshot, elements }) });
  const page = await (await openSession(client, options)).newPage();
  await page.snapshot();
  expect(page.find({ name: "Full name" })).toBe("a");
  expect(page.find({ role: "label", name: "Full name" })).toBe("l");
  elements.push({ ...label, ref: "m" });
  expect(page.find({ name: "Full name" })).toBe("a");
  elements.push({ tag: "input", label: "Full name", ref: "n", testId: null });
  expect(() => page.find({ name: "Full name" })).toThrow(/Ambiguous.*\[l\].*\[a\]/);
  elements.splice(0, elements.length, label);
  expect(page.find({ name: "Full name" })).toBe("l");
});

test("find uses only the latest labels and explains misses and ambiguity", async () => {
  let ref = "a";
  const { client } = fake({
    action_run: async () => ({
      ...snapshot,
      text: snapshot.text.replace("[ref=a]", `[ref=${ref}]`),
      elements: snapshot.elements.map((e) => (e.ref === "a" ? { ...e, ref } : e)),
    }),
  });
  const page = await (await openSession(client, options)).newPage();
  expect(() => page.find({})).toThrow("snapshot");
  await page.snapshot();
  expect(page.find({ role: "textbox", text: "name" })).toBe("a");
  expect(page.find({ name: "Save" })).toBe("b");
  expect(() => page.find({ role: "button", name: "Send" })).toThrow(/No match.*Save/);
  expect(() => page.find({ text: "Save" })).toThrow(/Ambiguous.*\[b\].*\[c\]/);
  ref = "fresh";
  await page.snapshot();
  expect(page.find({ role: "textbox", name: "Full name" })).toBe("fresh");
  expect(page.find({ role: "input" })).toBe("fresh");
});

for (const code of [
  "approval_required",
  "stale_snapshot",
  "element_not_found",
  "not_owner",
] as const) {
  test(`propagates ${code} without taking another action`, async () => {
    const error = new BrowzerError(code, "decision");
    let attempts = 0;
    const { client } = fake({
      action_run: async () => {
        attempts++;
        throw error;
      },
    });
    const session = await openSession(
      client,
      code === "approval_required" ? options : { waitForApproval: true },
    );
    await expect((await session.newPage()).click("a")).rejects.toBe(error);
    expect(attempts).toBe(1);
  });
}

for (const decision of ["approved", "denied", "consumed", "expired", "changed"] as const) {
  test.each(["submit", "goto", "private"])(`%s approval: ${decision}`, async (kind) => {
    const requests: ActionRequest[] = [];
    let polls = 0;
    const { client } = fake({
      async action_run(request) {
        requests.push(request);
        if (requests.length === 1 || decision === "changed")
          throw new BrowzerError("approval_required", requests.length === 1 ? "review" : "new");
        return null;
      },
      async approval_status(args): Promise<Output<"approval_status">> {
        expect(args).toEqual({ approvalId: "review", waitMs: 30000 });
        if (++polls > 2) throw Error("Extra poll");
        return {
          id: "review",
          expiresAt: decision === "expired" && polls === 2 ? 0 : Date.now() + 60000,
          status:
            polls === 1 || decision === "expired"
              ? "pending"
              : decision === "changed"
                ? "approved"
                : decision,
        };
      },
    });
    const site = kind !== "submit";
    const mode = kind === "private" ? "private" : "shared";
    const target = "https://example.com:8443/private?query";
    const session = await openSession(client, { mode, waitForApproval: true });
    const page = await session.newPage();
    const result = site ? page.goto(target) : page.submit("b");
    if (decision === "approved") expect(await result).toBeNull();
    else if (decision === "changed")
      await expect(result).rejects.toMatchObject({ approvalId: "new" });
    else
      await expect(result).rejects.toMatchObject({
        code: "permission_denied",
        message:
          kind === "goto"
            ? "Access to https://example.com:8443 was not granted for this session. Do not retry."
            : "permission_denied",
      });
    expect(polls).toBe(2);
    const request: ActionRequest = {
      tabId: "tab",
      generation: 7,
      action: site ? { kind: "goto", url: target } : { kind: "submit", ref: "b" },
    };
    expect(requests).toEqual(
      decision === "approved" || decision === "changed" ? [request, request] : [request],
    );
  });
}

test("observed page actions replace find refs, including an exact approved retry", async () => {
  const requests: ActionRequest[] = [];
  const observe = { observe: "snapshot" } as const;
  const { client } = fake({
    async action_run(request) {
      requests.push(request);
      if (requests.length === 3) throw new BrowzerError("approval_required", "review");
      if (requests.length === 5)
        return { actionResult: null, observation: null, observationError: "timeout" };
      return {
        actionResult: null,
        observation: {
          ...snapshot,
          elements: snapshot.elements.map((e) => ({ ...e, ref: e.ref + requests.length })),
        },
      };
    },
    async approval_status() {
      return { id: "review", status: "approved", expiresAt: Date.now() + 60000 };
    },
  });
  const page = await (await openSession(client, { waitForApproval: true })).newPage();
  await page.goto(url, observe);
  await page.fill(page.find({ name: "Full name" }), "Ada", observe);
  const result = await page.submit(page.find({ name: "Save" }), observe);
  expect(result?.observation?.elements[0]?.ref).toBe("a4");
  expect(await page.click(page.find({ name: "Save draft" }), observe)).toEqual({
    actionResult: null,
    observation: null,
    observationError: "timeout",
  });
  expect(() => page.find({ name: "Save draft" })).toThrow("snapshot");
  expect(requests.map((r) => r.action)).toEqual([
    { kind: "goto", url },
    { kind: "fill", ref: "a1", value: "Ada" },
    { kind: "submit", ref: "b2" },
    { kind: "submit", ref: "b2" },
    { kind: "click", ref: "c4" },
  ]);
  expect(requests[2]).toEqual(requests[3]);
  for (const request of requests)
    expect(request).toMatchObject({ tabId: "tab", generation: 7, ...observe });
});

test("observation stays outside movement actions", async () => {
  const { client, calls } = fake();
  const page = await (await openSession(client, options)).newPage();
  const o = { observe: "snapshot" } as const;
  await page.click("canvas", { ...o, offset: { x: 80, y: 60 } });
  await page.drag("a", "b", o);
  await page.hover("b", o);
  await page.select("a", "one", o);
  await page.scroll({ x: 0, y: 30 }, o);
  await page.back(o);
  await page.forward(o);
  await page.reload(o);
  expect(calls.slice(2)).toStrictEqual(
    [
      { kind: "click", ref: "canvas", offset: { x: 80, y: 60 } },
      { kind: "drag", from: "a", to: "b" },
      { kind: "hover", ref: "b" },
      { kind: "select", ref: "a", value: "one" },
      { kind: "scroll", x: 0, y: 30 },
      { kind: "back" },
      { kind: "forward" },
      { kind: "reload" },
    ].map((action) => ({ tabId: "tab", generation: 7, action, ...o })),
  );
});

test("opt-in deltas restore markers, preserve page literals and chain through observe", async () => {
  const requests: ActionRequest[] = [];
  const sample = (id: string) => ({
    ...snapshot,
    id,
    text: `text [ref=page]\ntextbox Name [ref=${id}]\ntext Waiting\n`,
    elements: [{ tag: "input", label: "Name", ref: id, testId: null }],
  });
  const { client } = fake({
    async action_run(request) {
      requests.push(request);
      const id = String(requests.length);
      if (id === "1" || id === "4") return sample(id);
      const { text: _, ...metadata } = sample(id);
      const change = {
        ...metadata,
        truncated: false as const,
        prefix: 2,
        suffix: 0,
        lines: [`text Result ${id}`],
        refLines: [1],
      };
      return request.observe ? { actionResult: null, observation: change } : change;
    },
  });
  const page = await (await openSession(client, {})).newPage();
  await page.snapshot({ delta: true });
  expect(await page.snapshot({ delta: true })).toEqual({
    ...sample("2"),
    text: sample("2").text.replace("Waiting", "Result 2"),
  });
  const result = await page.fill(page.find({ role: "textbox" }), "Ada", {
    observe: "snapshot",
    delta: true,
  });
  expect(result?.observation?.text).toBe(sample("3").text.replace("Waiting", "Result 3"));
  expect(page.find({ role: "textbox" })).toBe("3");
  await page.snapshot();
  expect(requests.map(({ tabId: _, generation: __, ...input }) => input)).toEqual([
    { action: { kind: "snapshot" } },
    { action: { kind: "snapshot", since: "1" } },
    { action: { kind: "fill", ref: "2", value: "Ada" }, observe: "snapshot", since: "2" },
    { action: { kind: "snapshot" } },
  ]);
});

test("a delta cannot silently replace an absent baseline", async () => {
  const { client } = fake({
    async action_run() {
      return {
        id: "unexpected",
        url,
        title: "Example",
        truncated: false,
        elements: [],
        prefix: 0,
        suffix: 0,
        lines: [],
        refLines: [],
      };
    },
  });
  const page = await (await openSession(client, {})).newPage();
  await expect(page.snapshot({ delta: true })).rejects.toMatchObject({ code: "invalid_request" });
});

test("blocked sites preserve observed results and text", async () => {
  const blockedOrigin = "https://example.com";
  const observed = { actionResult: null, observation: snapshot };
  const { client } = fake({
    async action_run({ action, observe }) {
      const actionResult = action.kind === "text" ? "hello" : observe ? observed : null;
      return { actionResult, blockedOrigin };
    },
  });
  const page = await (await openSession(client, { mode: "shared" })).newPage();
  expect(await page.goto(url)).toMatchObject({ blockedOrigin });
  expect(await page.goto(url, { observe: "snapshot" })).toEqual({ ...observed, blockedOrigin });
  expect(await page.text()).toBe("hello");
  expect(page.blockedOrigin).toBe(blockedOrigin);
});
