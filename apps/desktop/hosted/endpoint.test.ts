import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { AgentSession, type HostedClickScope } from "../../../packages/browser-runtime";
import type { Session } from "electron";
import type { PageDriver, PageEvent } from "../../../packages/browser-runtime/driver";
import { Refusal, Scheduler } from "../../../packages/core";
import { driverClient } from "../driver-client";
import { fromDesktop, fromService, pipeReader } from "../driver-pipe";
import type { HostedPageDriver } from "./driver";
import { driverEndpoint } from "./endpoint";

const fail = () => {
  throw Error("broken pipe");
};

test("local diagnostics see the original exception without changing a byte on the pipe", async () => {
  const error = Error("private detail");
  const seen: unknown[] = [];
  const observe = (cause: unknown, op: string) => {
    seen.push(cause, op);
    throw Error("observer failed");
  };
  for (const callback of [undefined, observe]) {
    const output = new PassThrough();
    const create = () => { throw error; };
    const endpoint = driverEndpoint(output, fail, create, undefined, callback);
    endpoint.receive({ v: 1, op: "openSession", id: "open", sessionId: "s", options: {} });
    await Promise.resolve();
    expect(output.read().toString()).toBe(
      '{"v":1,"id":"open","dispatched":false,"error":"action_failed"}\n',
    );
    expect(seen).toHaveLength(callback ? 2 : 0);
    await endpoint.close();
  }
  expect(seen[0]).toBe(error);
  expect(seen[1]).toBe("openSession");
});

async function pipe(create: Parameters<typeof driverEndpoint>[2], owner?: Session) {
  const requests = new PassThrough(),
    replies = new PassThrough();
  const client = driverClient(requests);
  const endpoint = driverEndpoint(replies, fail, create, owner);
  requests.on(
    "data",
    pipeReader(fromService, () => {}, endpoint.receive, fail),
  );
  replies.on(
    "data",
    pipeReader(fromDesktop, () => {}, client.receive, fail),
  );
  requests.write("ready\n");
  replies.write("token\n");
  return { session: await client.session([], fail), client, endpoint };
}

test("only a service advertising file origins receives the extended chooser event", async () => {
  for (const sessionId of ["metadata:legacy", "metadata:files:current"]) {
    const output = new PassThrough();
    let emit: (event: PageEvent) => void = fail;
    const endpoint = driverEndpoint(output, fail, () => ({
      async openPage(receive) {
        emit = receive;
        return {} as PageDriver;
      },
      async close() {},
      async stopDiagnostics() {},
    }));
    try {
      const line = () =>
        new Promise<Record<string, unknown>>((resolve) =>
          output.once("data", (data) => resolve(JSON.parse(data.toString()))),
        );
      const opened = line();
      endpoint.receive({ v: 1, op: "openSession", id: "open", sessionId, options: {} });
      expect(await opened).toMatchObject({ result: "metadata" });
      const ready = line();
      endpoint.receive({
        v: 1,
        op: "openPage",
        id: "page",
        sessionId,
        pageId: "one",
        generation: 0,
      });
      expect(await ready).toMatchObject({ result: null });
      const sent = line();
      const fileOrigin = "https://docs.example";
      emit({ type: "chooser", request: { id: "f", multiple: false, extensions: [], fileOrigin } });
      const event = await sent;
      expect(event.event).toBe("chooser");
      expect(event.fileOrigin).toBe(sessionId.endsWith("current") ? fileOrigin : undefined);
    } finally {
      await endpoint.close();
    }
  }
});

test("the pipe forwards viewport dimensions only for the session that requested them", async () => {
  const sizes: unknown[] = [];
  const { client, endpoint } = await pipe((_, options) => {
    sizes.push(options.viewport);
    return {
      async openPage() {
        throw Error("not needed");
      },
      async close() {},
      async stopDiagnostics() {},
    };
  });
  try {
    const viewport = { width: 1024, height: 768 };
    await client.session([], fail, undefined, viewport);
    expect(sizes).toEqual([undefined, viewport]);
  } finally {
    await endpoint.close();
  }
});

