import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { Scheduler } from "@browzer/core";
import { type Action, operations, rpcError } from "@browzer/protocol";
import { createHost, Fault } from "../../apps/service/tasks";
import { openStore } from "../storage";
import { type HostedClickScope, type HostedDriver, Runtime } from ".";
import type { ClickFacts, PageDriver, PageEvent } from "./driver";
import { formatReview } from "./isolated";

const agent = { id: crypto.randomUUID() };
const ctx = { principal: { agent, human: false }, signal: new AbortController().signal };
const other = { ...ctx, principal: { agent: { id: "other" }, human: false } };
const origin = "https://1.1.1.1";
const goto = (url = `${origin}/private-path?secret-query`): Action => ({ kind: "goto", url });
const shared = { mode: "shared" } as const;
const permission = { code: "permission_denied" };
let host: Awaited<ReturnType<typeof createHost>>, store: ReturnType<typeof openStore>;
const work: Promise<void>[] = [];
afterEach(async () => {
  await Promise.all(work.splice(0));
  await host?.shutdown();
  store?.close();
});
async function setup(available = true, ms = 60000, child?: { popup?: string }) {
  const events: unknown[] = [],
    loads: Action[] = [],
    allowed: string[] = [];
  let latest!: Partial<PageDriver>;
  let send!: (event: PageEvent) => void;
  const execute = mock(() => {});
  const close = mock(async () => {});
  const submit = { submits: true, method: "post", name: "Send" };
  const facts = { ...submit, site: origin, url: origin, destination: origin } as ClickFacts;
  const driver: HostedDriver = {
    available,
    async session(_, _lost, _signal, _viewport, share) {
      return {
        async allowOrigin(site: string) {
          if (!share || site.endsWith(":9999")) throw Error("no acknowledgement");
          allowed.push(site);
        },
        close,
        async stopDiagnostics() {},
        async openPage(receive) {
          send = receive;
          const page: Partial<PageDriver> = {
            async execute(_, action) {
              execute();
              if (action.kind === "goto") loads.push(action);
              return action.kind === "text" ? "sibling" : undefined;
            },
            inspectClick: async () => facts,
            async activate(_, _ref, _expected, before, scope?: HostedClickScope) {
              before?.();
              if (scope && child?.popup) scope.popup = child.popup;
              return null;
            },
            async setControl() {},
          };
          latest = page;
          return page as PageDriver;
        },
      };
    },
  };
  store = openStore(":memory:");
  store.agents.create(agent);
  const scheduler = new Scheduler();
  const runtime = {
    onDisconnect() {},
    async close() {},
    session: Runtime.createSession.bind(Runtime, scheduler, driver),
  } as unknown as Runtime;
  const launch = spyOn(Runtime, "start").mockResolvedValue(runtime);
  host = await createHost(
    store,
    "",
    ms,
    (e) => events.push(e),
    () => 1,
    (p) => work.push(p),
    scheduler,
    { get: async () => null, set: async () => {} },
    driver,
  ).finally(() => launch.mockRestore());
  const h = host.handlers;
  const create = () => h.session_create(shared, ctx);
  async function page(sessionId = "") {
    sessionId ||= (await create()).id;
    const { id: tabId } = await h.tab_create({ sessionId }, ctx);
    const run = (action = goto(), generation = 0) =>
      h.action_run({ tabId, generation, action }, ctx);
    const ask = async (action = goto(), generation = 0) => {
      await expect(run(action, generation)).rejects.toMatchObject({ code: "approval_required" });
      return h.approval_request({ sessionId }, ctx);
    };
    const receive = send;
    const navigate = (origin: string) => receive({ type: "navigation", origin });
    return { sessionId, tabId, run, ask, driver: latest, navigate };
  }
  const approve = (id: { approvalId: string }) =>
    h.approval_decide({ ...id, decision: "approve_once" });
  const blocked = (target = origin) => send({ type: "siteBlocked", origin: target });
  return { h, create, page, facts, approve, loads, allowed, events, blocked, execute, close };
}

