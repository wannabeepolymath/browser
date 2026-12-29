import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startService } from "../../apps/service";
import type { Action, Observation } from "../../packages/protocol";
import { type Client, connect } from "../../packages/sdk";
import { until } from "../client";

let dir: string, service: Awaited<ReturnType<typeof startService>>;
let human: Client, agent: Client, other: Client;
let site: ReturnType<typeof Bun.serve>;
let swap: ReturnType<typeof Promise.withResolvers<string>>;
const events: string[] = [];
const posts: string[] = [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "approval-tabs-"));
  const socketPath = join(dir, "service.sock");
  const controlToken = crypto.randomUUID();
  service = await startService({ socketPath, controlToken, downloads: dir });
  human = await connect({ socketPath, controlToken, name: "Owner" });
  agent = await connect({ socketPath, name: "Helper" });
  other = await connect({ socketPath, name: "Helper" });
});

beforeEach(() => {
  events.length = posts.length = 0;
  swap = Promise.withResolvers<string>();
  site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/swap") return new Response(await swap.promise);
      if (pathname === "/file")
        return new Response("sample", {
          headers: { "Content-Disposition": "attachment; filename=sample.txt" },
        });
      if (pathname.startsWith("/event/")) {
        events.push(pathname.slice(7));
        return new Response(null);
      }
      if (req.method === "POST") {
        posts.push(`${pathname} ${await req.text()}`);
        return new Response("Received");
      }
      return new Response(
        `<!doctype html><link rel="icon" href="data:,">
        <script>
          function record(name) {
            const xhr = new XMLHttpRequest();
            xhr.open("POST", "/event/" + name, false);
            xhr.send();
          }
        </script>
        <button data-testid="send" onclick="record('sent')">Send</button>
        <button data-testid="delete" onclick="record('deleted')">Delete</button>
        <a data-testid="download" href="/file" download>Download</a>
        <table><tr><th>Item</th></tr><tr><td>Book</td></tr></table>
        ${
          pathname === "/form"
            ? `<form action="/order" method="post">
          <input data-testid="field" name="qty" value="1">
          <button name="item" value="book">Buy now</button>
        </form><script>
          const original = document.querySelector("form button");
          document.addEventListener("submit", e => record(e.submitter === original ? "original" : "replacement"));
          fetch("/swap").then(r => r.text()).then(path => {
            const button = original.cloneNode(true);
            if (path) button.formAction = path;
            original.replaceWith(button);
            record("replaced");
          });
        </script>`
            : ""
        }`,
        { headers: { "Content-Type": "text/html" } },
      );
    },
  });
});

afterEach(async () => {
  swap.resolve("");
  await human.stop_all();
  await site.stop(true);
});
afterAll(async () => {
  await Promise.all([human.close(), agent.close(), other.close()]);
  await service.close();
  rmSync(dir, { recursive: true, force: true });
});

async function open(client: Client, task?: string, path = "/") {
  const { origin } = site.url;
  const sessionId = task ?? (await client.session_create({ localOrigins: [origin] })).id;
  const { id: tabId } = await client.tab_create({ sessionId });
  const period = { tabId, generation: 0 };
  const run = (action: Action) => client.action_run({ ...period, action });
  await run({ kind: "goto", url: origin + path });
  const view = (await run({ kind: "snapshot" })) as Observation;
  function action(id: string) {
    const ref = view.elements.find((e) => e.testId === id)?.ref;
    assert(ref, id);
    return { kind: id === "field" ? "submit" : "click", ref } as const;
  }
  async function pending(id: "send" | "delete" | "field" = "send") {
    await expect(run(action(id))).rejects.toMatchObject({ code: "approval_required" });
    const request = await client.approval_request({ sessionId });
    const review = (await human.approvals_list()).find((a) => a.id === request.approvalId)?.review;
    expect(review).toMatchObject({
      taskId: sessionId,
      agentId: client.agentId,
      request: { ...period, action: action(id) },
    });
    expect(review?.operation).toBe(id === "field" ? "purchase" : id);
    return request;
  }
  async function approve() {
    const request = await pending();
    await human.approval_decide({ ...request, decision: "approve_once" });
    return request;
  }
  return { sessionId, period, run, action, pending, approve };
}

test("same page and label in another task or agent cannot spend an approved Send", async () => {
  const a = await open(agent);
  const second = await open(agent);
  const foreign = await open(other);
  const x = await a.approve();
  await expect(other.approval_status(x)).rejects.toMatchObject({ code: "permission_denied" });
  await expect(other.action_run({ ...a.period, action: a.action("send") })).rejects.toMatchObject({
    code: "tab_not_found",
  });
  for (const tab of [second, foreign]) {
    expect(await tab.pending()).not.toEqual(x);
    expect((await agent.approval_status(x)).status).toBe("approved");
  }
  expect(events).toEqual([]);
  await a.run(a.action("send"));
  expect(events).toEqual(["sent"]);
  expect((await agent.approval_status(x)).status).toBe("consumed");
});