test("only a terminal event during open prevents page registration", async () => {
  let lost = false;
  const { session, endpoint } = await pipe(() => ({
    async openPage(receive) {
      receive({ type: "navigation", origin: "null" });
      if (lost) receive({ type: "lost" });
      return {} as PageDriver;
    },
    async close() {},
    async stopDiagnostics() {},
  }));
  try {
    await session.openPage(() => {});
    lost = true;
    await expect(session.openPage(() => {})).rejects.toMatchObject(cancelled);
  } finally {
    await endpoint.close();
  }
});

test("parallel pages serialize locally and cancellation and control overtake queued input", async () => {
  const held = Promise.withResolvers<void>();
  let hits = 0,
    started = 0,
    closed = 0;
  const { session, endpoint } = await pipe(() => ({
    async openPage(_receive, effect) {
      return {
        async activate(_generation: number, ref: string) {
          started++;
          if (ref === "early") await held.promise;
          effect?.();
          hits++;
          return null;
        },
        async setControl() {},
        async execute(_generation: number, action: { kind: string }) {
          return action.kind === "text" ? "ok" : undefined;
        },
      } as unknown as PageDriver;
    },
    async close() {
      closed++;
    },
    async stopDiagnostics() {},
  }));
  const a = await session.openPage(() => {}),
    b = await session.openPage(() => {});
  expect(await b.execute(0, { kind: "back" })).toBeUndefined();
  const early = a.activate(0, "early");
  const queued = a.activate(0, "queued");
  expect(await b.execute(0, { kind: "text" })).toBe("ok");
  expect(started).toBe(1);
  session.cancelEffects?.();
  const stale = a.activate(0, "stale");
  const control = a.setControl(1, false);
  held.resolve();
  for (const call of [early, queued])
    await expect(call).rejects.toMatchObject({ dispatched: false, code: "cancelled" });
  await expect(stale).rejects.toMatchObject({ dispatched: false, code: "stale_snapshot" });
  await control;
  expect(hits).toBe(0);
  expect(await a.activate(1, "current")).toBeNull();
  expect(hits).toBe(1);
  await session.close();
  await endpoint.close();
  expect(closed).toBe(1);
});

for (const reason of ["cancel", "generation"]) {
  test(`a refused activation consumes only its page's inspected target on ${reason}`, async () => {
    const { session, endpoint } = await pipe(() => ({
      async openPage(_, effect) {
        let retained = true;
        return {
          discardClick() {
            retained = false;
          },
          async activate() {
            if (!retained) throw new Refusal("stale", "Observe again");
            effect?.();
            return null;
          },
        } as unknown as PageDriver;
      },
      async close() {},
      async stopDiagnostics() {},
    }));
    try {
      const a = await session.openPage(() => {});
      const b = await session.openPage(() => {});
      const attempt = a.activate(reason === "cancel" ? 0 : 1, "keep");
      if (reason === "cancel") session.cancelEffects?.();
      await expect(attempt).rejects.toMatchObject({
        code: reason === "cancel" ? "cancelled" : "stale_snapshot",
        dispatched: false,
      });
      expect(await b.activate(0, "keep")).toBeNull();
      await expect(a.activate(0, "keep")).rejects.toMatchObject({
        code: "stale_snapshot",
        dispatched: false,
      });
    } finally {
      await endpoint.close();
    }
  });
}

const agent = { id: "a" };
let current: AgentSession;
afterEach(async () => current?.close());