test("tab details require current site access and a matching main frame", async () => {
  const { h, page, approve } = await setup();
  const { sessionId, ask, run, tabId, driver, navigate } = await page();
  const list = async () =>
    operations.tab_list.output.parse(await h.tab_list({ sessionId, details: true }, ctx));
  const before = await list();
  expect(before.map((t) => t.id)).toEqual([tabId]); // Legacy driver.
  const data = { url: `${origin}/order`, title: "Order" };
  const read = mock(async () => data);
  driver.metadata = read;
  navigate(origin);
  expect(await list()).toEqual(before);
  expect(read).not.toHaveBeenCalled();
  await approve(await ask());
  await run();
  expect(await list()).toMatchObject([{ id: tabId, ...data }]);
  const owner = { ...ctx, principal: { agent, human: true } };
  h.session_pause({ sessionId }, owner);
  expect(await list()).toEqual(before);
  h.session_resume({ sessionId }, owner);
  data.url = `${origin}:8443/other`;
  expect(await list()).toEqual(before);
  await expect(h.tab_list({ sessionId }, other)).rejects.toMatchObject({
    code: "session_not_found",
  });
});

test("tab details recheck ownership after all reads, including takeover and handback", async () => {
  const { h, page } = await setup();
  const local = "http://127.0.0.1:8000";
  const { id: sessionId } = await h.session_create(
    { engine: "hosted", localOrigins: [local] },
    ctx,
  );
  const { tabId, run, driver, navigate } = await page(sessionId);
  const list = () => h.tab_list({ sessionId, details: true }, ctx);
  const data = { url: `${local}/order`, title: "Order" };
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<typeof data>();
  driver.metadata = mock(async () => {
    started.resolve();
    return pending.promise;
  });
  navigate("http://127.0.0.1:8001");
  const browser = host.browserFor(tabId);
  expect(await list()).toEqual(browser.tabs);
  expect(driver.metadata).not.toHaveBeenCalled();
  navigate(local);
  const reading = list();
  await started.promise;
  const { generation } = await h.takeover({ tabId });
  pending.resolve(data);
  expect(await reading).toEqual(browser.tabs);
  expect(await list()).toEqual(browser.tabs);
  await h.handback({ tabId, generation });
  expect(await list()).toEqual(browser.tabs);
  await run({ kind: "snapshot" }, generation + 1);
  expect(await list()).toMatchObject([{ id: tabId, ...data }]);

  const second = await page(sessionId);
  second.navigate(local);
  const sibling = Promise.withResolvers<typeof data>();
  const slow = Promise.withResolvers<void>();
  second.driver.metadata = mock(() => {
    slow.resolve();
    return sibling.promise;
  });
  expect(await h.tab_list({ sessionId }, ctx)).toEqual(browser.tabs);
  expect(second.driver.metadata).not.toHaveBeenCalled();
  const start = performance.now();
  const both = list();
  await slow.promise;
  await Bun.sleep(0);
  const again = await h.takeover({ tabId });
  const back = await h.handback({ tabId, generation: again.generation });
  await run({ kind: "snapshot" }, back.generation);
  expect(await both).toEqual(browser.tabs);
  expect(performance.now() - start).toBeLessThan(2000);
  expect(await list()).toMatchObject([{ id: tabId, ...data }, { id: second.tabId }]);
  sibling.resolve(data);
});

test("a sibling takeover or agent pause suspends all tab details until reads resume", async () => {
  const { h, page } = await setup();
  const local = "http://127.0.0.1:8000";
  const { id: sessionId } = await h.session_create(
    { engine: "hosted", localOrigins: [local] },
    ctx,
  );
  const first = await page(sessionId);
  const second = await page(sessionId);
  const browser = host.browserFor(first.tabId);
  const list = () => h.tab_list({ sessionId, details: true }, ctx);
  const data = { url: `${local}/account`, title: "Account" };
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<typeof data>();
  first.navigate(local);
  second.navigate(local);
  first.driver.metadata = async () => data;
  second.driver.metadata = mock(() => {
    started.resolve();
    return pending.promise;
  });
  const reading = list();
  await started.promise;
  const tabId = first.tabId;
  const { generation } = await h.takeover({ tabId });
  pending.resolve(data);
  expect(await reading).toEqual(browser.tabs);
  expect(await list()).toEqual(browser.tabs);
  await h.handback({ tabId, generation });
  h.session_pause({ sessionId }, ctx);
  expect(await list()).toEqual(browser.tabs);
  expect(second.driver.metadata).toHaveBeenCalledTimes(1);
  h.session_resume({ sessionId }, ctx);
  await first.run({ kind: "snapshot" }, generation + 1);
  expect(await list()).toMatchObject([data, data]);
});

