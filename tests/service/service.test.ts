import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { startService } from "../../apps/service";
import { Runtime } from "../../packages/browser-runtime";
import { unseal } from "../../packages/browser-runtime/identity-crypt";
import {
  type Action,
  type ErrorCode,
  maxRequestBytes,
  type Observation,
  type PreviewFrame,
} from "../../packages/protocol";
import { type Client, connect } from "../../packages/sdk";
import { openStore } from "../../packages/storage";
import { until } from "../client";
import { startFixtureServer } from "../fixtures/server";

async function saveIdentity(c: Client, identityId: string, origin: string) {
  const { session } = await c.identity_open({ identityId, localOrigins: [origin], url: origin });
  await c.identity_save({ sessionId: session.id });
  await c.session_close({ sessionId: session.id });
}

describe("service", () => {
  let dir: string;
  let socketPath: string;
  const controlToken = crypto.randomUUID();
  const options = { name: "same" };
  const clients: Client[] = [];
  let service: Awaited<ReturnType<typeof startService>>;
  let site: Awaited<ReturnType<typeof startFixtureServer>>;
  let human: Client;
  const identityKey = Buffer.alloc(32, 17);
  async function agent(extra: Partial<Parameters<typeof connect>[0]> = {}) {
    const client = await connect({ ...options, socketPath, ...extra });
    clients.push(client);
    return client;
  }
  async function refused(p: Promise<unknown>, code: ErrorCode) {
    expect(
      await p.then(
        () => null,
        (error) => error,
      ),
    ).toMatchObject({ code });
  }
  async function page(client: Client, path = "/form", origin = site.url, localOrigins = [origin]) {
    const session = await client.session_create({
      localOrigins,
      viewport: { width: 800, height: 600 },
    });
    const sessionId = session.id;
    const { id: tabId } = await client.tab_create({ sessionId });
    const run = (action: Action, generation = 0, signal?: AbortSignal) =>
      client.action_run({ tabId, generation, action }, signal);
    await run({ kind: "goto", url: origin + path });
    async function observe(generation = 0) {
      const result = (await run({ kind: "snapshot" }, generation)) as Observation;
      return (testId: string) => {
        const el = result.elements.find((e) => e.testId === testId);
        if (!el) throw new Error(`Missing fixture element ${testId}`);
        return el.ref;
      };
    }
    async function pending(ref: string, generation = 0) {
      await refused(run({ kind: "click", ref }, generation), "approval_required");
      return client.approval_request({ sessionId });
    }
    async function approve(ref: string, generation = 0) {
      const a = await pending(ref, generation);
      await human.approval_decide({ ...a, decision: "approve_once" });
      return a;
    }
    return { sessionId, tabId, run, observe, pending, approve };
  }

  beforeAll(async () => {
    dir = mkdtempSync("/tmp/browzer-service-");
    socketPath = `${dir}/browzer.sock`;
    site = await startFixtureServer();
    service = await startService({
      socketPath,
      controlToken,
      graceMs: 700,
      approvalMs: 700,
      downloads: dir,
      secrets: { get: async () => identityKey.toString("hex"), set: async () => {} },
    });
    human = await connect({ ...options, socketPath, controlToken });
  });
  afterEach(async () => {
    await human.stop_all();
    await Promise.all(clients.splice(0).map((c) => c.close()));
  });
  afterAll(async () => {
    try {
      await human?.close();
      await service?.close();
    } finally {
      await site?.close();
      if (dir) rmSync(dir, { force: true, recursive: true });
    }
  });

  test("same label, separate principals on every session, tab and task operation", async () => {
    const a = await agent(),
      b = await agent();
    const x = await page(a),
      y = await page(b, "/shop");
    expect(a.agentId).not.toBe(b.agentId);
    expect((await a.session_list()).map((s) => s.id)).toEqual([x.sessionId]);
    expect((await b.session_list()).map((s) => s.id)).toEqual([y.sessionId]);
    expect(await x.run({ kind: "text" })).toContain("Contact details");
    expect(await y.run({ kind: "text" })).toContain("Field supplies");
    const by = { sessionId: x.sessionId };
    for (const method of [
      "session_status",
      "session_pause",
      "session_resume",
      "session_close",
      "tab_create",
      "tab_list",
    ] as const)
      await refused(b[method](by), "session_not_found");
    const tab = { tabId: x.tabId };
    await refused(b.tab_close(tab), "tab_not_found");
    await refused(b.control_status(tab), "tab_not_found");
    await refused(
      b.action_run({ ...tab, generation: 0, action: { kind: "text" } }),
      "tab_not_found",
    );
    await refused(b.task_complete({ taskId: x.sessionId }), "session_not_found");
    await a.session_pause(by);
    await refused(x.run({ kind: "text" }), "session_paused");
    await a.session_resume(by);
    expect((await a.tab_list(by))[0]?.id).toBe(x.tabId);
    await a.tab_close(tab);
    expect(await a.tab_list(by)).toEqual([]);
    await a.task_complete({ taskId: x.sessionId });
    expect((await human.tasks_list()).find((t) => t.id === x.sessionId)?.state).toBe("completed");
  });

  test("closing tabs and sessions removes only their persisted tabs", async () => {
    const a = await agent();
    const { id: sessionId } = await a.session_create();
    const one = await a.tab_create({ sessionId });
    const two = await a.tab_create({ sessionId });
    const db = openStore(`${dir}/browzer.sqlite`);
    try {
      expect(db.tabs.get(one.id)).toEqual(one);
      await a.tab_close({ tabId: one.id });
      expect(db.tabs.get(one.id)).toBeNull();
      expect(db.tabs.get(two.id)).toEqual(two);
      await a.session_close({ sessionId });
      expect(db.tabs.get(two.id)).toBeNull();
    } finally {
      db.close();
    }
  });

  test("token gates human reads, identity and grant management and subscriptions", async () => {
    const a = await agent(),
      other = await agent({ controlToken: "wrong" });
    await refused(a.tasks_list(), "unauthorized");
    await refused(other.approvals_list(), "unauthorized");
    await refused(a.events_subscribe().next(), "unauthorized");
    expect((await human.agents_list()).some((t) => t.id === a.agentId)).toBe(true);
    const input = {
      name: "Work",
      colour: "blue",
      allowedSites: [site.url],
      allowedAgents: [a.agentId],
    };
    await refused(a.identity_create(input), "unauthorized");
    await refused(
      human.identity_create({ ...input, allowedSites: ["file:///tmp"] }),
      "invalid_request",
    );
    const identity = await human.identity_create(input);
    expect(await human.identity_list()).toEqual([]);
    const grant = {
      agentId: a.agentId,
      operation: "identity" as const,
      resources: [identity.id],
      expiresAt: Date.now() + 10000,
      reusable: false,
    };
    await refused(a.grant_create(grant), "unauthorized");
    await refused(human.grant_create(grant), "permission_denied");
    await saveIdentity(human, identity.id, site.url);
    expect(await human.identity_list()).toMatchObject([{ id: identity.id }]);
    await refused(human.grant_create({ ...grant, expiresAt: Date.now() - 1 }), "invalid_request");
    const g = await human.grant_create(grant);
    expect(await human.grants_list()).toEqual([g]);
    await human.grant_revoke({ grantId: g.id });
    expect(await human.grants_list()).toEqual([]);
    await refused(a.session_create({ identityId: identity.id }), "permission_denied");
    await human.identity_delete({ identityId: identity.id });
    expect(await human.identity_list()).toEqual([]);
    const { id: taskId } = await a.session_create({ dialogs: "dismiss" });
    const stream = human.events_subscribe({ taskId });
    const next = stream.next();
    await human.status();
    await a.task_progress({ taskId, message: "Reading schedule" });
    expect((await next).value).toMatchObject({ taskId, message: "Reading schedule" });
    await stream.return?.();
    expect((await human.events_list({ taskId })).at(-1)?.message).toBe("Reading schedule");
  });

  test("signed-out note edits wait for approval before changing the shared record", async () => {
    const a = await agent(),
      p = await page(a, "/collab");
    await until(async () => String(await p.run({ kind: "text" })).includes("Loaded"));
    const ref = await p.observe(),
      text = "Survey completed";
    await p.run({ kind: "fill", ref: ref("text"), value: text });
    const save = ref("save");
    const pending = await p.pending(save);
    const review = (await human.approvals_list()).find(
      (entry) => entry.id === pending.approvalId,
    )?.review;
    expect(review).toMatchObject({ agentId: a.agentId, operation: "submit" });
    expect(new URL(review?.destination ?? "").origin).toBe(site.url);
    const record = async () =>
      (await (await fetch(`${site.url}/collab/api/record`)).json()) as {
        version: number;
        text: string;
      };
    expect((await record()).version).toBe(1);
    await human.approval_decide({ ...pending, decision: "approve_once" });
    await p.run({ kind: "click", ref: save });
    await until(async () => (await record()).version === 2);
    expect((await record()).text).toBe(text);
  });

  test("signed-out workshop navigation stays free and submitting requires approval", async () => {
    const p = await page(await agent());
    let ref = await p.observe();
    await p.run({ kind: "fill", ref: ref("name"), value: "River" });
    await p.run({ kind: "fill", ref: ref("email"), value: "river@example.org" });
    await p.run({ kind: "click", ref: ref("next") });
    ref = await p.observe();
    await p.run({ kind: "select", ref: ref("workshop"), value: "birds" });
    await p.run({ kind: "click", ref: ref("review") });
    const submit = (await p.observe())("submit");
    await p.approve(submit);
    await p.run({ kind: "click", ref: submit });
    await until(async () =>
      String(await p.run({ kind: "text" })).includes("Registration confirmed"),
    );
  });

  test("a signed-out booking requires approval before the reservation is sent", async () => {
    const p = await page(await agent(), "/booking");
    await p.run({ kind: "click", ref: (await p.observe())("slot-9") });
    await until(async () => String(await p.run({ kind: "text" })).includes("Held 09:00"));
    const book = (await p.observe())("book");
    await p.approve(book);
    expect(site.bookingAttempts).toBe(0);
    await p.run({ kind: "click", ref: book });
    await until(async () => String(await p.run({ kind: "text" })).includes("Booking confirmed"));
    expect(site.bookingAttempts).toBe(1);
  });

  test("signed-out grants match one agent, origin and operation without spending identity access", async () => {
    const a = await agent(),
      b = await agent(),
      other = await startFixtureServer();
    const { id: identityId } = await human.identity_create({
      name: "Test",
      colour: "blue",
      allowedSites: [site.url],
      allowedAgents: [a.agentId],
    });
    await saveIdentity(human, identityId, site.url);
    const access = { agentId: a.agentId, reusable: false, expiresAt: Date.now() + 15000 };
    const identity = await human.grant_create({
      ...access,
      operation: "identity",
      resources: [identityId],
    });
    const note = async (client: Client, origin = site.url) => {
      const p = await page(client, "/collab", origin);
      await until(async () => String(await p.run({ kind: "text" })).includes("Loaded"));
      const ref = await p.observe();
      await p.run({ kind: "fill", ref: ref("text"), value: "Checked the field" });
      return { ...p, save: () => p.run({ kind: "click", ref: ref("save") }) };
    };
    try {
      const p = await note(a);
      await refused(p.save(), "approval_required");
      const [approval] = await human.approvals_list();
      const review = approval?.review;
      expect(review).toMatchObject({
        agentId: a.agentId,
        operation: "submit",
        grantableOrigin: site.url,
      });
      if (!review?.grantableOrigin) throw Error("Missing grant origin");
      const grant = {
        ...access,
        agentId: review.agentId,
        operation: review.operation,
        resources: [review.grantableOrigin],
      };
      await a.session_close({ sessionId: p.sessionId });
      await refused(a.grant_create(grant), "unauthorized");
      const allow = await human.grant_create(grant);
      await refused(
        a.grant_create({ ...grant, resources: [site.url, other.url], reusable: true }),
        "unauthorized",
      );
      await refused(a.grant_revoke({ grantId: allow.id }), "unauthorized");
      await refused((await note(b)).save(), "approval_required");
      await refused((await note(a, other.url)).save(), "approval_required");
      const shop = await page(a, "/shop"),
        ref = await shop.observe();
      await shop.run({ kind: "click", ref: ref("add-book") });
      await shop.pending(ref("checkout"));
      const allowed = await note(a);
      await allowed.save();
      await until(async () => String(await allowed.run({ kind: "text" })).includes("Saved"));
      expect(await human.grants_list()).toEqual([identity]);
      await refused(allowed.save(), "approval_required");
      const signedIn = await a.session_create({ identityId, localOrigins: [site.url] });
      expect(await human.grants_list()).toEqual([]);
      await a.session_close({ sessionId: signedIn.id });
    } finally {
      await human.identity_delete({ identityId });
      await other.close();
    }
  });

  test("a different form destination, acting frame or ambiguous target rules out site grants", async () => {
    const a = await agent();
    const serve = (html: () => string) =>
      Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => new Response(html(), { headers: { "Content-Type": "text/html" } }),
      });
    const form = (id: string, action: string) =>
      `<form method="post" action="${action}/save"><button data-testid="${id}">Submit</button></form>`;
    const top = serve(
      () => `
      ${form("external", frame.url.origin)}
      <iframe src="${frame.url.origin}"></iframe>
      <div role="button" tabindex="0" data-testid="ambiguous"><button>Submit</button></div>`,
    );
    const frame = serve(() => form("framed", top.url.origin));
    try {
      const origins = [top.url.origin, frame.url.origin];
      const p = await page(a, "/", top.url.origin, origins);
      const ref = await p.observe();
      const grant = await human.grant_create({
        agentId: a.agentId,
        operation: "submit",
        resources: origins,
        reusable: true,
        expiresAt: Date.now() + 15000,
      });
      for (const id of ["external", "framed", "ambiguous"]) {
        const pending = await p.pending(ref(id));
        const [approval] = await human.approvals_list();
        expect(approval?.review).toMatchObject({ operation: "submit", grantableOrigin: null });
        await human.approval_decide({ ...pending, decision: "reject" });
      }
      await human.grant_revoke({ grantId: grant.id });
    } finally {
      await frame.stop(true);
      await top.stop(true);
    }
  });

  for (const moment of ["mouseenter", "click"]) {
    test(`native ${moment} changes cannot reuse the approved destination or grant scope`, async () => {
      const source = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () =>
          new Response(
            `<form action="/send"><button data-testid="send" on${moment}="this.form.action='${site.url}/article'">Submit</button></form>`,
            { headers: { "content-type": "text/html" } },
          ),
      });
      try {
        const a = await agent();
        const p = await page(a, "/", source.url.origin, [source.url.origin, site.url]);
        const ref = (await p.observe())("send");
        const pending = await p.pending(ref);
        expect((await human.approvals_list())[0]?.review.grantableOrigin).toBe(source.url.origin);
        await human.approval_decide({ ...pending, decision: "approve_once" });
        if (moment === "click") {
          await refused(p.run({ kind: "click", ref }), "permission_denied");
          expect((await a.approval_status(pending)).status).toBe("consumed");
        }
        await p.pending(ref);
        expect((await human.approvals_list())[0]?.review).toMatchObject({
          destination: `${site.url}/article`,
          grantableOrigin: null,
        });
      } finally {
        await source.stop(true);
      }
    });
  }

  test("a site grant cannot override a rejected submit, even after one explicit approval", async () => {
    const site = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(
          `
        <button data-testid="first" onclick="document.title+='A'">Submit invoice</button>
        <button data-testid="other" onclick="document.title+='B'">Submit receipt</button>`,
          { headers: { "Content-Type": "text/html" } },
        ),
    });
    const a = await agent();
    try {
      const p = await page(a, "/", site.url.origin);
      const ref = await p.observe();
      const first = ref("first");
      const pending = await p.pending(first);
      const allow = (reusable: boolean) =>
        human.grant_create({
          agentId: a.agentId,
          resources: [site.url.origin],
          operation: "submit",
          reusable,
          expiresAt: Date.now() + 30000,
        });
      let grant = await allow(true);
      try {
        await human.approval_decide({ ...pending, decision: "reject" });
        const retry = await p.pending(first);
        expect(retry.approvalId).not.toBe(pending.approvalId);
        expect((await human.approvals_list())[0]?.review.grantableOrigin).toBeNull();
        await human.approval_decide({ ...retry, decision: "reject" });
        await p.run({ kind: "click", ref: ref("other") });
        const approved = await p.approve(first);
        await p.run({ kind: "click", ref: first });
        expect((await a.approval_status(approved)).status).toBe("consumed");
        const snap = (await p.run({ kind: "snapshot" })) as Observation;
        expect(snap.title).toBe("BA");
        const fresh = snap.elements.find((e) => e.testId === "first")?.ref ?? "missing";
        const next = await p.pending(fresh);
        expect(next.approvalId).not.toBe(approved.approvalId);
        await human.approval_decide({ ...next, decision: "reject" });
        await human.grant_revoke({ grantId: grant.id });
        grant = await allow(false);
        await p.pending(fresh);
        expect(await human.grants_list()).toContainEqual(grant);
        const other = await page(a, "/", site.url.origin);
        await other.run({ kind: "click", ref: (await other.observe())("first") });
        expect(await human.grants_list()).not.toContainEqual(grant);
      } finally {
        await human.grant_revoke({ grantId: grant.id });
      }
    } finally {
      await site.stop(true);
    }
  });

  test("review binds the exact purchase once and waiting never blocks another task", async () => {
    const a = await agent(),
      b = await agent();
    const shop = await page(a, "/shop"),
      other = await page(b);
    let ref = await shop.observe();
    await shop.run({ kind: "click", ref: ref("add-book") });
    await shop.approve(ref("checkout"));
    await shop.run({ kind: "click", ref: ref("checkout") });
    ref = await shop.observe();
    for (const [name, value] of Object.entries({
      card: "4242424242424242",
      expiry: "12/40",
      cvv: "123",
    }))
      await shop.run({ kind: "fill", ref: ref(name), value });
    const order = ref("place-order");
    const first = await shop.pending(order);
    expect((await human.approvals_list())[0]).toMatchObject({
      id: first.approvalId,
      review: { actionLabel: "Place order", operation: "purchase" },
    });
    await refused(b.approval_status(first), "permission_denied");
    await refused(a.approval_decide({ ...first, decision: "approve_once" }), "unauthorized");
    expect((await a.approval_status(first)).status).toBe("pending");
    await refused(shop.run({ kind: "text" }), "approval_required");
    expect(await other.run({ kind: "text" })).toContain("Contact details");
    await human.approval_decide({ ...first, decision: "approve_once" });
    await shop.run({ kind: "fill", ref: ref("expiry"), value: "01/41" });
    const changed = await shop.pending(order);
    await human.approval_decide({ ...changed, decision: "reject" });
    await refused(shop.run({ kind: "click", ref: order }), "permission_denied");
    const generation = (await a.control_status({ tabId: shop.tabId })).generation;
    ref = await shop.observe(generation);
    const confirmed = await shop.pending(ref("place-order"), generation);
    expect((await human.approvals_list())[0]?.review.grantableOrigin).toBe(site.url);
    await human.approval_decide({ ...confirmed, decision: "approve_once" });
    await shop.run({ kind: "click", ref: ref("place-order") }, generation);
    expect((await a.approval_status(confirmed)).status).toBe("consumed");
    await refused(
      human.approval_decide({ ...confirmed, decision: "approve_once" }),
      "permission_denied",
    );
    await refused(
      shop.run({ kind: "click", ref: ref("place-order") }, generation),
      "approval_required",
    );
    const orders = async () => await (await fetch(`${site.url}/shop/api/orders`)).json();
    await until(async () => ((await orders()) as unknown[]).length === 1);
    expect(await orders()).toEqual([{ id: "order-1", items: ["book"] }]);
    expect(JSON.stringify(await human.events_list({ taskId: shop.sessionId }))).not.toContain(
      "4242424242424242",
    );
  });

  test("approved clicks expire, expired decisions cannot authorize an action", async () => {
    const a = await agent();
    const shop = await page(a, "/auth");
    const ref = (await shop.observe())("sign-in");
    const approval = await shop.approve(ref);
    await Bun.sleep(750);
    expect((await a.approval_status(approval)).status).toBe("denied");
    const pending = await shop.pending(ref);
    await Bun.sleep(750);
    await refused(
      human.approval_decide({ ...pending, decision: "approve_once" }),
      "permission_denied",
    );
    expect(
      await shop.run({ kind: "text" }, (await a.control_status({ tabId: shop.tabId })).generation),
    ).toContain("Sign in");
    await refused(shop.run({ kind: "click", ref }), "permission_denied");
    const grant = await human.grant_create({
      agentId: a.agentId,
      operation: "submit",
      resources: [site.url],
      expiresAt: Date.now() + 30000,
      reusable: false,
    });
    try {
      await shop.run({ kind: "click", ref });
      expect(await human.grants_list()).not.toContainEqual(grant);
    } finally {
      await human.grant_revoke({ grantId: grant.id });
    }
  });

  async function take(tab: { tabId: string }, controller = human) {
    const { generation, settled } = await controller.takeover(tab);
    expect(settled).toBe(true);
    return { ...tab, generation };
  }

  test("control wait uses the wait deadline only when waitMs is supplied", async () => {
    const a = await agent();
    const { tabId } = await page(a);
    const timers = spyOn(globalThis, "setTimeout");
    try {
      await a.control_status({ tabId });
      expect(timers).toHaveBeenCalledWith(expect.any(Function), 10000);
      for (const waitMs of [0, 1]) {
        timers.mockClear();
        await a.control_status({ tabId, waitMs });
        expect(timers).toHaveBeenCalledWith(expect.any(Function), 40000);
      }
    } finally {
      timers.mockRestore();
    }
  });

  test("control wait wakes for takeover and handback and preserves the plain response", async () => {
    const a = await agent(),
      b = await agent();
    const { tabId, sessionId } = await page(a);
    const tab = { tabId };
    const initial = await a.control_status(tab);
    expect(JSON.stringify(initial)).toBe(
      JSON.stringify({ controller: { id: a.agentId }, observers: [], generation: 0 }),
    );
    const wait = { tabId, afterGeneration: initial.generation, waitMs: 30000 };
    const foreign = performance.now();
    await refused(b.control_status(wait), "tab_not_found");
    expect(performance.now() - foreign).toBeLessThan(1500);
    await refused(a.control_status({ ...wait, waitMs: 30001 }), "invalid_request");
    await refused(a.control_status({ ...wait, waitMs: -1 }), "invalid_request");
    await refused(a.control_status({ ...wait, waitMs: 1.5 }), "invalid_request");
    await refused(a.control_status({ ...wait, afterGeneration: -1 }), "invalid_request");
    const start = performance.now();
    expect(await a.control_status({ ...wait, waitMs: 80 })).toEqual(initial);
    expect(performance.now() - start).toBeGreaterThanOrEqual(70);
    await a.handoff_request({ ...tab, reason: "Sign in" });
    const changed = a.control_status(wait);
    const sibling = await a.tab_create({ sessionId });
    await a.tab_close({ tabId: sibling.id });
    const period = await take(tab);
    const taken = await changed;
    expect(taken).toEqual(await a.control_status(tab));
    expect(taken.controller).toBe("human");
    expect(await a.control_status(wait)).toEqual(taken);
    const returned = a.control_status({ tabId, waitMs: 30000 });
    await a.status();
    const back = await human.handback(period);
    expect(await returned).toEqual(back);
    expect(performance.now() - start).toBeLessThan(2500);
    const closed = refused(
      a.control_status({ ...wait, afterGeneration: back.generation }),
      "tab_not_found",
    );
    await a.status();
    await a.session_close({ sessionId });
    await closed;
    expect(performance.now() - start).toBeLessThan(3500);
  });

  test("control wait cancels without closing the tab and releases on disconnect", async () => {
    const a = await agent();
    const { tabId } = await page(a);
    const wait = { tabId, afterGeneration: 0, waitMs: 5000 };
    const controller = new AbortController();
    const start = performance.now();
    const aborted = refused(a.control_status(wait, controller.signal), "cancelled");
    await a.status();
    controller.abort();
    await aborted;
    expect((await a.control_status({ tabId })).generation).toBe(0);
    const interrupted = refused(a.control_status(wait), "cancelled");
    await a.status();
    await a.close();
    await interrupted;
    expect(performance.now() - start).toBeLessThan(2000);
  });

  test("late human input and handback cannot cross control periods", async () => {
    const a = await agent(),
      other = await agent({ controlToken });
    const p = await page(a),
      tab = { tabId: p.tabId };
    const first = await take(tab);
    const late = { ...first, input: { kind: "text" as const, text: "Old entry" } };
    const back = await human.handback(first);
    const ref = await p.observe(back.generation);
    await p.run({ kind: "fill", ref: ref("name"), value: "Agent" }, back.generation);
    const second = await take(tab, other);
    await refused(human.human_input(late), "stale_snapshot");
    await refused(other.human_input(late), "stale_snapshot");
    await refused(human.handback(first), "stale_snapshot");
    expect((await a.control_status(tab)).generation).toBe(second.generation);
    await Promise.all([
      other.human_input({ ...second, input: { kind: "text", text: "Current entry" } }),
      other.handback(second),
      refused(other.handback(second), "stale_snapshot"),
    ]);
  });

  test("duplicate handback preserves ownership, approval, observation and events", async () => {
    const a = await agent(),
      p = await page(a, "/auth"),
      tab = { tabId: p.tabId };
    const period = await take(tab);
    const back = await human.handback(period);
    const ref = (await p.observe(back.generation))("sign-in");
    const review = await p.pending(ref, back.generation);
    const log = () => human.events_list({ taskId: p.sessionId });
    const before = await log();
    await refused(human.handback(period), "stale_snapshot");
    await refused(human.handback({ ...tab, generation: back.generation }), "stale_snapshot");
    expect(await log()).toEqual(before);
    expect(await a.control_status(tab)).toEqual(back);
    expect((await a.approval_status(review)).status).toBe("pending");
    await human.approval_decide({ ...review, decision: "approve_once" });
    await p.run({ kind: "click", ref }, back.generation);
    expect((await a.approval_status(review)).status).toBe("consumed");
  });

  test("takeover cancels the queue and handback requires a fresh observation", async () => {
    const a = await agent();
    const p = await page(a);
    const tab = { tabId: p.tabId };
    await a.handoff_request({ ...tab, reason: "Review the workshop" });
    await refused(a.takeover(tab), "unauthorized");
    const first = p.run({ kind: "wait", ms: 400 });
    const queued = refused(p.run({ kind: "text" }), "cancelled");
    await a.status();
    const period = await take(tab);
    await queued;
    await refused(p.run({ kind: "snapshot" }, 1), "not_owner");
    await refused(a.tab_close(tab), "not_owner");
    const { generation } = await human.handback(period);
    await first;
    await refused(p.run({ kind: "snapshot" }), "stale_snapshot");
    const scroll = { kind: "scroll" as const, x: 0, y: 10 };
    await refused(p.run(scroll, generation), "stale_snapshot");
    await p.observe(generation);
    await p.run(scroll, generation);
    const screenshot = await p.run({ kind: "screenshot", width: 100 }, generation);
    expect(screenshot).toMatchObject({ base64: expect.stringMatching(/^iVBOR/) });
    await a.session_close({ sessionId: p.sessionId });
  });

  test("only the human can release a human pause, including after another pause or reconnect", async () => {
    const a = await agent();
    const p = await page(a);
    const by = { sessionId: p.sessionId };
    await a.session_pause(by);
    await human.session_pause(by);
    await refused(a.session_resume(by), "permission_denied");
    await a.session_pause(by);
    await refused(a.session_resume(by), "permission_denied");
    await refused(p.run({ kind: "text" }), "session_paused");
    const resumed = await a.reconnect();
    clients.push(resumed);
    await refused(resumed.session_resume(by), "permission_denied");
    expect((await human.session_resume(by)).task.state).toBe("running");
    await resumed.session_pause(by);
    await resumed.session_resume(by);
    expect(
      await resumed.action_run({ tabId: p.tabId, generation: 0, action: { kind: "text" } }),
    ).toContain("Contact details");
  });

  test("takeover prevents the agent from closing the session until handback", async () => {
    const a = await agent();
    const p = await page(a);
    const by = { sessionId: p.sessionId };
    const tab = { tabId: p.tabId };
    const period = await take(tab);
    await refused(a.session_close(by), "not_owner");
    expect((await a.control_status(tab)).controller).toBe("human");
    await human.handback(period);
    await a.session_close(by);
    await refused(a.session_status(by), "session_not_found");
  });

  test("takeover protects sibling tabs and task completion, including during a pause", async () => {
    const a = await agent();
    const by = { sessionId: (await a.session_create()).id };
    const tab = { tabId: (await a.tab_create(by)).id };
    const sibling = { tabId: (await a.tab_create(by)).id };
    const task = { taskId: by.sessionId };
    const period = await take(tab);
    await refused(a.tab_close(sibling), "not_owner");
    await refused(a.task_complete(task), "not_owner");
    await a.session_pause(by);
    await refused(a.session_close(by), "not_owner");
    await a.session_resume(by);
    await human.handback(period);
    await a.tab_close(sibling);
    await a.task_complete(task);
    expect((await human.tasks_list()).find((t) => t.id === task.taskId)?.state).toBe("completed");
  });

  test("the human can close a taken-over tab or the whole session", async () => {
    const a = await agent();
    const by = { sessionId: (await a.session_create()).id };
    const tab = { tabId: (await a.tab_create(by)).id };
    const sibling = { tabId: (await a.tab_create(by)).id };
    await human.takeover(tab);
    await human.tab_close(tab);
    expect((await a.session_status(by)).task.state).toBe("running");
    await human.takeover(sibling);
    await human.session_close(by);
    await refused(a.session_status(by), "session_not_found");
  });

  test("cancelling a queued action during takeover keeps the sibling page open", async () => {
    const a = await agent();
    const p = await page(a);
    const sibling = await a.tab_create({ sessionId: p.sessionId });
    const controller = new AbortController();
    const waiting = p.run({ kind: "wait", ms: 400 });
    const queued = refused(
      p.run({ kind: "goto", url: `${site.url}/shop` }, 0, controller.signal),
      "cancelled",
    );
    await a.status();
    const period = await take({ tabId: sibling.id });
    controller.abort();
    await Promise.all([waiting, queued]);
    await human.handback(period);
    const { generation } = await a.control_status({ tabId: p.tabId });
    expect(await p.run({ kind: "text" }, generation)).toContain("Contact details");
  });

  test("takeover survives expiry of a disconnected agent until the last handback", async () => {
    const a = await agent();
    const by = { sessionId: (await a.session_create()).id };
    const tab = { tabId: (await a.tab_create(by)).id };
    const sibling = { tabId: (await a.tab_create(by)).id };
    await human.takeover(tab);
    const period = await take(sibling);
    await a.close();
    await Bun.sleep(800);
    await refused(agent({ resumeToken: a.resumeToken }), "unauthorized");
    await human.tab_close(tab);
    expect((await human.status()).counts.tabs).toBe(1);
    await human.handback(period);
    expect((await human.status()).counts.sessions).toBe(0);
  });

  test("emergency stops end human-controlled sessions and leave nothing to resume", async () => {
    const a = await agent();
    for (const all of [false, true]) {
      const by = { sessionId: (await a.session_create()).id };
      await human.takeover({ tabId: (await a.tab_create(by)).id });
      await human.session_pause(by);
      if (all) await a.stop_all();
      else await a.stop_task({ taskId: by.sessionId });
      await refused(a.session_resume(by), "session_not_found");
      await refused(human.session_resume(by), "session_not_found");
    }
  });

  test("disconnect pauses, tokens rotate, and expired sessions close", async () => {
    const a = await agent();
    const p = await page(a);
    const by = { sessionId: p.sessionId };
    const fresh = await agent();
    await a.close();
    await refused(fresh.session_resume(by), "session_not_found");
    const resumed = await a.reconnect();
    clients.push(resumed);
    expect(resumed.agentId).toBe(a.agentId);
    expect(resumed.connectionId).not.toBe(a.connectionId);
    await refused(agent({ resumeToken: a.resumeToken }), "unauthorized");
    expect((await resumed.session_status(by)).task.state).toBe("paused");
    await resumed.session_resume(by);
    expect(
      await resumed.action_run({ tabId: p.tabId, generation: 0, action: { kind: "text" } }),
    ).toContain("Contact details");
    await resumed.close();
    await until(async () => (await human.status()).counts.sessions === 0);
    await refused(agent({ resumeToken: resumed.resumeToken }), "unauthorized");
  });

  test("an abort after dispatch reports the real result and leaves human control intact", async () => {
    const late: string[] = [];
    const a = await agent({ onCancelTooLate: (op) => late.push(op) });
    const p = await page(a);
    const sibling = { tabId: (await a.tab_create({ sessionId: p.sessionId })).id };
    const controller = new AbortController();
    const waiting = p.run({ kind: "wait", ms: 300 }, 0, controller.signal);
    await a.status();
    const period = await take(sibling);
    controller.abort();
    expect(await waiting).toBeNull();
    expect(late).toEqual(["action_run"]);
    expect((await a.control_status(sibling)).controller).toBe("human");
    await human.handback(period);
    await p.run({ kind: "wait", ms: 5 });
    expect(late).toHaveLength(1);
  });

  test("a dispatched approved submit survives a late abort", async () => {
    const late: string[] = [];
    const a = await agent({ onCancelTooLate: (op) => late.push(op) });
    const posted = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (req.method === "POST") {
          posted.resolve();
          await release.promise;
          return new Response("Sent");
        }
        return new Response("<form method=post><input type=password><button>Send</button></form>", {
          headers: { "Content-Type": "text/html" },
        });
      },
    });
    try {
      const { origin } = server.url;
      const { id: sessionId } = await a.session_create({ localOrigins: [origin] });
      const { id: tabId } = await a.tab_create({ sessionId });
      const sibling = { tabId: (await a.tab_create({ sessionId })).id };
      const run = (action: Action, signal?: AbortSignal) =>
        a.action_run({ tabId, generation: 0, action }, signal);
      await run({ kind: "goto", url: origin });
      const snap = (await run({ kind: "snapshot" })) as Observation;
      const action = {
        kind: "click" as const,
        ref: snap.elements.find((e) => e.label === "Send")?.ref ?? "missing",
      };
      await refused(run(action), "approval_required");
      const review = await a.approval_request({ sessionId });
      await human.approval_decide({ ...review, decision: "approve_once" });
      const controller = new AbortController();
      const result = run(action, controller.signal);
      await posted.promise;
      const period = await take(sibling);
      controller.abort();
      await a.status();
      release.resolve();
      expect(await result).toBeNull();
      expect(late).toEqual(["action_run"]);
      expect((await a.approval_status(review)).status).toBe("consumed");
      expect((await a.control_status(sibling)).controller).toBe("human");
      await human.handback(period);
      expect(await run({ kind: "text" })).toContain("Sent");
    } finally {
      release.resolve();
      await server.stop(true);
    }
  });

  async function key(period: { tabId: string; generation: number }, key: string) {
    for (const kind of ["keyDown", "keyUp"] as const)
      await human.human_input({ ...period, input: { kind, key } });
  }

  test("download diagnostics belong to the initiating tab and stop after human input", async () => {
    const a = await agent(),
      b = await agent();
    const p = await page(a, "/files");
    const tab = { tabId: p.tabId };
    const log = () => a.diagnostics(tab);
    const other = await page(b, "/files");
    expect(Object.keys(await log()).sort()).toEqual(["console", "errors", "network"]);
    await p.run({ kind: "click", ref: (await p.observe())("download") });
    await until(async () => (await log()).downloads?.[0]?.state === "completed");
    const result = await log();
    expect(result.downloads).toEqual([
      { state: "completed", name: "sample.txt", bytes: 22, downloadId: expect.any(String) },
    ]);
    const downloadId = result.downloads?.[0]?.downloadId;
    if (!downloadId) throw Error("No download id");
    const request = { ...tab, generation: 0, downloadId };
    await refused(b.download_export({ ...request, tabId: other.tabId }), "permission_denied");
    await refused(a.download_export(request), "approval_required");
    const approval = await a.approval_request({ sessionId: p.sessionId });
    await human.approval_decide({ ...approval, decision: "approve_once" });
    const saved = await a.download_export({ ...request, ...approval });
    expect(saved.path).toBe(`${dir}/Browzer/sample.txt`);
    expect(await Bun.file(saved.path).text()).toEqual(
      await (await fetch(`${site.url}/files/small.txt`)).text(),
    );
    expect(JSON.stringify(result)).not.toContain("agent-task-");
    await refused(b.diagnostics(tab), "tab_not_found");
    expect((await b.diagnostics({ tabId: other.tabId })).downloads).toBeUndefined();
    const period = await take(tab);
    await refused(log(), "not_owner");
    await key(period, "ArrowDown");
    const back = await human.handback(period);
    await refused(log(), "permission_denied");
    await refused(
      a.download_export({ ...request, generation: back.generation }),
      "permission_denied",
    );
  });

  test("loopback is explicit, links and GET searches run freely, diagnostics stay private", async () => {
    const a = await agent(),
      b = await agent();
    await refused(a.session_create({ localOrigins: ["https://example.org"] }), "invalid_request");
    const { id: sessionId } = await a.session_create();
    const { id: tabId } = await a.tab_create({ sessionId });
    await refused(
      a.action_run({ tabId, generation: 0, action: { kind: "goto", url: site.url } }),
      "permission_denied",
    );
    await a.session_close({ sessionId });
    const p = await page(a, "/article");
    for (const link of ["home", "link-scroll"])
      await p.run({ kind: "click", ref: (await p.observe())(link) });
    await p.run({ kind: "scroll", x: 0, y: 100 });
    const tab = { tabId: p.tabId };
    const hasScroll = async () =>
      (await a.diagnostics(tab)).network.some((e) => e.url.endsWith("/scroll"));
    expect(await hasScroll()).toBe(true);
    await refused(b.diagnostics(tab), "tab_not_found");
    const period = await take(tab);
    await refused(a.diagnostics(tab), "not_owner");
    await human.human_input({ ...period, input: { kind: "move", x: 40, y: 60 } });
    await human.handback(period);
    expect(await hasScroll()).toBe(true);
    await refused(
      human.human_input({ ...period, input: { kind: "text", text: "Late entry" } }),
      "stale_snapshot",
    );
    expect(await hasScroll()).toBe(true);
    const search = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) =>
        req.url.endsWith("/no-page")
          ? new Response(null, { status: 204 })
          : new Response(
              "<form method=get><input name=q value=map><button>Search</button></form>",
              {
                headers: { "Content-Type": "text/html" },
              },
            ),
    });
    try {
      const { origin } = search.url;
      const { id: sessionId } = await a.session_create({ localOrigins: [origin] });
      const { id: tabId } = await a.tab_create({ sessionId });
      const run = (action: Action) => a.action_run({ tabId, generation: 0, action });
      await run({ kind: "goto", url: origin });
      await refused(run({ kind: "goto", url: `${origin}/no-page` }), "action_failed");
      const snapshot = () => run({ kind: "snapshot" }) as Promise<Observation>;
      await run({
        kind: "click",
        ref: (await snapshot()).elements.find((e) => e.label === "Search")?.ref ?? "missing",
      });
      expect((await snapshot()).url).toContain("?q=map");
      expect((await human.tasks_list()).find((t) => t.id === sessionId)?.currentOrigin).toBe(
        origin,
      );
      expect(await human.approvals_list()).toEqual([]);
    } finally {
      await search.stop(true);
    }
  });

  test("preview acknowledgements bound delivery and only the human can type or answer a chooser", async () => {
    const a = await agent();
    const p = await page(a, "/files");
    const tab = { tabId: p.tabId };
    const input = {
      ...tab,
      generation: 0,
      input: { kind: "text" as const, text: "Private choice" },
    };
    await refused(a.human_input(input), "unauthorized");
    await refused(human.human_input(input), "stale_snapshot");
    await refused(a.preview_subscribe(tab), "unauthorized");
    const frames: PreviewFrame[] = [];
    const gate = Promise.withResolvers<void>();
    const off = human.onPreview((frame) => {
      frames.push(frame);
      return gate.promise;
    });
    const sub = await human.preview_subscribe(tab);
    try {
      await refused(a.preview_unsubscribe(sub), "unauthorized");
      await refused(human.preview_subscribe(tab), "permission_denied");
      await until(() => frames.length > 0);
      expect(frames[0]).toMatchObject({
        ...tab,
        ...sub,
        base64: expect.stringMatching(/^\/9j/),
        viewportWidth: 800,
        viewportHeight: 600,
      });
      const period = await take(tab);
      for (const k of ["Tab", "Tab", "Enter"]) await key(period, k);
      const events = () => human.events_list({ taskId: p.sessionId });
      await until(async () => (await events()).some((e) => e.operation === "file_chooser"));
      const chooser = (await events()).find((e) => e.operation === "file_chooser");
      expect(chooser?.multiple).toBe(false);
      const answer = { ...period, requestId: chooser?.requestId ?? "missing", paths: null };
      await refused(a.files_answer({ ...answer, paths: ["/tmp/not-supplied"] }), "unauthorized");
      for (const field of ["tabId", "generation", "requestId", "paths"]) {
        const missing = { ...answer };
        Reflect.deleteProperty(missing, field);
        await refused(human.files_answer(missing), "invalid_request");
      }
      const before = await events();
      await refused(
        human.files_answer({ ...answer, generation: period.generation + 1 }),
        "stale_snapshot",
      );
      await refused(human.files_answer({ ...answer, requestId: "old" }), "stale_snapshot");
      expect(await events()).toEqual(before);
      await human.files_answer(answer);
      await refused(human.files_answer(answer), "stale_snapshot");
      expect(frames).toHaveLength(1);
      gate.resolve();
      await key(period, "Tab");
      await until(() => frames.length > 1);
      expect(JSON.stringify(await events())).not.toContain("base64");
    } finally {
      gate.resolve();
      off();
      await human.preview_unsubscribe(sub);
    }
  });

  test("only the latest takeover menu can select a shipping option", async () => {
    const menu = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        new Response(
          `<select onchange="document.title=this.value">
        <option>Choose</option><option value="std">Standard</option></select>`,
          { headers: { "Content-Type": "text/html" } },
        ),
    });
    try {
      const p = await page(await agent(), "/", menu.url.origin);
      const period = await take({ tabId: p.tabId });
      const point = { x: 15, y: 15 };
      async function pick() {
        const options = await human.human_input({
          ...period,
          input: { kind: "options", ...point },
        });
        if (!options?.[1]) throw Error("Missing shipping choice");
        const input = { kind: "select" as const, ...point, index: 1, menuId: options[1].menuId };
        return () => human.human_input({ ...period, input });
      }
      const old = await pick(),
        current = await pick();
      await refused(old(), "stale_snapshot");
      await current();
      const { generation } = await human.handback(period);
      expect(await p.run({ kind: "snapshot" }, generation)).toMatchObject({ title: "std" });
    } finally {
      await menu.stop(true);
    }
  });

  test("private human input stays out of agent results and events after handback", async () => {
    const a = await agent(),
      p = await page(a);
    const tab = { tabId: p.tabId },
      text = "Private entry";
    const period = await take(tab);
    await key(period, "Tab");
    await key(period, "Tab");
    await human.human_input({ ...period, input: { kind: "text", text } });
    const { generation } = await human.handback(period);
    const snapshot = await p.run({ kind: "snapshot" }, generation);
    await refused(p.run({ kind: "screenshot" }, generation), "permission_denied");
    await refused(a.diagnostics(tab), "permission_denied");
    expect(
      JSON.stringify([snapshot, await human.events_list({ taskId: p.sessionId })]),
    ).not.toContain(text);
  });

  test("human popups are persisted and announced without an agent poll", async () => {
    const a = await agent(),
      p = await page(a, "/popup");
    const period = await take({ tabId: p.tabId });
    for (const k of ["Tab", "Tab", "Enter"]) await key(period, k);
    const events = () => human.events_list({ taskId: p.sessionId });
    await until(async () => (await events()).some((e) => e.operation === "tab_create" && e.human));
    const popup =
      (await events()).find((e) => e.operation === "tab_create" && e.human)?.tabId ?? "missing";
    const store = openStore(`${dir}/browzer.sqlite`);
    try {
      expect(store.tabs.get(popup)?.ownership.controller).toBe("human");
      await human.tab_close({ tabId: popup });
      expect(store.tabs.get(popup)).toBeFalsy();
    } finally {
      store.close();
    }
  });

  test("connection and grant notifications are prompt, redacted and independent of task progress", async () => {
    const stream = human.events_subscribe();
    const connected = stream.next();
    await human.status();
    const a = await agent();
    expect((await connected).value).toEqual({
      type: "connection",
      agentId: a.agentId,
      connectionId: a.connectionId,
      at: expect.any(Number),
      operation: "connected",
    });
    const b = await a.reconnect();
    clients.push(b);
    expect((await stream.next()).value).toMatchObject({
      operation: "disconnected",
      connectionId: a.connectionId,
    });
    expect((await stream.next()).value).toMatchObject({
      operation: "reconnected",
      agentId: a.agentId,
      connectionId: b.connectionId,
    });
    const grant = {
      agentId: b.agentId,
      operation: "upload" as const,
      resources: ["private.txt"],
      reusable: false,
    };
    for (const operation of ["revoked", "expired"]) {
      const { id: grantId } = await human.grant_create({
        ...grant,
        expiresAt: Date.now() + (operation === "expired" ? 150 : 5000),
      });
      const event = { type: "grant", agentId: b.agentId, grantId, at: expect.any(Number) };
      expect((await stream.next()).value).toEqual({ ...event, operation: "created" });
      if (operation === "revoked") await human.grant_revoke({ grantId });
      expect((await stream.next()).value).toEqual({ ...event, operation });
    }
    await stream.return?.();
  });

  test("closing or stopping a provisional sign-in discards the profile and identity", async () => {
    for (const stop of [false, true]) {
      const { id } = await human.identity_create({
        name: "Draft",
        colour: "blue",
        allowedSites: [site.url],
        allowedAgents: [],
      });
      const { session } = await human.identity_open({
        identityId: id,
        localOrigins: [site.url],
        url: `${site.url}/auth`,
      });
      if (stop) await human.stop_all();
      else await human.session_close({ sessionId: session.id });
      expect(existsSync(`${dir}/profiles/${id}`)).toBe(false);
      expect((await human.identity_list()).some((i) => i.id === id)).toBe(false);
      await refused(human.identity_open({ identityId: id, url: site.url }), "permission_denied");
    }
  });

  test("human sign-in saves an exclusive identity, confined to allowed sites and a granted agent", async () => {
    const a = await agent(),
      b = await agent();
    const localOrigins = [site.url];
    const { id: identityId } = await human.identity_create({
      name: "Member",
      colour: "blue",
      allowedSites: localOrigins,
      allowedAgents: [],
    });
    const options = { identityId, localOrigins, url: `${site.url}/auth` };
    await refused(a.identity_open(options), "unauthorized");
    const { session, tab } = await human.identity_open(options);
    const period = { tabId: tab.id, generation: tab.ownership.generation };
    expect(tab.ownership.controller).toBe("human");
    const db = openStore(`${dir}/browzer.sqlite`);
    try {
      expect(db.sessions.get(session.id)?.held).toBe(true);
      await refused(human.identity_delete({ identityId }), "busy");
      await refused(human.identity_open(options), "busy");
      const access = {
        agentId: a.agentId,
        operation: "identity" as const,
        resources: [identityId],
        reusable: false,
        expiresAt: Date.now() + 15000,
      };
      await refused(human.grant_create(access), "permission_denied");
      await refused(a.session_create({ identity: identityId, localOrigins }), "permission_denied");
      await refused(b.session_create({ identityId, localOrigins }), "permission_denied");
      await refused(a.identity_save({ sessionId: session.id }), "unauthorized");
      await key(period, "Tab");
      for (const text of ["member", "member-test"]) {
        await key(period, "Tab");
        await human.human_input({ ...period, input: { kind: "text", text } });
      }
      await key(period, "Enter");
      // Wait for the form navigation to deliver the cookie.
      await until(async () => {
        await human.identity_save({ sessionId: session.id });
        const file = Bun.file(`${dir}/profiles/${identityId}/state.enc`);
        const state = JSON.parse(
          unseal(identityKey, identityId, Buffer.from(await file.bytes())).toString(),
        );
        return state.cookies.length > 0;
      });
      expect(JSON.stringify(await human.events_list({ taskId: session.id }))).not.toContain(
        "member",
      );
      await human.grant_create(access);
      await expect(a.session_create({ identity: identityId, localOrigins })).rejects.toMatchObject({
        code: "busy",
        capacity: undefined,
      });
      await human.session_close({ sessionId: session.id });
      expect(db.sessions.get(session.id)?.held).toBe(false);
      const stream = human.events_subscribe();
      const consumed = stream.next();
      await human.status();
      const { id: sessionId } = await a.session_create({ identity: identityId, localOrigins });
      expect((await consumed).value).toMatchObject({ type: "grant", operation: "consumed" });
      await stream.return?.();
      const { id } = await a.tab_create({ sessionId });
      const run = (action: Action) => a.action_run({ tabId: id, generation: 0, action });
      await run({ kind: "goto", url: `${site.url}/auth/account` });
      expect(await run({ kind: "text" })).toContain("Signed in as member");
      await refused(run({ kind: "goto", url: "https://example.org/" }), "permission_denied");
      await a.session_close({ sessionId });
      await refused(a.session_create({ identityId, localOrigins }), "permission_denied");
      await human.identity_delete({ identityId });
      expect(existsSync(`${dir}/profiles/${identityId}`)).toBe(false);
    } finally {
      db.close();
    }
  });

  test("identity writes need approval unless a live grant matches this agent, operation and origin", async () => {
    const other = await startFixtureServer();
    try {
      const a = await agent();
      const localOrigins = [site.url, other.url];
      const { id: identityId } = await human.identity_create({
        name: "Notes",
        colour: "yellow",
        allowedSites: localOrigins,
        allowedAgents: [a.agentId],
      });
      await saveIdentity(human, identityId, site.url);
      const access = { agentId: a.agentId, reusable: true, expiresAt: Date.now() + 15000 };
      await human.grant_create({ ...access, operation: "identity", resources: [identityId] });
      const { id: sessionId } = await a.session_create({ identityId, localOrigins });
      const { id: tabId } = await a.tab_create({ sessionId });
      const run = (action: Action) => a.action_run({ tabId, generation: 0, action });
      async function save(origin: string, value = "Field observations") {
        await run({ kind: "goto", url: `${origin}/collab` });
        await until(async () => String(await run({ kind: "text" })).includes("Loaded"));
        const snap = (await run({ kind: "snapshot" })) as Observation;
        const ref = (id: string) => snap.elements.find((e) => e.testId === id)?.ref ?? "missing";
        await run({ kind: "fill", ref: ref("text"), value });
        return run({ kind: "click", ref: ref("save") });
      }
      await refused(save(site.url), "approval_required");
      await human.approval_decide({
        ...(await a.approval_request({ sessionId })),
        decision: "reject",
      });
      const grant = await human.grant_create({
        ...access,
        operation: "submit",
        resources: [site.url],
      });
      await refused(save(site.url), "approval_required");
      await human.approval_decide({
        ...(await a.approval_request({ sessionId })),
        decision: "reject",
      });
      await save(site.url, "New field observations");
      await until(async () => String(await run({ kind: "text" })).includes("Saved"));
      await refused(save(other.url, "New field observations"), "approval_required");
      await human.grant_revoke({ grantId: grant.id });
      await a.session_close({ sessionId });
      await human.identity_delete({ identityId });
    } finally {
      await other.close();
    }
  });

  test("a full connection does not report a session limit", async () => {
    const c = await agent({ controlToken });
    const abort = new AbortController();
    const active = Array.from({ length: 64 }, () => c.events_subscribe({}, abort.signal).next());
    try {
      await expect(c.session_create()).rejects.toMatchObject({ code: "busy", capacity: undefined });
    } finally {
      abort.abort();
      await Promise.all(active);
    }
    await c.session_create();
  });

  test("cancel one request, enforce capacity, then emergency stop from another connection", async () => {
    const a = await agent(),
      b = await agent();
    const p = await page(a);
    const controller = new AbortController();
    const waiting = p.run({ kind: "wait", ms: 300 }, 0, controller.signal);
    await a.status();
    controller.abort();
    await waiting;
    const { limits } = await b.status();
    for (let i = 1; i < limits.tasks; i++) await b.session_create();
    await expect(a.session_create()).rejects.toMatchObject({
      code: "busy",
      message: "busy",
      capacity: { resource: "sessions", limit: limits.tasks },
    });
    await a.stop_task({ taskId: p.sessionId });
    await b.session_create();
    expect((await b.status()).counts.sessions).toBe(limits.tasks);
    await a.stop_all();
    expect((await b.status()).counts.sessions).toBe(0);
    expect((await human.tasks_list()).filter((t) => t.state === "running")).toEqual([]);
  });

  test("private socket, exclusive startup and bounded JSON-RPC", async () => {
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(socketPath).mode & 0o777).toBe(0o600);
    await expect(startService({ socketPath })).rejects.toThrow();
    function raw(line: string) {
      return new Promise<string>((resolve, reject) => {
        const s = createConnection(socketPath, () => s.write(line));
        s.on("error", reject);
        s.once("data", (buf) => {
          resolve(JSON.parse(buf.toString()).error.data.code);
          s.destroy();
        });
      });
    }
    expect(await raw("malformed\n")).toBe("invalid_request");
    expect(await raw('{"jsonrpc":"2.0","method":"__proto__","id":1}\n')).toBe("invalid_request");
    expect(await raw("x".repeat(maxRequestBytes + 1))).toBe("invalid_request");
    expect(
      await raw(
        `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session_create", params: { agentId: "custom" } })}\n`,
      ),
    ).toBe("invalid_request");
    expect((await human.status()).healthy).toBe(true);
  });

  test("CLI and Node use the same socket and return machine-readable results", async () => {
    const a = await agent();
    const s = await a.session_create();
    async function cli(args: string[], code = 0) {
      const proc = Bun.spawn(args, {
        env: { ...process.env, BROWZER_SOCKET: socketPath, BROWZER_CONTROL_TOKEN: controlToken },
        stdout: "pipe",
        stderr: "pipe",
      });
      const out = await new Response(code ? proc.stderr : proc.stdout).json();
      expect(await proc.exited).toBe(code);
      return out;
    }
    const browzer = [process.execPath, "apps/cli/index.ts", "--json"];
    expect(await cli([...browzer, "service", "status"])).toMatchObject({ healthy: true });
    expect(await cli([...browzer, "tasks", "list"])).toContainEqual({
      ...s.task,
      currentOrigin: null,
      humanSignIn: false,
    });
    expect(await cli([...browzer, "call", "approval_decide", "{}"], 1)).toEqual({
      error: { code: "invalid_request" },
    });
    if (Bun.which("node")) {
      expect(
        await cli([
          "node",
          "--input-type=module",
          "-e",
          `
      import {connect} from "./packages/sdk/index.ts";
      const c=await connect({name:"node"}); console.log(JSON.stringify(await c.status())); await c.close();
    `,
        ]),
      ).toMatchObject({ healthy: true });
    }
  });
});