for (const outcome of [
  "ordinary", "blocked", "approved", "pressure", "full", "changed", "failed",
  "cancelled", "threw", "ordinary error", "assigned", "shared site pending", "shared site allowed",
  "loading cancel", "loading takeover", "loading stop", "loading success",
]) {
  test(`hosted popup admission after activation: ${outcome}`, async () => {
    const scheduler = new Scheduler({ pages: outcome === "full" ? 1 : 2 }, () =>
      outcome === "pressure" ? 2 : 0,
    );
    const shared = outcome.startsWith("shared");
    const site = "https://127.0.0.1:8181";
    const destination = shared ? "https://127.0.0.1:9191" : site;
    const seen: string[] = [];
    const url = outcome === "blocked" ? "http://127.0.0.1:9191/private" : `${destination}/approved`;
    const activation = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const loading = Promise.withResolvers<void>();
    const finishLoad = Promise.withResolvers<void>();
    const held = outcome.startsWith("loading");
    let native: { id: string; check(): void } | undefined;
    const available = () => {
      const release = scheduler.pages.tryAcquire();
      release?.();
      return !!release;
    };
    const { session, client, endpoint } = await pipe(() => ({
      async allowOrigin(origin) { expect(origin).toBe(destination); },
      async discardPopup(id: string) {
        seen.push(id === native?.id ? "discard" : "wrong-id");
      },
      async openPage(receive, effect, _signal, popup?: string) {
        if (popup && popup !== native?.id) throw Error("Claimed the wrong child");
        if (popup) seen.push(available() ? "unreserved" : "claim");
        const driver: Partial<HostedPageDriver> = {
          async execute(_generation, action) {
            if (action.kind === "snapshot")
              return { id: "view", url: site, title: "", text: "", elements: [], truncated: false };
            if (action.kind !== "goto") throw Error("Expected navigation");
            seen.push(`${action.kind} ${action.url}`);
            if (outcome === "failed") throw new Refusal("denied", "No");
            effect?.();
            if (held) {
              loading.resolve();
              await finishLoad.promise;
            }
            return undefined;
          },
          async close() {
            seen.push("close");
            receive({ type: "closed" });
          },
          async setControl() {},
          async inspectClick() {
            return {
              url: site,
              site,
              name: "Continue",
              nameConsequence: null,
              destination: site,
              details: "continue",
              testId: null,
              method: "",
              ambiguous: false,
              link: false,
              submits: false,
              password: false,
              payment: false,
              implicitWrite: false,
            };
          },
          async activate(_g, _ref, _expected, _before, scope) {
            effect?.();
            seen.push(available() ? "spare" : "full");
            native = scope?.native;
            if (scope && !outcome.startsWith("ordinary")) scope.popup = url;
            activation.resolve();
            await release.promise;
            if (outcome === "threw" || outcome === "ordinary error") throw Error("lost activation");
            return null;
          },
        };
        return driver as PageDriver;
      },
      async stopDiagnostics() {},
      async close() {},
    }), shared ? {} as Session : undefined);
    const driver = shared ? await client.session([], fail, undefined, undefined, true) : session;
    current = new AgentSession(
      () => driver,
      fail,
      agent,
      scheduler,
      async (url) => url.origin === site || url.origin === destination,
      { classifyClick: () => "browse", shared },
      mkdtempSync(join(tmpdir(), "browzer-remote-")),
      0,
      async () => {},
    );
    try {
      const tabId = await current.open();
      const notifications: unknown[] = [];
      current.onTabsChanged(() => notifications.push(current.tabs));
      const stop = new AbortController();
      const controller = outcome === "assigned" ? { id: "assigned" } : agent;
      const generation = controller === agent ? 0 : current.transfer(tabId, controller);
      if (generation)
        await current.run(controller, { tabId, generation, action: { kind: "snapshot" } });
      const request = { tabId, generation, action: { kind: "click", ref: "r" } } as const;
      if (outcome === "shared site allowed") {
        expect(() => current.reviewSite(request, new URL(url))).toThrow();
        const review = current.pending;
        if (review?.operation !== "site_access") throw Error("Missing site review");
        await current.approveSite(review);
      }
      const click = current.run(controller, request, stop.signal);
      await activation.promise;
      expect(native?.check).not.toThrow();
      expect(current.tabs).toHaveLength(1);
      expect(seen).toEqual([outcome === "full" ? "full" : "spare"]);
      if (outcome === "changed") current.transfer(tabId, "human");
      if (outcome === "cancelled") stop.abort();
      if (outcome === "changed" || outcome === "cancelled") {
        await Bun.sleep(0);
        expect(native?.check).toThrow();
      }
      release.resolve();
      if (held) {
        await loading.promise;
        expect(current.tabs).toHaveLength(1);
        expect(available()).toBeFalse();
        expect(notifications).toEqual([]);
        if (outcome === "loading cancel") stop.abort();
        if (outcome === "loading takeover") current.transfer(tabId, "human");
        if (outcome === "loading stop") void current.close();
        if (outcome === "loading success") {
          await Bun.sleep(20);
          expect(Bun.peek.status(click)).toBe("pending");
          finishLoad.resolve();
        }
        expect(await Promise.race([click.then(() => "settled"), Bun.sleep(350)])).toBe("settled");
        if (outcome !== "loading success") {
          expect(seen).toEqual(["spare", "claim", `goto ${url}`, "close"]);
          expect(available()).toBeTrue();
          if (outcome === "loading stop") {
            await current.close();
            expect(current.tabs).toHaveLength(0);
            expect(notifications).toEqual([[]]); // Only the opener closed.
            return;
          }
          expect(current.tabs).toHaveLength(1);
          expect(notifications).toEqual([]);
          expect(current.state).toBe("running");
          return;
        }
      }
      if (outcome === "threw" || outcome === "ordinary error")
        await expect(click).rejects.toMatchObject({ code: "outcome_unknown" });
      else await click;
      const admitted = ["approved", "assigned", "shared site allowed", "loading success"].includes(outcome);
      expect(current.tabs[0]?.blockedOrigin).toBe(outcome === "shared site pending" ? destination : undefined);
      if (admitted) expect(current.tabs[1]?.ownership).toMatchObject({ controller, generation: 0 });
      expect(notifications).toHaveLength(admitted ? 1 : 0);
      const attempt = ["claim", `goto ${url}`];
      const after = outcome.startsWith("ordinary") ? [] : admitted ? attempt
        : outcome === "failed" ? [...attempt, "close"] : ["discard"];
      expect(seen.slice(1)).toEqual(after);
      expect(available()).toBe(!admitted && outcome !== "full");
      expect(current.state).toBe(outcome === "full" ? "paused" : "running");
      expect(current.tabs).toHaveLength(admitted ? 2 : 1);
    } finally {
      finishLoad.resolve();
      await current.close();
      await endpoint.close();
    }
    expect(scheduler.pages.occupied).toBeFalse();
  });
}