test("shared clicks open approved HTTPS sites only and report the blocked origin without retrying a click", async () => {
  const child = { popup: "" };
  const { h, page, facts, approve, loads } = await setup(true, 60000, child);
  const { sessionId, run, ask } = await page();
  const tabs = () => h.tab_list({ sessionId }, ctx);
  Object.assign(facts, { submits: false, method: "", name: "More" });
  await approve(await ask());
  await run();
  const click = { kind: "click", ref: "more" } as const;
  child.popup = `${origin}:8443/report?private`;
  expect(await run(click)).toMatchObject({ blockedOrigin: `${origin}:8443` });
  expect(await tabs()).toHaveLength(1);
  child.popup = "http://1.1.1.1/report";
  expect(await run(click)).toBeNull();
  expect(await tabs()).toHaveLength(1);
  child.popup = `${origin}/report`;
  await run({ kind: "submit", ref: "more" });
  expect(await tabs()).toHaveLength(1);
  await run(click);
  expect(await tabs()).toHaveLength(2);
  expect(loads).toEqual([goto(), goto(child.popup)]);
});

test("shared requires the owner's hosted engine", async () => {
  const { h, create } = await setup(false);
  for (const options of [
    { engine: "headless" as const },
    { profile: "saved" },
    { identityId: "saved" },
    { identity: "saved" },
    { dialogs: "accept" as const },
    { localOrigins: ["http://localhost"] },
  ])
    await expect(h.session_create({ ...shared, ...options }, ctx)).rejects.toMatchObject({
      code: "invalid_request",
    });
  await expect(create()).rejects.toMatchObject({
    code: "mode_unavailable",
    details: { message: "Open Browzer to use your sign-ins, then try again." },
  });
  expect(store.tasks.list()).toEqual([]);
  const headless = Object.create(Runtime.prototype);
  const open = Runtime.createSession(new Scheduler(), headless, agent, { shared: true });
  await expect(open).rejects.toMatchObject({ code: "invalid_request" });
});
test("only the assigned agent can request access, only origins enter history", async () => {
  const { h, page, approve, blocked, loads, allowed, events } = await setup();
  const { sessionId, tabId, run, ask } = await page();
  blocked();
  const sibling = await page(sessionId);
  await expect(h.action_run({ tabId, generation: 0, action: goto() }, other)).rejects.toMatchObject(
    { code: "tab_not_found" },
  );
  await expect(run(goto("http://1.1.1.1"))).rejects.toMatchObject(permission);
  const id = await ask();
  expect(operations.approvals_list.output.parse(h.approvals_list())[0]?.review).toMatchObject({
    taskId: sessionId,
    agentId: agent.id,
    operation: "site_access",
    destination: origin,
    grantableOrigin: null,
    request: { tabId, generation: 0 },
  });
  await expect(h.approval_status(id, other)).rejects.toMatchObject(permission);
  expect(await sibling.run({ kind: "text" })).toBe("sibling");
  expect([loads, allowed]).toEqual([[], []]);
  const approval = approve(id);
  await expect(approve(id)).rejects.toMatchObject({ code: "denied" });
  await approval;
  expect((await h.approval_status(id, ctx))?.status).toBe("approved");
  expect(allowed).toEqual([origin]);
  await expect(sibling.run()).rejects.toMatchObject(permission);
  await expect(run(goto(`${origin}/changed`))).rejects.toMatchObject(permission);
  await run();
  await sibling.run(goto(`${origin}/next`));
  expect(loads).toEqual([goto(), goto(`${origin}/next`)]);
  await ask(goto(`${origin}:8443`));
  const rows = [store.actions.list(), store.approvals.list(), store.events.list(sessionId), events];
  expect(JSON.stringify(rows)).not.toMatch(/private-path|secret-query/);
});
test("only the owner lists approved shared origins, in order, without creating grants", async () => {
  const { h, page, approve } = await setup();
  const { sessionId, ask, run } = await page();
  const owner = { ...ctx, principal: { ...ctx.principal, human: true } };
  const list = () => operations.session_list.output.parse(h.session_list({}, owner));
  expect(list()).toMatchObject([{ mode: "shared", allowedOrigins: [] }]);
  const before = h.grants_list().length;
  const sites = [`${origin}:8443`, origin];
  for (const site of sites) {
    const action = goto(site);
    await approve(await ask(action));
    await run(action);
  }
  expect(h.grants_list()).toHaveLength(before);
  expect(list()[0]?.allowedOrigins).toEqual(sites);
  expect(
    operations.session_list.output.safeParse([{ ...list()[0], extra: true }]).success,
  ).toBeFalse();
  expect(h.session_list({}, ctx)[0]).not.toHaveProperty("allowedOrigins");
  expect(h.session_status({ sessionId }, ctx)).not.toHaveProperty("allowedOrigins");
  expect(h.session_list({}, other)).toEqual([]);
  expect(() => h.session_status({ sessionId }, other)).toThrow("session_not_found");
  for (const invalid of [
    "http://store.test",
    "https://store.test/path",
    "https://store.test:443",
  ]) {
    expect(
      operations.session_list.output.safeParse([{ ...list()[0], allowedOrigins: [invalid] }])
        .success,
    ).toBeFalse();
  }
  await h.stop_task({ taskId: sessionId });
  expect(list()).toEqual([]);
});

