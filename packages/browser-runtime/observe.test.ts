import { afterEach, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { Refusal, Scheduler } from "@browzer/core";
import type { Observation } from "@browzer/protocol";
import { type AgentSession, Runtime } from ".";
import type { PageDriver } from "./driver";
import { settleRequests } from "./page";

const agent = { id: "reader" };
const url = "http://127.0.0.1:8080";
const snapshot: Observation = {
  id: "sample",
  url,
  title: "Cart",
  text: "Confirm",
  truncated: false,
  elements: [{ ref: "fresh", tag: "button", label: "Confirm", testId: null }],
};
const observe = { observe: "snapshot" } as const;
let session: AgentSession;
afterEach(async () => {
  await session?.close();
});

async function fixture(mode: "submit" | "granted" | "browse" = "submit") {
  const events: string[] = [];
  const page: PageDriver = {
    execute: async (_, action) => {
      events.push(action.kind);
      if (action.kind === "snapshot") return snapshot;
      if (action.kind === "text") return snapshot.text;
    },
    inspectClick: async () => ({
      url,
      site: url,
      destination: url,
      testId: null,
      details: "Order",
      name: "Confirm",
      nameConsequence: "submit",
      link: false,
      submits: true,
      ambiguous: false,
      method: "POST",
      password: false,
      payment: false,
      implicitWrite: false,
    }),
    activate: async (_, ref, _expected, before) => {
      before?.();
      events.push(String(ref));
      return null;
    },
    setControl: async () => {},
    humanInput: async () => undefined,
    answerFiles: async () => {},
    preview: async () => async () => {},
    diagnostics: async () => undefined,
    close: async () => {},
  };
  session = await Runtime.createSession(
    new Scheduler(),
    {
      available: true,
      session: async () => ({
        openPage: async () => page,
        close: async () => {},
        stopDiagnostics: async () => {},
      }),
    },
    agent,
    { localOrigins: [url], classifyClick: () => mode },
  );
  const tab = { tabId: await session.open(), generation: 0 };
  const click = { ...tab, action: { kind: "click", ref: "first" } } as const;
  const run = (input: object, signal?: AbortSignal) => session.run(agent, input, signal);
  const approve = () => {
    const review = session.pending;
    assert(review);
    expect(review.request).toStrictEqual(click);
    session.approve(review, Date.now() + 15000);
  };
  return { events, page, tab, click, run, approve };
}

test("a queued action cannot run between activation and observation or during the read", async () => {
  const { page, events, tab, click, run } = await fixture("browse");
  const reading = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const execute = page.execute;
  page.execute = async (...args) => {
    const result = await execute(...args);
    if (args[1].kind === "snapshot") {
      reading.resolve();
      await resume.promise;
    }
    return result;
  };
  const first = run({ ...click, ...observe });
  const second = run({ ...tab, action: { kind: "text" } });
  await reading.promise;
  await Bun.sleep(0);
  expect(events).toEqual(["first", "snapshot"]);
  resume.resolve();
  expect(await first).toEqual({ actionResult: null, observation: snapshot });
  expect(await second).toBe("Confirm");
  expect(events).toEqual(["first", "snapshot", "text"]);
});

for (const initial of [true, false]) {
  test(`approval ignores observe on ${initial ? "review" : "retry"} only`, async () => {
    const { events, click, run, approve } = await fixture();
    await expect(run(initial ? { ...click, ...observe } : click)).rejects.toMatchObject({
      code: "approval_required",
    });
    expect(events).toEqual([]);
    approve();
    const result = await run(initial ? click : { ...click, ...observe });
    if (initial) expect(result).toBeUndefined();
    else expect(result).toEqual({ actionResult: null, observation: snapshot });
    expect(events).toEqual(initial ? ["first"] : ["first", "snapshot"]);
  });
}

test("observe cannot change the approved ref or bypass a rejection", async () => {
  const { events, click, run, approve } = await fixture();
  await expect(run(click)).rejects.toMatchObject({ code: "approval_required" });
  approve();
  const other = { ...click, action: { kind: "click", ref: "other" } };
  await expect(run({ ...other, ...observe })).rejects.toMatchObject({ code: "approval_required" });
  const pending = session.pending;
  assert(pending);
  session.reject(pending);
  await expect(run({ ...other, ...observe })).rejects.toMatchObject({ code: "denied" });
  expect(events).toEqual([]);
});

for (const dispatched of [false, true]) {
  test(`no snapshot on ${dispatched ? "uncertain" : "failed"} activation`, async () => {
    const { page, events, click, run } = await fixture("granted");
    page.activate = async (_, _ref, _expected, before) => {
      if (dispatched) before?.();
      throw new Refusal("stale", "gone");
    };
    await expect(run({ ...click, ...observe })).rejects.toMatchObject({
      code: dispatched ? "outcome_unknown" : "stale",
    });
    expect(events).toEqual([]);
  });
}

test("a failed snapshot cannot poison a completed submission or its session", async () => {
  const { page, click, run, approve, events } = await fixture();
  await expect(run(click)).rejects.toMatchObject({ code: "approval_required" });
  approve();
  page.execute = async () => {
    throw Error("private detail");
  };
  expect(await run({ ...click, ...observe })).toEqual({
    actionResult: null,
    observation: null,
    observationError: "action_failed",
  });
  expect(events).toEqual(["first"]);
  expect(session.state).toBe("running");
});

test("an expired request releases the queue even when the driver ignores abort", async () => {
  const { page, tab, click, run } = await fixture("granted");
  const reading = Promise.withResolvers<void>();
  const late = Promise.withResolvers<Observation>();
  const execute = page.execute;
  page.execute = async (...args) => {
    if (args[1].kind !== "snapshot") return execute(...args);
    reading.resolve();
    return late.promise;
  };
  const cancel = new AbortController();
  const result = run({ ...click, ...observe }, cancel.signal);
  await reading.promise;
  cancel.abort();
  expect(await result).toEqual({
    actionResult: null,
    observation: null,
    observationError: "cancelled",
  });
  expect(await run({ ...tab, action: { kind: "text" } })).toBe("Confirm");
  late.resolve(snapshot);
});

test("generation changes at completion prevent even starting the read", async () => {
  const { page, tab, click, run, events } = await fixture("granted");
  page.activate = async (_, _ref, _expected, before) => {
    before?.();
    session.transfer(tab.tabId, "human");
    return null;
  };
  expect(await run({ ...click, ...observe })).toEqual({
    actionResult: null,
    observation: null,
    observationError: "cancelled",
  });
  expect(events).toEqual([]);
});

test("a sibling review blocks release of a snapshot already in progress", async () => {
  const { page, click, run } = await fixture();
  const sibling = await session.open();
  const execute = page.execute;
  page.execute = async (...args) => {
    if (args[1].kind === "snapshot") {
      await expect(run({ ...click, tabId: sibling })).rejects.toMatchObject({
        code: "approval_required",
      });
    }
    return execute(...args);
  };
  const result = await run({
    ...click,
    action: { kind: "fill", ref: "first", value: "one" },
    ...observe,
  });
  expect(session.state).toBe("waiting_approval");
  expect(result).toEqual({
    actionResult: null,
    observation: null,
    observationError: "action_failed",
  });
});

test("standalone and observed snapshots carry only the actual reader and matching since", async () => {
  const { page, run, tab, click } = await fixture("browse");
  const readers: unknown[] = [];
  page.execute = async (...args) => {
    readers.push(args[5]);
    return snapshot;
  };
  await run({ ...tab, action: { kind: "snapshot", since: "one" } });
  await run({ ...click, ...observe, since: "two" });
  expect(readers).toEqual(
    ["one", "two"].map((since) => ({ agent: agent.id, generation: tab.generation, since })),
  );
});

test("the observation baseline never enters the click review", async () => {
  const { click, run, approve } = await fixture();
  await expect(run({ ...click, ...observe, since: "previous" })).rejects.toMatchObject({
    code: "approval_required",
  });
  approve();
  await run(click);
});

test("only wait polls mark a text read for immediate execution", async () => {
  const { page, run, tab } = await fixture("browse");
  const reads: unknown[] = [];
  page.execute = async (_, action) => {
    reads.push(action);
    return "Saved";
  };
  await run({ ...tab, action: { kind: "wait", text: "Saved" } });
  await run({ ...tab, action: { kind: "text" } });
  expect(reads).toEqual([{ kind: "text", poll: true }, { kind: "text" }]);
});

test("a missing first frame bounds an idle read without shortening a pending request", async () => {
  const stalled = () => new Promise<void>(() => {});
  const idle = settleRequests(stalled, stalled);
  const busy = settleRequests(stalled, stalled);
  busy.start(false);
  const start = performance.now();
  idle.dispatched();
  busy.dispatched();
  try {
    await Promise.race([idle.done, Bun.sleep(650)]);
    expect(performance.now() - start).toBeGreaterThanOrEqual(200);
    expect(performance.now() - start).toBeLessThan(500);
    expect(idle.signal.aborted).toBe(true);
    expect(busy.signal.aborted).toBe(false);
  } finally {
    idle.stop();
    busy.stop();
  }
});

test("navigation skips completed requests, scroll and navigation include post-paint fetches", async () => {
  for (const kind of ["navigation", "scroll", "click"] as const) {
    const frames: boolean[] = [];
    const wait = settleRequests(
      async (postPaint) => {
        frames.push(postPaint);
      },
      async () => {},
      kind,
    );
    const document = wait.start(true);
    expect(document).toBe(kind === "click");
    if (document) wait.finish();
    expect(wait.start(false)).toBeTrue();
    wait.finish();
    wait.dispatched();
    await wait.done;
    expect(frames).toEqual(kind === "navigation" ? [true] : [kind === "scroll", true]);
  }
});