for (const kind of ["ordinary", "published popup"]) {
  test(`mid-load cancel preserves ${kind} during goto`, async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let closes = 0;
    const { session, endpoint } = await pipe(() => ({
      async openPage(_receive, effect) {
        return {
          async execute(_generation, action) {
            if (action.kind === "text") return "";
            effect?.();
            if (action.kind === "goto" && action.url.endsWith("/login")) return;
            started.resolve();
            await finish.promise;
          },
          async activate(_generation, _ref, _expected, _before, scope) {
            effect?.();
            if (scope) scope.popup = "https://127.0.0.1:8181/login";
            return null;
          },
          async close() { closes++; },
        } as HostedPageDriver;
      },
      async close() {},
      async stopDiagnostics() {},
    }));
    try {
      const opener = await session.openPage(() => {});
      const stop = new AbortController();
      const action = { kind: "goto", url: "https://127.0.0.1:8181/account" } as const;
      let page = opener;
      if (kind === "published popup") {
        const scope: HostedClickScope = {
          signal: stop.signal, check() {}, defer() {},
        };
        await opener.activate(0, "r", undefined, undefined, scope);
        if (!scope.openPopup) throw Error("No popup");
        page = await scope.openPopup(() => {});
        expect(await Promise.race([page.execute(0, { kind: "text" }), Bun.sleep(350)])).toBe("");
        await page.execute(0, { kind: "goto", url: "https://127.0.0.1:8181/login" });
      }
      const load = page.execute(0, action, undefined, undefined, stop.signal);
      await started.promise;
      stop.abort();
      await Bun.sleep(0);
      expect(closes).toBe(0);
      expect(Bun.peek.status(load)).toBe("pending");
      finish.resolve();
      await load;
    } finally {
      finish.resolve();
      await endpoint.close();
    }
  });
}

async function remote() {
  const held = Promise.withResolvers<void>();
  const both = Promise.withResolvers<void>();
  const first = Promise.withResolvers<void>();
  const effects: number[] = [];
  const reads: number[] = [];
  let pending = 0;
  const { session } = await pipe(() => ({
    async openPage(_, effect) {
      return {
        async setControl() {},
        async execute(generation: number, action: { kind: string; y: number }) {
          if (action.kind === "snapshot") {
            reads.push(generation);
            return {
              id: "view",
              url: "http://localhost",
              title: "",
              text: "",
              elements: [],
              truncated: false,
            };
          }
          if (++pending === 1) first.resolve();
          else both.resolve();
          await held.promise;
          effect?.();
          effects.push(action.y);
        },
      } as unknown as PageDriver;
    },
    async close() {},
    async stopDiagnostics() {},
  }));
  const s = new AgentSession(
    () => session,
    fail,
    agent,
    new Scheduler(),
    async () => true,
    {},
    mkdtempSync(join(tmpdir(), "browzer-remote-")),
    0,
    async () => {},
  );
  current = s;
  const a = await s.open(),
    b = await s.open();
  const scroll = (tabId: string, y: number, signal?: AbortSignal) =>
    s
      .run(agent, { tabId, generation: 0, action: { kind: "scroll", x: 0, y } }, signal)
      .catch((error) => error);
  return {
    s,
    a,
    b,
    scroll,
    first: first.promise,
    both: both.promise,
    release: held.resolve,
    effects,
    reads,
  };
}