test.each([true, false])("site denial is session-local, explicit=%s", async (explicit) => {
  const { h, page } = await setup(true, explicit ? 60000 : 100);
  const { ask, run, sessionId } = await page();
  const id = await ask();
  host.pause(agent);
  if (explicit) await h.approval_decide({ ...id, decision: "reject" });
  else await Bun.sleep(110);
  expect((await h.approval_status(id, ctx))?.status).toBe("denied");
  h.session_resume({ sessionId }, ctx);
  await expect(run()).rejects.toMatchObject(permission);
  await (await page()).ask();
});
test("pause, control transfer and stop cancel without deciding", async () => {
  const { h, page } = await setup();
  const { ask, run, tabId, sessionId } = await page();
  const pending = await ask();
  h.session_pause({ sessionId }, ctx);
  h.session_resume({ sessionId }, ctx);
  expect(await ask()).not.toEqual(pending);
  const { generation } = await h.takeover({ tabId });
  await h.handback({ tabId, generation });
  await run({ kind: "snapshot" }, 2);
  await ask(goto(), 2);
  await h.emergency_stop();
  h.emergency_resume();
  await (await page()).ask();
});
test("shared submits require site then action approval even with a working private grant", async () => {
  const { h, page, facts, approve } = await setup();
  const privateTab = await page((await h.session_create({ engine: "hosted" }, ctx)).id);
  h.grant_create({
    agentId: agent.id,
    operation: "submit",
    resources: [origin],
    expiresAt: Date.now() + 60000,
    reusable: true,
  });
  const click = { kind: "click", ref: "send" } as const;
  await privateTab.run();
  await privateTab.run(click);
  const lookup = spyOn(store.grants, "lookup");
  const { ask, run, sessionId } = await page();
  const sibling = await page(sessionId);
  facts.destination = `${origin}:8443`;
  await approve(await ask(click));
  const id = await ask(click);
  host.pause(agent);
  h.session_resume({ sessionId }, ctx);
  expect(h.approvals_list()[0]?.review.operation).toBe("submit");
  await approve(id);
  await expect(sibling.run()).rejects.toMatchObject({ code: "approval_required" });
  await run(click);
  facts.destination = origin;
  await ask(click);
  const review = h.approvals_list()[0]?.review;
  expect(review).toMatchObject({ operation: "submit", grantableOrigin: null });
  expect(lookup).not.toHaveBeenCalled();
});
test("only shared sessions review account links and buttons as submits", async () => {
  const { h, page, facts, approve, events } = await setup();
  const profile = crypto.randomUUID();
  store.identities.create({
    id: profile,
    name: "Work",
    colour: "blue",
    allowedSites: [origin],
    allowedAgents: [agent.id],
    lastUsed: null,
    provisional: false,
    profileDir: profile,
  });
  h.grant_create({
    agentId: agent.id,
    operation: "identity",
    resources: [profile],
    expiresAt: Date.now() + 60000,
    reusable: true,
  });
  const privateTab = await page((await h.session_create({ mode: "private" }, ctx)).id);
  const profileTab = await page((await h.session_create({ mode: "profile", profile }, ctx)).id);
  const { ask, run, sessionId } = await page();
  await approve(await ask());
  await run();
  const stage = spyOn(store.verifications, "stage");
  const click = { kind: "click", ref: "menu" } as const;
  const control = {
    url: origin,
    destination: origin,
    testId: null,
    area: false,
    summary: "",
    payload: "",
    ambiguous: false,
    submits: false,
    implicitWrite: false,
    method: "",
    payment: false,
    password: false,
  };
  for (const name of [
    "Sign out",
    "Sign off",
    "Log out",
    "Logout",
    "Log off",
    "Signout",
    "Switch account",
    "Switch accounts",
    "Change account",
    "Use another account",
    "Add another account",
    "Sign out of all accounts",
  ]) {
    for (const link of [false, true]) {
      Object.assign(
        facts,
        formatReview({ ...control, link }, name, [], () => "digest"),
      );
      await privateTab.run(click);
      await profileTab.run(click);
      const id = await ask(click);
      const cards = operations.approvals_list.output.parse(h.approvals_list());
      expect(cards[0]?.review).toMatchObject({
        operation: "submit",
        actionLabel: name,
        grantableOrigin: null,
      });
      await approve(id);
      await run(click);
      expect(stage).toHaveBeenLastCalledWith(expect.any(String), {
        site: origin,
        operation: "submit",
        description: name,
      });
    }
  }
  expect(stage).toHaveBeenCalledTimes(24);
  const rows = [store.approvals.list(), store.actions.list(), store.events.list(sessionId), events];
  expect(JSON.stringify(rows)).not.toContain('"operation":"account"');
});
test("lost origin acknowledgement closes shared session", async () => {
  const { page, approve, close } = await setup();
  const id = await (await page()).ask(goto(`${origin}:9999`));
  await expect(approve(id)).rejects.toThrow();
  expect(close).toHaveBeenCalled();
});
test("an acknowledgement after cancellation cannot restore access", async () => {
  const { page, h, approve, close } = await setup();
  const { ask, sessionId } = await page();
  const approval = approve(await ask());
  h.session_pause({ sessionId }, ctx);
  await expect(approval).rejects.toMatchObject({ code: "closed" });
  expect(close).toHaveBeenCalled();
});