test("delete in the same tab needs its own review and supersedes approved Send", async () => {
  const a = await open(agent);
  const x = await a.approve();
  const y = await a.pending("delete");
  expect(y).not.toEqual(x);
  expect((await agent.approval_status(x)).status).toBe("denied");
  await human.approval_decide({ ...y, decision: "reject" });
  expect(await a.pending()).not.toEqual(x);
  expect(events).toEqual([]);
});

for (const id of ["send", "delete"] as const) {
  test(`sibling ${id} waits for approved Send before its own review`, async () => {
    const a = await open(agent);
    const b = await open(agent, a.sessionId);
    const x = await a.approve();
    const status = await agent.approval_status(x);
    expect(status.status).toBe("approved");
    await expect(b.run(b.action(id))).rejects.toMatchObject({ code: "approval_required", ...x });
    expect(await agent.approval_status(x)).toEqual(status);
    expect(await human.approvals_list()).toEqual([]);
    expect(events).toEqual([]);
    await a.run(a.action("send"));
    expect((await agent.approval_status(x)).status).toBe("consumed");
    const y = await b.pending(id);
    expect(y).not.toEqual(x);
    expect((await agent.approval_status(y)).status).toBe("pending");
    expect(events).toEqual(["sent"]);
  });
}

test("an expired approval releases the sibling without a retry", async () => {
  const a = await open(agent);
  const b = await open(agent, a.sessionId);
  const x = await a.approve();
  const { expiresAt } = await agent.approval_status(x);
  const clock = spyOn(Date, "now").mockReturnValue(expiresAt);
  try {
    expect((await agent.approval_status(x)).status).toBe("denied");
    expect(await b.pending()).not.toEqual(x);
    expect(events).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});

test("a granted sibling Delete waits for approved Send and a same-tab Delete supersedes it", async () => {
  const a = await open(agent);
  const b = await open(agent, a.sessionId);
  const grant = await human.grant_create({
    agentId: agent.agentId,
    operation: "delete",
    resources: [site.url.origin],
    expiresAt: Date.now() + 60000,
    reusable: true,
  });
  try {
    const x = await a.approve();
    await expect(b.run(b.action("delete"))).rejects.toMatchObject({
      code: "approval_required",
      ...x,
    });
    expect(events).toEqual([]);
    expect((await agent.approval_status(x)).status).toBe("approved");
    await a.run(a.action("send"));
    expect((await agent.approval_status(x)).status).toBe("consumed");
    await b.run(b.action("delete"));
    expect(events).toEqual(["sent", "deleted"]);
    const next = await a.approve();
    await a.run(a.action("delete"));
    expect((await agent.approval_status(next)).status).toBe("denied");
    expect(await a.pending()).not.toEqual(next);
    expect(events).toEqual(["sent", "deleted", "deleted"]);
  } finally {
    await human.grant_revoke({ grantId: grant.id });
  }
});

const reads: Action[] = [
  { kind: "snapshot" },
  { kind: "text" },
  { kind: "table" },
  { kind: "wait", text: "Book" },
];
for (const read of reads) {
  test(`pending review allows ${read.kind} only on another tab`, async () => {
    const a = await open(agent);
    const b = await open(agent, a.sessionId);
    const session = { sessionId: a.sessionId };
    const x = await a.pending();
    const card = await human.approvals_list();
    const status = await agent.approval_status(x);
    expect(status.status).toBe("pending");
    await expect(a.run(read)).rejects.toMatchObject({ code: "approval_required", ...x });
    const result = await b.run(read);
    if (read.kind === "snapshot")
      expect(result).toMatchObject({ text: expect.stringContaining("Book") });
    if (read.kind === "text") expect(result).toContain("Book");
    if (read.kind === "table") expect(result).toMatchObject({ tables: [expect.anything()] });
    if (read.kind === "wait") expect(result).toEqual({ met: true });
    expect(await agent.tab_list(session)).toHaveLength(2);
    expect((await agent.session_status(session)).task.state).toBe("waiting_approval");
    expect(await agent.approval_status(x)).toEqual(status);
    expect(await human.approvals_list()).toEqual(card);
    await human.session_pause(session);
    await expect(b.run(read)).rejects.toMatchObject({ code: "session_paused" });
  });
}

test("pending review blocks sibling actions, export and task changes", async () => {
  const a = await open(agent);
  const b = await open(agent, a.sessionId);
  const tab = { tabId: b.period.tabId };
  await b.run(b.action("download"));
  const download = async () => (await agent.diagnostics(tab)).downloads?.[0];
  await until(async () => (await download())?.state === "completed");
  const downloadId = (await download())?.downloadId;
  assert(downloadId);
  const request = await a.pending();
  const blocked = { code: "approval_required", ...request };
  const { ref } = b.action("send");
  const actions: Action[] = [
    b.action("send"),
    { kind: "fill", ref, value: "1" },
    { kind: "select", ref, value: "1" },
    { kind: "submit", ref },
    { kind: "drag", from: ref, to: b.action("delete").ref },
    { kind: "hover", ref },
    { kind: "scroll", x: 0, y: 20 },
    { kind: "paste", ref },
    { kind: "goto", url: site.url.origin },
    { kind: "back" },
    { kind: "forward" },
    { kind: "reload" },
    { kind: "wait", ms: 1 },
    { kind: "screenshot" },
  ];
  for (const action of actions) await expect(b.run(action)).rejects.toMatchObject(blocked);
  await expect(agent.tab_create({ sessionId: a.sessionId })).rejects.toMatchObject(blocked);
  await expect(agent.tab_close(tab)).rejects.toMatchObject(blocked);
  await expect(agent.task_complete({ taskId: a.sessionId })).rejects.toMatchObject(blocked);
  const file = { ...b.period, downloadId };
  await expect(agent.download_export(file)).rejects.toMatchObject(blocked);
  expect(await agent.approval_request({ sessionId: a.sessionId })).toEqual(request);
  expect(await b.run({ kind: "text" })).toContain("Book");
  expect(events).toEqual([]);
  await human.approval_decide({ ...request, decision: "approve_once" });
  await expect(agent.download_export(file)).rejects.toMatchObject(blocked);
  await a.run(a.action("send"));
  expect(events).toEqual(["sent"]);
  for (const action of reads) await b.run(action);
  await b.run({ kind: "wait", ms: 1 });
  await expect(agent.download_export(file)).rejects.toMatchObject({ code: "approval_required" });
  const exportReview = await agent.approval_request({ sessionId: a.sessionId });
  expect(exportReview).not.toEqual(request);
  await human.approval_decide({ ...exportReview, decision: "reject" });
  await agent.tab_close(tab);
  await agent.tab_create({ sessionId: a.sessionId });
  await agent.task_complete({ taskId: a.sessionId });
});

test("a sibling can read during purchase review, then act after one order POST", async () => {
  const a = await open(agent, undefined, "/form");
  const b = await open(agent, a.sessionId);
  const x = await a.pending("field");
  expect(await b.run({ kind: "text" })).toContain("Book");
  await human.approval_decide({ ...x, decision: "approve_once" });
  await expect(b.run(b.action("send"))).rejects.toMatchObject({ code: "approval_required", ...x });
  expect((await agent.approval_status(x)).status).toBe("approved");
  expect(posts).toEqual([]);
  await a.run(a.action("field"));
  await until(() => posts.length > 0);
  expect((await agent.approval_status(x)).status).toBe("consumed");
  const y = await b.approve();
  expect(y).not.toEqual(x);
  await b.run(b.action("send"));
  expect((await agent.approval_status(y)).status).toBe("consumed");
  expect(events).toEqual(["original", "sent"]);
  expect(posts).toEqual(["/order qty=1&item=book"]);
});

for (const path of ["", "/different"]) {
  test(`implicit submit after identical button replacement with ${path ? "changed" : "same"} destination`, async () => {
    const a = await open(agent, undefined, "/form");
    const x = await a.pending("field");
    expect((await human.approvals_list())[0]?.review).toMatchObject({
      actionLabel: "Buy now",
      destination: `${site.url.origin}/order`,
    });
    await human.approval_decide({ ...x, decision: "approve_once" });
    expect(events).toEqual([]);
    expect(posts).toEqual([]);
    swap.resolve(path);
    await until(() => events.includes("replaced"));
    if (path) {
      expect(await a.pending("field")).not.toEqual(x);
      expect((await human.approvals_list())[0]?.review.destination).toBe(site.url.origin + path);
      expect((await agent.approval_status(x)).status).toBe("denied");
      expect(events).toEqual(["replaced"]);
      expect(posts).toEqual([]);
    } else {
      // Today review binds the field and transaction facts. A later pass decides node identity.
      await a.run(a.action("field"));
      await until(() => posts.length > 0);
      expect(events).toEqual(["replaced", "replacement"]);
      expect(posts).toEqual(["/order qty=1&item=book"]);
      expect((await agent.approval_status(x)).status).toBe("consumed");
    }
  });
}