test("an ahead generation is refused until its queued ownership update arrives", async () => {
  const { s, a, reads } = await remote();
  const wait = s.run(agent, { tabId: a, generation: 0, action: { kind: "wait", ms: 50 } });
  await Bun.sleep(0);
  let generation = s.transfer(a, "human");
  for (let i = 0; i < 4; i++) generation = s.transfer(a, agent);
  const read = () => s.run(agent, { tabId: a, generation, action: { kind: "snapshot" } });
  await expect(read()).rejects.toMatchObject({ code: "stale_snapshot", dispatched: false });
  expect(reads).toEqual([]);
  await wait;
  await read();
  expect(reads).toEqual([5]);
});

test("aborting a local wait leaves a sibling scroll in flight", async () => {
  const { s, a, b, scroll, first, release, effects } = await remote();
  const cancel = new AbortController();
  const wait = s.run(
    agent,
    { tabId: a, generation: 0, action: { kind: "wait", ms: 50 } },
    cancel.signal,
  );
  const other = scroll(b, 2);
  await first;
  cancel.abort();
  release();
  await wait;
  expect(await other).toBeUndefined();
  expect(effects).toEqual([2]);
});

const cancelled = { code: "cancelled", dispatched: false };
for (const reason of ["abort", "takeover", "close"] as const) {
  for (const sibling of [false, true]) {
    test(`${reason} stops its own scroll${sibling ? (reason === "close" ? " and its sibling" : " without stopping its sibling") : ""}`, async () => {
      const { s, a, b, scroll, first, both, release, effects } = await remote();
      const cancel = new AbortController();
      const own = scroll(a, 1, cancel.signal);
      const other = sibling ? scroll(b, 2) : undefined;
      await (sibling ? both : first);
      const done =
        reason === "abort" ? cancel.abort() : reason === "close" ? s.close() : s.takeover(a);
      release();
      await done;
      expect(await own).toMatchObject(cancelled);
      if (other && reason === "close") expect(await other).toMatchObject(cancelled);
      else expect(await other).toBeUndefined();
      expect(effects).toEqual(sibling && reason !== "close" ? [2] : []);
    });
  }
}

test("a lost session releases endpoint admission before its pending work returns", async () => {
  const held = Promise.withResolvers<void>();
  let lose: () => void = fail;
  let count = 0;
  const { session, client, endpoint } = await pipe(() => {
    const delayed = ++count === 2;
    return {
      async openPage(receive) {
        lose = () => receive({ type: "lost" });
        return {} as PageDriver;
      },
      async close() {},
      async stopDiagnostics() {
        if (delayed) await held.promise;
      },
    };
  });
  try {
    const lost = await client.session([], () => {});
    await lost.openPage(() => {});
    const calls = Array.from({ length: 64 }, () => lost.stopDiagnostics().catch((e) => e.code));
    lose();
    expect(await Promise.all(calls)).toEqual(Array(64).fill("engine_unavailable"));
    await session.stopDiagnostics();
    expect(client.available).toBe(true);
  } finally {
    held.resolve();
    client.close(true);
    await endpoint.close();
  }
});

test("cancelled open and page cleanup keep both ends in sync at the limit", async () => {
  const hold = Promise.withResolvers<void>();
  let closed = false;
  const { session, client, endpoint } = await pipe(() => ({
    async openPage() {
      return {
        close: async () => {
          closed = true;
        },
      } as PageDriver;
    },
    async close() {},
    stopDiagnostics: () => hold.promise,
  }));
  try {
    const page = await session.openPage(() => {});
    const calls = Array.from({ length: 63 }, () => session.stopDiagnostics());
    const controller = new AbortController();
    const opening = client.session([], fail, controller.signal);
    controller.abort();
    const last = session.stopDiagnostics();
    const closing = page.close();
    const work = Promise.allSettled([...calls, last, closing]);
    await expect(opening).rejects.toMatchObject({ name: "AbortError" });
    hold.resolve();
    expect((await work).every((r) => r.status === "fulfilled")).toBe(true);
    expect(closed).toBe(true);
    expect(client.available).toBe(true);
  } finally {
    hold.resolve();
    client.close(true);
    await endpoint.close();
  }
});