test("disconnect preserves the site decision and exact retry, even during a sibling read", async () => {
  const { h, page, approve, loads } = await setup();
  const { ask, run, sessionId } = await page();
  const sibling = await page(sessionId);
  const id = await ask();
  const read = sibling.run({ kind: "text" }).catch(() => {});
  host.pause(agent);
  await read;
  expect((await h.approval_status(id, ctx))?.status).toBe("pending");
  await approve(id);
  expect((await h.approval_status(id, ctx))?.status).toBe("approved");
  h.session_resume({ sessionId }, ctx);
  await run();
  expect(loads).toEqual([goto()]);
});

test.each(["private", "shared"] as const)("blocked frame and redirect in %s", async (mode) => {
  const { h, page, approve, execute, blocked } = await setup();
  const { id: sessionId } = await h.session_create({ engine: "hosted", mode }, ctx);
  const { ask, run } = await page(sessionId);
  if (mode === "shared") await approve(await ask());
  const blockedOrigin = `${origin}:8443`;
  const report = () => blocked(`${blockedOrigin}/secret?query#fragment`);
  const tabs = async () => operations.tab_list.output.parse(await h.tab_list({ sessionId }, ctx));
  const before = await tabs();
  execute.mockImplementationOnce(report);
  const result = operations.action_run.output.parse(await run());
  const details = mode === "shared" ? { blockedOrigin } : {};
  expect(JSON.stringify(result)).toBe(
    mode === "shared" ? JSON.stringify({ actionResult: null, blockedOrigin }) : "null",
  );
  expect(h.approvals_list()).toEqual([]);
  execute.mockImplementationOnce(() => {
    report();
    throw new Fault("outcome_unknown");
  });
  const failure = await run().catch((e: Fault) => rpcError.parse({ code: e.code, ...e.details }));
  expect(failure).toEqual({ code: "outcome_unknown", ...details });
  expect(JSON.stringify(await tabs())).toBe(JSON.stringify([{ ...before[0], ...details }]));
  expect(await run({ kind: "text" })).toBe("sibling");
  expect(await tabs()).toEqual(before);
  if (mode === "shared") await ask(goto(blockedOrigin));
});