test("shutdown records disconnects even when the browser closes immediately", async () => {
  const dir = mkdtempSync("/tmp/browzer-close-");
  try {
    // Isolate an uncaught socket event from the test runner.
    const script = `
      import { Runtime } from "./packages/browser-runtime";
      import { startService } from "./apps/service";
      import { connect } from "./packages/sdk";
      Runtime.launch = async () => ({ onDisconnect() {}, close: async () => {} });
      const service = await startService();
      const client = await connect({ name: "agent" });
      await service.close();
      await client.close();
    `;
    const child = Bun.spawn([process.execPath, "-e", script], {
      env: { ...process.env, BROWZER_SOCKET: `${dir}/browzer.sock` },
    });
    expect(await child.exited).toBe(0);
    const db = openStore(`${dir}/browzer.sqlite`);
    try {
      expect(db.connections.list().map((c) => c.closed)).toEqual([true]);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SIGKILL after dispatch leaves one booking and an unknown outcome on restart", async () => {
  const dir = mkdtempSync("/tmp/browzer-restart-");
  const socketPath = `${dir}/browzer.sock`;
  const controlToken = crypto.randomUUID();
  const site = await startFixtureServer();
  const env = {
    ...process.env,
    TMPDIR: dir,
    BROWZER_SMOKE_DIR: dir,
    BROWZER_TEST_IDENTITY_KEY: "22".repeat(32),
    BROWZER_SOCKET: socketPath,
    BROWZER_CONTROL_TOKEN: controlToken,
  };
  const start = () =>
    Bun.spawn([process.execPath, "apps/service/index.ts"], {
      env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
  // A navigation holds the Playwright click open while the fixture commits and drops its response.
  // The normal /booking button uses async fetch, so its click can finish before the POST arrives.
  const bookUrl = `${site.url}/booking/api/bookings`;
  const slot = "09:00";
  const hold = (await (
    await fetch(`${site.url}/booking/api/hold?drop=1`, {
      method: "POST",
      body: JSON.stringify({ slot }),
    })
  ).json()) as { id: string };
  let submits = 0;
  const release = Promise.withResolvers<void>();
  const form = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (req.method === "GET")
        return new Response('<form method="post"><button data-testid="book">Book</button></form>', {
          headers: { "Content-Type": "text/html" },
        });
      submits++;
      const submission = await fetch(`${bookUrl}?drop=1`, {
        // Bun can replay the POST on a socket reused from the bookings poll.
        keepalive: false,
        method: "POST",
        body: JSON.stringify({ slot, holdId: hold.id }),
      });
      // fetch resolves on headers. Keep the browser navigation pending through SIGKILL,
      // even if the fixture has already dropped the response body.
      await submission.body?.cancel();
      await release.promise;
      return new Response("Done");
    },
  });
  const bookings = async () => (await (await fetch(bookUrl)).json()) as unknown[];
  let child = start();
  const clients: Client[] = [];
  async function ready() {
    for (let i = 0; i < 150 && child.exitCode === null; i++) {
      if (existsSync(socketPath)) {
        try {
          const c = await connect({ name: "crash", socketPath, controlToken });
          clients.push(c);
          return c;
        } catch {
          /* stale socket until restart */
        }
      }
      await Bun.sleep(50);
    }
    throw new Error("Service did not start");
  }
  const gone = () =>
    !Bun.spawnSync(["ps", "-axo", "command="])
      .stdout.toString()
      .split("\n")
      .some((line) => line.includes("--user-data-dir=") && line.includes(dir));
  try {
    const c = await ready();
    const localOrigins = [`http://127.0.0.1:${form.port}`];
    const { id: identityId } = await c.identity_create({
      name: "Crash",
      colour: "red",
      allowedSites: localOrigins,
      allowedAgents: [],
    });
    await saveIdentity(c, identityId, localOrigins[0] as string);
    const draft = await c.identity_create({
      name: "Draft",
      colour: "red",
      allowedSites: localOrigins,
      allowedAgents: [],
    });
    const signin = await c.identity_open({
      identityId: draft.id,
      localOrigins,
      url: localOrigins[0] as string,
    });
    await c.grant_create({
      agentId: c.agentId,
      operation: "identity",
      resources: [identityId],
      expiresAt: Date.now() + 10000,
      reusable: false,
    });
    const { id: sessionId } = await c.session_create({ localOrigins, identityId });
    const { id: other } = await c.session_create();
    const { id: paused } = await c.session_create();
    await c.session_pause({ sessionId: paused });
    const { id: tabId } = await c.tab_create({ sessionId });
    const run = (action: Action) => c.action_run({ tabId, generation: 0, action });
    await run({ kind: "goto", url: `http://127.0.0.1:${form.port}` });
    const snap = (await run({ kind: "snapshot" })) as Observation;
    const ref = snap.elements.find((e) => e.testId === "book")?.ref;
    if (!ref) throw new Error("Missing booking control");
    const click = () => run({ kind: "click", ref });
    await expect(click()).rejects.toMatchObject({ code: "approval_required" });
    const a = await c.approval_request({ sessionId });
    await c.approval_decide({ ...a, decision: "approve_once" });
    const result = click().catch((error) => error);
    await until(async () => (await bookings()).length === 1);
    const clicks = async (client: Client) =>
      (await client.events_list({ taskId: sessionId })).filter((e) => e.kind === "click");
    const dispatched = await clicks(c);
    expect(dispatched.map((e) => e.outcome)).toEqual([undefined, "approval_required", undefined]);
    expect(gone()).toBe(false);
    child.kill("SIGKILL");
    await child.exited;
    release.resolve();
    expect(await result).toMatchObject({ code: "outcome_unknown" });
    await until(gone);
    child = start();
    const recovered = await ready();
    expect(existsSync(`${dir}/profiles/${draft.id}`)).toBe(false);
    expect((await recovered.identity_list()).map((i) => i.id)).toEqual([identityId]);
    expect(await clicks(recovered)).toEqual(dispatched);
    const tasks = await recovered.tasks_list();
    expect(tasks.find((t) => t.id === signin.session.id)).toMatchObject({
      state: "cancelled",
      humanSignIn: true,
    });
    expect(tasks.find((t) => t.id === sessionId)?.humanSignIn).toBe(false);
    expect(tasks.find((t) => t.id === sessionId)?.state).toBe("outcome_unknown");
    expect(tasks.find((t) => t.id === other)?.state).toBe("recovering");
    expect(tasks.find((t) => t.id === paused)?.state).toBe("paused");
    expect((await recovered.events_list({ taskId: paused })).at(-1)?.state).toBe("paused");
    expect(await recovered.session_list()).toEqual([]);
    expect(submits).toBe(1);
    expect(site.bookingAttempts).toBe(1);
    expect((await bookings()).length).toBe(1);
    await recovered.stop_all();
    expect((await recovered.tasks_list()).find((t) => t.id === paused)?.state).toBe("cancelled");
    expect((await recovered.tasks_list()).find((t) => t.id === sessionId)?.state).toBe(
      "outcome_unknown",
    );
    const opened = await recovered.identity_open({
      identityId,
      localOrigins,
      url: localOrigins[0] as string,
    });
    expect(opened.tab.ownership.controller).toBe("human");
    expect(await recovered.service_shutdown()).toBeNull();
    expect(await child.exited).toBe(0);
    expect(existsSync(socketPath)).toBe(false);
    const db = openStore(`${dir}/browzer.sqlite`);
    try {
      expect(db.connections.get(recovered.connectionId)?.closed).toBe(true);
    } finally {
      db.close();
    }
  } finally {
    release.resolve();
    if (child.exitCode === null) child.kill("SIGTERM");
    await child.exited;
    await Promise.all(clients.map((c) => c.close()));
    await form.stop(true);
    await site.close();
    await until(gone);
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("without a configured control token, public status works and human access stays disabled", async () => {
  const dir = mkdtempSync("/tmp/browzer-token-");
  const socketPath = `${dir}/browzer.sock`;
  const service = await startService({ socketPath });
  try {
    const c = await connect({ socketPath, name: "desktop", controlToken: crypto.randomUUID() });
    try {
      expect((await c.status()).healthy).toBe(true);
      await expect(c.tasks_list()).rejects.toMatchObject({ code: "unauthorized" });
      await expect(c.service_shutdown()).rejects.toMatchObject({ code: "unauthorized" });
      await c.stop_all();
    } finally {
      await c.close();
    }
  } finally {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

test("browser exit retires idle sessions and distinguishes finished and in-flight clicks", async () => {
  const dir = mkdtempSync("/tmp/browzer-exit-");
  const options = { socketPath: `${dir}/browzer.sock`, controlToken: crypto.randomUUID() };
  const posted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.method === "POST") {
        posted.resolve();
        await release.promise;
      }
      return new Response(
        `<button data-testid="done" onclick="document.title='Saved'">Submit</button>
         <form method="post"><button data-testid="pending">Submit</button></form>`,
        { headers: { "Content-Type": "text/html" } },
      );
    },
  });
  const launch = Runtime.launch.bind(Runtime);
  let owner!: Runtime;
  const capture = spyOn(Runtime, "launch").mockImplementation(async (scheduler) => {
    owner = await launch(scheduler);
    return owner;
  });
  const service = await startService(options).finally(() => capture.mockRestore());
  const c = await connect({ ...options, name: "worker" });
  const db = openStore(`${dir}/browzer.sqlite`);
  try {
    async function prepare(testId: string) {
      const { id: sessionId } = await c.session_create({ localOrigins: [site.url.origin] });
      const { id: tabId } = await c.tab_create({ sessionId });
      const run = (action: Action) => c.action_run({ tabId, generation: 0, action });
      await run({ kind: "goto", url: site.url.href });
      const snapshot = () => run({ kind: "snapshot" }) as Promise<Observation>;
      const ref = (await snapshot()).elements.find((e) => e.testId === testId)?.ref;
      if (!ref) throw Error("Missing submit control");
      const click = () => run({ kind: "click", ref });
      await expect(click()).rejects.toMatchObject({ code: "approval_required" });
      const approval = await c.approval_request({ sessionId });
      await c.approval_decide({ ...approval, decision: "approve_once" });
      return { sessionId, click, snapshot };
    }
    const { id: empty } = await c.session_create();
    const progress = () => c.task_progress({ taskId: empty, message: "Checking delivery" });
    await progress();
    const done = await prepare("done");
    expect(await done.click()).toBeNull();
    expect((await done.snapshot()).title).toBe("Saved");
    const pending = await prepare("pending");
    const result = pending.click().catch((error) => error.code);
    await posted.promise;
    const parent = Bun.spawnSync(["/bin/ps", "-p", String(owner.pid), "-o", "ppid="]);
    expect(Number(parent.stdout.toString())).toBe(process.pid);
    process.kill(owner.pid, "SIGKILL");
    const reply = await result;
    // Observe the durable list before any operation that refreshes a session's state.
    await until(() => db.tabs.list().length === 0);
    const tasks = await c.tasks_list();
    const state = (id: string) => tasks.find((t) => t.id === id)?.state;
    const actions = db.actions.list();
    const outcome = (id: string) =>
      actions.filter((a) => a.taskId === id && a.request.action.kind === "click").at(-1)?.outcome;
    const late = await progress().catch((error) => error.code);
    expect({
      empty: state(empty),
      idle: state(done.sessionId),
      active: state(pending.sessionId),
      finished: outcome(done.sessionId),
      interrupted: outcome(pending.sessionId),
      reply,
      late,
    }).toMatchObject({
      empty: "failed",
      idle: "failed",
      active: "outcome_unknown",
      finished: "completed",
      interrupted: { code: "outcome_unknown" },
      reply: "outcome_unknown",
      late: "session_not_found",
    });
    expect(await c.session_list()).toEqual([]);
    await c.stop_all();
    await c.service_shutdown();
  } finally {
    release.resolve();
    await c.close();
    await service.close();
    db.close();
    await site.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("one approved click reaches the page once and stays completed across restart", async () => {
  const dir = mkdtempSync("/tmp/browzer-click-");
  const options = { socketPath: `${dir}/browzer.sock`, controlToken: crypto.randomUUID() };
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new Response(
        '<button data-testid="book" onclick="document.querySelector(\'output\').textContent += 1">Book</button><output></output>',
        { headers: { "Content-Type": "text/html" } },
      ),
  });
  let service = await startService(options);
  let c = await connect({ ...options, name: "agent" });
  try {
    const { id: sessionId } = await c.session_create({ localOrigins: [site.url.origin] });
    const { id: tabId } = await c.tab_create({ sessionId });
    const run = (action: Action) => c.action_run({ tabId, generation: 0, action });
    await run({ kind: "goto", url: site.url.href });
    const snap = (await run({ kind: "snapshot" })) as Observation;
    const ref = snap.elements.find((el) => el.testId === "book")?.ref;
    if (!ref) throw new Error("Missing booking control");
    const click = () => run({ kind: "click", ref });
    await expect(click()).rejects.toMatchObject({ code: "approval_required" });
    const approval = await c.approval_request({ sessionId });
    await c.approval_decide({ ...approval, decision: "approve_once" });
    await click();
    expect(await run({ kind: "text" })).toMatch(/Book\s*1$/);
    const clicks = async () =>
      (await c.events_list({ taskId: sessionId })).filter((e) => e.kind === "click");
    const history = await clicks();
    expect(history.map((e) => e.outcome)).toEqual([
      undefined,
      "approval_required",
      undefined,
      "completed",
    ]);
    await c.close();
    await service.close();
    service = await startService(options);
    c = await connect({ ...options, name: "restarted" });
    expect(await clicks()).toEqual(history);
    expect(await c.session_list()).toEqual([]);
  } finally {
    await c.close();
    await service.close();
    await site.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