test("only shared sessions receive the desktop session and acknowledge origin changes", async () => {
  const owner = {} as Session;
  const seen: unknown[] = [];
  const held = Promise.withResolvers<void>();
  let emit!: (e: PageEvent) => void;
  const { session, client, endpoint } = await pipe((_, _options, partition) => {
    seen.push(partition);
    return {
      async allowOrigin(origin: string) {
        seen.push(origin);
        await held.promise;
      },
      async openPage(receive) {
        emit = receive;
        return {} as PageDriver;
      },
      async stopDiagnostics() {},
      async close() {},
    };
  }, owner);
  try {
    const shared = await client.session([], fail, undefined, undefined, true);
    expect(seen).toEqual([undefined, owner]);
    const origin = "https://example.org";
    const events: PageEvent[] = [];
    await shared.openPage((e) => events.push(e));
    emit({ type: "siteBlocked", origin });
    emit({ type: "navigation", origin: "https://other.example.org" });
    expect(events).toEqual([
      { type: "siteBlocked", origin },
      { type: "navigation", origin: "https://other.example.org" },
    ]);
    if (!shared.allowOrigin) throw Error("missing shared driver");
    expect(session.allowOrigin).toBeUndefined();
    const update = shared.allowOrigin(origin);
    await Bun.sleep(0);
    expect(seen).toEqual([undefined, owner, origin]);
    expect(Bun.peek.status(update)).toBe("pending");
    held.resolve();
    await update;
  } finally {
    held.resolve();
    await endpoint.close();
  }
});
test("shared creation cannot fall back to a dedicated partition", async () => {
  let count = 0;
  const { client, endpoint } = await pipe(() => {
    count++;
    return {
      async openPage() {
        return {} as PageDriver;
      },
      async close() {},
      async stopDiagnostics() {},
    };
  });
  try {
    await expect(client.session([], fail, undefined, undefined, true)).rejects.toThrow();
    expect(count).toBe(1);
  } finally {
    await endpoint.close();
  }
});

test("ordinary drivers cannot acknowledge allowOrigin", async () => {
  const output = new PassThrough();
  const endpoint = driverEndpoint(output, fail, () => ({
    async openPage() {
      throw Error("unused");
    },
    async close() {},
    async stopDiagnostics() {},
  }));
  const replies: unknown[] = [];
  output.on("data", (line) => replies.push(JSON.parse(line)));
  const base = { v: 1, sessionId: "private" } as const;
  try {
    endpoint.receive({ ...base, op: "openSession", id: "open", options: {} });
    endpoint.receive({ ...base, op: "allowOrigin", id: "add", origin: "https://site.example" });
    await Bun.sleep(0);
    expect(replies[1]).toMatchObject({ id: "add", error: "permission_denied" });
  } finally {
    await endpoint.close();
  }
});

test("only generation zero can discard an unclaimed native child", async () => {
  const output = new PassThrough();
  const discarded: string[] = [];
  const endpoint = driverEndpoint(output, fail, () => ({
    async discardPopup(id) { discarded.push(id); },
    async openPage() { throw Error("not used"); },
    async close() {},
    async stopDiagnostics() {},
  }));
  const base = { v: 1, sessionId: "private" } as const;
  try {
    endpoint.receive({ ...base, op: "openSession", id: "open", options: {} });
    const close = { ...base, op: "closePage", generation: 0, pageId: "popup:click" } as const;
    endpoint.receive({ ...close, id: "old", generation: 1 });
    endpoint.receive({ ...close, id: "unknown", pageId: "ordinary" });
    endpoint.receive({ ...close, id: "foreign", sessionId: "other" });
    expect(discarded).toEqual([]);
    endpoint.receive({ ...close, id: "current" });
    expect(discarded).toEqual(["popup:click"]);
  } finally {
    await endpoint.close();
  }
});
