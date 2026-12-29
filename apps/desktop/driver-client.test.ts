import { expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import { linkSync, lstatSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { AgentSession } from "../../packages/browser-runtime";
import { DestinationChanged } from "../../packages/browser-runtime/destinations";
import { Scheduler } from "../../packages/core";
import { Control } from "./control";
import { driverClient } from "./driver-client";
import { fromDesktop, pipeReader } from "./driver-pipe";

async function pair(lifecycleMs?: number) {
  const output = new PassThrough();
  const sent: Record<string, unknown>[] = [];
  output.on("data", (line) => sent.push(JSON.parse(line)));
  let losses = 0;
  const client = driverClient(output, lifecycleMs);
  const read = pipeReader(
    fromDesktop,
    () => {},
    client.receive,
    () => client.close(),
  );
  read(Buffer.from("token\n"));
  const last = (): Record<string, unknown> => sent.at(-1) ?? {};
  const send = (message: object) => read(Buffer.from(`${JSON.stringify({ v: 1, ...message })}\n`));
  const reply = (result: unknown = null, dispatched = false) =>
    send({ id: last().id, dispatched, result });
  const opening = client.session([], () => losses++);
  const { sessionId } = last();
  reply();
  const session = await opening;
  async function open() {
    const page = session.openPage(() => {});
    reply();
    return page;
  }
  return {
    output,
    client,
    sent,
    last,
    send,
    reply,
    session,
    sessionId,
    open,
    losses: () => losses,
  };
}

test("a legacy session acknowledgement leaves metadata unavailable", async () => {
  const { open, last } = await pair();
  expect((await open()).metadata).toBeUndefined();
  expect(last().op).toBe("openPage");
});

test("only current completed evidence unlocks its matching private source", async () => {
  const { open, last, send, reply } = await pair();
  const page = await open();
  const { pageId } = last();
  const directory = mkdtempSync(join(tmpdir(), "source-"));
  try {
    const guid = crypto.randomUUID(),
      downloadId = crypto.randomUUID();
    const path = join(directory, guid);
    writeFileSync(path, "hello");
    const stat = lstatSync(path, { bigint: true });
    const record = { downloadId, name: "log.txt", bytes: 5 };
    const source = {
      ...record,
      guid,
      directory,
      origin: "https://example.org",
      directoryId: String(lstatSync(directory).ino),
      fileId: `${stat.ino}:${stat.ctimeNs}`,
    };
    const log = {
      console: [],
      errors: [],
      network: [],
    };
    const lookup = async (change = {}, file = source) => {
      const read = page.diagnostics();
      const downloads = [{ ...record, state: "completed" as const, ...change }];
      reply({ ...log, downloads, sources: [file] });
      expect(await read).toEqual({ ...log, downloads });
      return page.download?.(downloadId);
    };
    expect(await lookup()).toEqual(source);
    for (const mismatch of [
      { state: "cancelled" },
      { bytes: 6 },
      { downloadId: crypto.randomUUID() },
    ])
      expect(await lookup(mismatch)).toBeUndefined();
    expect(await lookup({}, { ...source, directoryId: "0" })).toBeUndefined();
    expect(await lookup()).toEqual(source);
    for (const link of [symlinkSync, linkSync]) {
      const guid = crypto.randomUUID();
      link(path, join(directory, guid));
      const file = lstatSync(join(directory, guid), { bigint: true });
      expect(
        await lookup({}, { ...source, guid, fileId: `${file.ino}:${file.ctimeNs}` }),
      ).toBeUndefined();
      rmSync(join(directory, guid));
    }
    source.fileId = `${stat.ino}:${lstatSync(path, { bigint: true }).ctimeNs}`;
    expect(await lookup()).toEqual(source);
    const stale = page.diagnostics();
    const id = last().id;
    const transfer = page.setControl(1, false);
    const downloads = [{ ...record, state: "completed" }];
    send({ id, dispatched: false, result: { ...log, downloads, sources: [source] } });
    reply();
    await transfer;
    expect(await stale).toEqual({ console: [], errors: [], network: [] });
    expect(page.download?.(downloadId)).toBeUndefined();
    expect(await lookup()).toEqual(source);
    send({ event: "closed", sequence: 1, pageId });
    expect(page.download?.(downloadId)).toBeUndefined();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("diagnostics distinguish an empty log, stopped collection and a mismatched reply", async () => {
  const { open, reply, losses } = await pair();
  const page = await open();
  const log = { console: [], errors: [], network: [] };
  const read = page.diagnostics();
  reply(log);
  expect(await read).toEqual(log);
  const stopped = page.diagnostics();
  reply(null);
  expect(await stopped).toBeUndefined();
  const wrong = page.diagnostics();
  reply({ base64: "YWJj" });
  await expect(wrong).rejects.toMatchObject({ code: "engine_unavailable" });
  expect(losses()).toBe(1);
});

test("the dispatch callback precedes writing, refusal and blocked navigation remain distinct", async () => {
  const { open, sent, last, send, reply } = await pair();
  const page = await open();
  const before = sent.length;
  const click = () => page.activate(0, "r", undefined, () => expect(sent.length).toBe(before));
  const stale = click();
  expect(last().op).toBe("activate");
  send({ id: last().id, error: "stale_snapshot", dispatched: false });
  await expect(stale).rejects.toMatchObject({ code: "stale_snapshot", dispatched: false });
  const denied = page.activate(0, "r", {
    method: "post",
    destination: "https://a.test",
    details: "a",
  });
  send({ id: last().id, error: "permission_denied", dispatched: true, destinationChanged: true });
  await expect(denied).rejects.toBeInstanceOf(DestinationChanged);
  const success = page.activate(0, "r");
  reply(null, true);
  expect(await success).toBeNull();
  const refused = page.activate(0, "r", undefined, () => {
    throw Error("cancelled");
  });
  await expect(refused).rejects.toThrow("cancelled");
  expect(sent).toHaveLength(before + 3);
  const unscoped = page.activate(0, "r");
  const activationId = last().id;
  reply({ popup: "https://example.org/page" }, true);
  expect(await unscoped).toBeNull();
  expect(last()).toMatchObject({ op: "closePage", pageId: `popup:${activationId}` });
  reply();
});

test("hosted popup cleanup skips a session that has already closed", async () => {
  const { open, session, last, reply } = await pair();
  const page = await open();
  const cleanup: (() => Promise<void>)[] = [];
  const click = page.activate(0, "r", undefined, undefined, {
    check() {},
    defer: (dispose) => cleanup.push(dispose),
    signal: new AbortController().signal,
  });
  reply({ popup: "https://example.org/page" }, true);
  await click;
  expect(cleanup).toHaveLength(1);
  const close = session.close();
  reply();
  await close;
  const done = cleanup[0]?.();
  expect(last().op).toBe("closeSession");
  await done;
});

test("only matching replies resolve calls and a broken pipe never replays input", async () => {
  for (const invalid of ["id", "type", "dispatch", "destination", "read", "eof", "shutdown"]) {
    const { open, client, send, reply, sent, losses, last } = await pair();
    const page = await open();
    const first = page.execute(0, { kind: "text" });
    reply("here");
    expect(await first).toBe("here");
    const read = page.execute(0, { kind: "text" });
    const id = last().id;
    const click = page.activate(0, "r");
    if (invalid === "id") send({ id: "unsolicited", result: null, dispatched: false });
    else if (invalid === "type") send({ id, result: null, dispatched: false });
    else if (invalid === "read") send({ id, result: null, dispatched: true });
    else if (invalid === "destination")
      send({
        id: last().id,
        error: "permission_denied",
        dispatched: true,
        destinationChanged: true,
      });
    else if (invalid === "dispatch") reply(null, false);
    else client.close(invalid === "shutdown");
    expect(losses()).toBe(invalid === "shutdown" ? 0 : 1);
    const code = invalid === "shutdown" ? "cancelled" : "engine_unavailable";
    await expect(read).rejects.toMatchObject({ code });
    await expect(click).rejects.toMatchObject({ code: "outcome_unknown" });
    await expect(open()).rejects.toMatchObject({ code: "engine_unavailable" });
    expect(sent.filter((m) => m.op === "activate")).toHaveLength(1);
  }
});

test("only current choosers arrive and repeated event sequences close the pipe", async () => {
  const { session, reply, last, send, losses } = await pair();
  const events: string[] = [];
  const pending = session.openPage((e) => events.push(e.type));
  const chooser = {
    pageId: last().pageId,
    event: "chooser",
    requestId: "r",
    multiple: false,
    extensions: [],
  };
  reply();
  const page = await pending;
  const control = page.setControl(1, true);
  send({ ...chooser, generation: 0, sequence: 1 });
  reply();
  await control;
  send({ ...chooser, generation: 1, sequence: 2 });
  expect(events).toEqual(["chooser"]);
  send({ ...chooser, generation: 1, sequence: 2 });
  expect(losses()).toBe(1);
});

test("64 outstanding calls, capacity returns after a response, loss reported once without pages", async () => {
  const { open, last, client, send, losses } = await pair();
  const page = await open();
  const pending = Array.from({ length: 64 }, () => page.execute(0, { kind: "text" }));
  let checked = false;
  await expect(
    page.activate(0, "r", undefined, () => {
      checked = true;
    }),
  ).rejects.toMatchObject({ code: "busy" });
  expect(checked).toBe(false);
  send({ id: last().id, result: "here", dispatched: false });
  expect(await pending.pop()).toBe("here");
  const final = page.execute(0, { kind: "text" });
  send({ id: last().id, result: "last", dispatched: false });
  expect(await final).toBe("last");
  client.close();
  await Promise.allSettled(pending);
  expect(losses()).toBe(1);
  const empty = await pair();
  empty.send({ event: "sessionLost", sessionId: empty.sessionId, sequence: 1 });
  expect(empty.losses()).toBe(1);
  empty.client.close();
  expect(empty.losses()).toBe(1);
});

const facts = {
  site: "https://shop.test",
  url: "https://shop.test",
  testId: null,
  name: "Buy",
  destination: "https://shop.test/checkout",
  method: "post",
  details: "one",
  ambiguous: false,
  submits: true,
  implicitWrite: false,
  nameConsequence: "purchase",
  password: false,
  payment: false,
  link: false,
};

async function agentPair(grant = false, inspected = facts, scheduler = new Scheduler()) {
  const p = await pair();
  const agent = { id: "owner" };
  const task = new AgentSession(
    () => p.session,
    () => {
      throw Error("no browser context");
    },
    agent,
    scheduler,
    async (url) => url.origin === facts.site,
    { classifyClick: () => (grant ? "granted" : "purchase") },
    mkdtempSync(join(tmpdir(), "browzer-client-")),
    0,
    async () => {},
  );
  p.output.on("data", (data) => {
    const { id, op } = JSON.parse(data);
    if (["openPage", "closeSession", "inspectClick"].includes(op))
      queueMicrotask(() =>
        p.send({ id, dispatched: false, result: op === "inspectClick" ? inspected : null }),
      );
  });
  const tabId = await task.open();
  const click = (signal?: AbortSignal) =>
    task.run(agent, { tabId, generation: 0, action: { kind: "click", ref: "r" } }, signal);
  async function approve() {
    await expect(click()).rejects.toMatchObject({ code: "approval_required" });
    const review = task.pending;
    if (!review) throw Error("Missing review");
    task.approve(review, Date.now() + 10000);
  }
  return { ...p, task, click, approve, agent };
}

test("hosted popup replies reserve before opening and release on refusal or cancellation", async () => {
  let load = 0;
  const scheduler = new Scheduler({ pages: 2 }, () => load);
  const button = { ...facts, submits: false, method: "", destination: facts.site };
  const { task, click, last, sent, reply, send, output } = await agentPair(true, button, scheduler);
  const url = `${facts.site}/article`;
  let reserved = false;
  output.on("data", (data) => {
    const { id, op } = JSON.parse(data);
    if (op === "openPage") reserved = !scheduler.pages.tryAcquire();
    if (op === "closePage") queueMicrotask(() => send({ id, dispatched: false, result: null }));
  });
  try {
    for (const outcome of ["blocked", "busy", "failed", "cancelled", "closed", "opened"]) {
      load = outcome === "busy" ? 2 : 0;
      const cancel = new AbortController();
      const done = click(cancel.signal);
      await Bun.sleep(0);
      expect(last().op).toBe("activate");
      const activationId = last().id;
      reply({ popup: outcome === "blocked" ? "http://127.0.0.1/private" : url }, true);
      await Bun.sleep(0);
      if (outcome === "blocked" || outcome === "busy") {
        expect(sent.filter((m) => m.op === "openPage")).toHaveLength(1);
        expect(last()).toMatchObject({ op: "closePage", pageId: `popup:${activationId}` });
      } else {
        expect(last().pageId).toBe(`popup:${activationId}`);
        expect(reserved).toBeTrue();
        expect(task.tabs).toHaveLength(1);
        expect(last()).toMatchObject({
          op: "execute",
          generation: 0,
          action: { kind: "goto", url },
        });
        const { id } = last();
        if (outcome === "failed") send({ id, dispatched: false, error: "permission_denied" });
        else {
          if (outcome === "cancelled") cancel.abort();
          if (outcome === "closed") send({ event: "closed", pageId: last().pageId, sequence: 1 });
          send({ id, dispatched: true, result: null });
        }
      }
      expect(await done).toBeUndefined();
      expect(task.tabs).toHaveLength(outcome === "opened" ? 2 : 1);
      expect(task.state).toBe("running");
    }
    // A child that has already reported "closed" needs no second close.
    expect(sent.filter((m) => m.op === "closePage")).toHaveLength(4);
    const full = click();
    await Bun.sleep(0);
    reply({ popup: url }, true);
    await full;
    expect(last().op).toBe("closePage");
    expect(task.state).toBe("paused");
    expect(task.tabs).toHaveLength(2);
    expect(sent.filter((m) => m.op === "openPage")).toHaveLength(5);
  } finally {
    await task.close();
  }
});

test("a plain approved button sends its reviewed facts and can require fresh approval", async () => {
  const button = {
    ...facts,
    name: "Send",
    nameConsequence: "send",
    method: "",
    submits: false,
    destination: facts.url,
  };
  const { task, click, approve, last, reply } = await agentPair(false, button);
  try {
    await approve();
    const action = click().catch((e) => e);
    await Bun.sleep(0);
    expect(last()).toMatchObject({
      op: "activate",
      expected: { destination: button.destination, method: "", details: button.details },
    });
    const maskedDestination = `${facts.site}/delete/…`;
    reply({
      changed: {
        ...button,
        name: "Delete",
        nameConsequence: "delete",
        details: "two",
        maskedDestination,
      },
    });
    expect(await action).toMatchObject({ code: "approval_required" });
    expect(task.pending).toMatchObject({ actionLabel: "Delete", destination: maskedDestination });
  } finally {
    await task.close();
  }
});

test("confirmed refusals, changed reviews and loss after writing an approved click", async () => {
  for (const outcome of ["stale", "changed", "blocked", "lost", "success"]) {
    const { task, click, approve, client, last, send, reply } = await agentPair();
    try {
      await approve();
      const result = click().catch((e) => e);
      await Bun.sleep(0);
      const { op, id } = last();
      expect(op).toBe("activate");
      if (outcome === "stale") send({ id, dispatched: false, error: "stale_snapshot" });
      if (outcome === "changed") reply({ changed: { ...facts, details: "two" } });
      if (outcome === "blocked")
        send({ id, error: "permission_denied", dispatched: true, destinationChanged: true });
      if (outcome === "lost") client.close();
      if (outcome === "success") reply(null, true);
      const value = await result;
      if (outcome === "stale") expect(value).toMatchObject({ code: "stale_snapshot" });
      if (outcome === "changed") expect(task.pending?.details).toBe("two");
      if (outcome === "blocked") expect(value).toBeInstanceOf(DestinationChanged);
      if (outcome === "lost") expect(value).toMatchObject({ code: "outcome_unknown" });
      if (outcome === "success") expect(value).toBeUndefined();
      expect(task.state).toBe(
        outcome === "changed"
          ? "waiting_approval"
          : outcome === "lost"
            ? "outcome_unknown"
            : "running",
      );
    } finally {
      await task.close();
    }
  }
});

test("an already aborted scroll never reaches the pipe and a completed scroll drops its listener", async () => {
  const { open, sent, reply } = await pair();
  const page = await open();
  const scroll = (signal: AbortSignal) =>
    page.execute(0, { kind: "scroll", x: 0, y: 80 }, undefined, undefined, signal);
  const before = sent.length;
  const stopped = scroll(AbortSignal.abort());
  expect(sent).toHaveLength(before);
  await expect(stopped).rejects.toMatchObject({ name: "AbortError" });

  const { signal } = new AbortController();
  const pending = scroll(signal);
  expect(getEventListeners(signal, "abort")).toHaveLength(1);
  reply(null, true);
  await pending;
  expect(getEventListeners(signal, "abort")).toHaveLength(0);
});

for (const op of ["activate", "answerFiles", "humanInput", "setControl"] as const) {
  test(`aborting ${op} cancels its pending request and drops its listener`, async () => {
    const { open, sent, last, send, reply } = await pair();
    const page = await open();
    if (op !== "activate") {
      const takeover = page.setControl(1, true);
      reply();
      await takeover;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const pending = {
      activate: () =>
        page.activate(0, "r", undefined, undefined, { signal, check() {}, defer() {} }),
      answerFiles: () => page.answerFiles(1, "upload", null, signal),
      humanInput: () => page.humanInput(1, { kind: "text", text: "current" }, signal),
      setControl: () => page.setControl(2, false, signal),
    }[op]();
    expect(last().op).toBe(op);
    const { id } = last();
    controller.abort();
    expect(sent.filter((m) => m.op === "cancel")).toEqual([{ v: 1, op: "cancel", id }]);
    send({ id, dispatched: false, error: "cancelled" });
    await expect(pending).rejects.toMatchObject({ code: "cancelled", dispatched: false });
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  });
}

for (const phase of ["review", "approved dispatch"]) {
  for (const op of ["humanInput", "answerFiles", "setControl"]) {
    test(`sibling ${phase} leaves the human's pending ${op} alone`, async () => {
      const { task, agent, click, approve, last, sent, send, reply } = await agentPair();
      try {
        const tab = await task.open();
        const { generation } = await task.takeover(tab);
        expect(last()).toMatchObject({ op: "setControl", human: true });
        reply();
        if (phase === "approved dispatch") await approve();
        const human =
          op === "humanInput"
            ? task.humanInput(tab, { kind: "text", text: "current" }, generation)
            : op === "answerFiles"
              ? task.answerFiles(tab, "upload", ["/tmp/photo.png"], generation)
              : task.handback(tab, generation);
        await Bun.sleep(0);
        expect(last().op).toBe(op);
        const { id } = last();
        if (phase === "review") {
          await expect(click()).rejects.toMatchObject({ code: "approval_required" });
        } else {
          const action = click();
          await Bun.sleep(0);
          expect(last().op).toBe("activate");
          reply(null, true);
          await action;
        }
        expect(sent).not.toContainEqual({ v: 1, op: "cancel", id });
        send({ id, dispatched: op !== "setControl", result: null });
        expect(await human).toBe(op === "setControl" ? generation + 1 : undefined);
        expect(task.tabs.find((t) => t.id === tab)?.ownership.controller).toEqual(
          op === "setControl" ? agent : "human",
        );
      } finally {
        await task.close();
      }
    });
  }
}

test("pending agent fill is cancelled on abort, review, approved or granted dispatch and close", async () => {
  for (const reason of ["abort", "approval", "approved", "granted", "close"]) {
    const { task, agent, click, approve, last, sent, send } = await agentPair(reason === "granted");
    try {
      const tabId = await task.open();
      if (reason === "approved") await approve();
      const cancel = new AbortController();
      const action = { kind: "fill", ref: "field", value: "one" };
      const run = task.run(agent, { tabId, generation: 0, action }, cancel.signal).catch((e) => e);
      await Bun.sleep(0);
      const { id } = last();
      if (reason === "abort") cancel.abort();
      if (reason === "close") await task.close();
      if (reason === "approval")
        await expect(click()).rejects.toMatchObject({ code: "approval_required" });
      if (reason === "approved" || reason === "granted") {
        const result = click();
        await Bun.sleep(0);
        expect(last().op).toBe("activate");
        send({ id: last().id, dispatched: true, result: null });
        await result;
      }
      expect(sent.filter((m) => m.op === "cancel")).toEqual([{ v: 1, op: "cancel", id }]);
      send({ id, dispatched: false, error: "cancelled" });
      expect(await run).toMatchObject({ code: "cancelled", dispatched: false });
    } finally {
      await task.close();
    }
  }
});

test("cancellation leaves reads and other sessions alone, capture admission is released", async () => {
  const { client, session, open, reply, send, sent, last } = await pair();
  const other = client.session([], () => {});
  reply();
  const sibling = (await other).openPage(() => {});
  reply();
  const input = (await sibling).activate(0, "s");
  const otherId = last().id;
  const page = await open();
  const read = page.execute(0, { kind: "text" });
  const readId = last().id;
  let released = false;
  const shot = page.execute(0, { kind: "screenshot" }, undefined, async () => () => {
    released = true;
  });
  await Bun.sleep(0);
  const { id } = last();
  session.cancelEffects?.();
  session.cancelEffects?.();
  expect(sent.filter((m) => m.op === "cancel")).toEqual([{ v: 1, op: "cancel", id }]);
  send({ id, dispatched: false, error: "cancelled" });
  await expect(shot).rejects.toMatchObject({ code: "cancelled" });
  expect(released).toBe(true);
  send({ id: readId, dispatched: false, result: "yes" });
  send({ id: otherId, dispatched: true, result: null });
  expect(await read).toBe("yes");
  expect(await input).toBeNull();
});

test("loss in the same turn as a creation reply closes owned pages and rejects the open", async () => {
  const { client, session, reply, losses } = await pair();
  let released = 0;
  const page = session.openPage((event) => {
    if (event.type === "closed") released++;
  });
  reply();
  let lost = 0;
  const creating = client.session([], () => lost++);
  reply();
  const unconfirmed = client.session([], () => lost++);
  client.close();
  for (const p of [page, creating, unconfirmed])
    await expect(p).rejects.toMatchObject({ code: "engine_unavailable" });
  expect(released).toBe(1);
  expect(losses()).toBe(1);
  expect(lost).toBe(1);
  expect(client.available).toBe(false);
});

test("session loss settles its calls and releases all 64 slots before late replies", async () => {
  const { client, sessionId, open, reply, send, last, sent } = await pair();
  const other = client.session([], () => {});
  reply();
  const opening = (await other).openPage(() => {});
  reply();
  const sibling = await opening;
  const page = await open();
  const { signal } = new AbortController();
  const first = sent.length;
  const failures: string[] = [];
  void page
    .execute(0, { kind: "reload" }, undefined, undefined, signal)
    .catch((e) => failures.push(e.code));
  for (let i = 1; i < 64; i++)
    void page.execute(0, { kind: "text" }).catch((e) => failures.push(e.code));
  const late = sent.slice(first);
  expect(late).toHaveLength(64);
  expect(getEventListeners(signal, "abort")).toHaveLength(1);
  await expect(sibling.execute(0, { kind: "text" })).rejects.toMatchObject({ code: "busy" });
  send({ event: "sessionLost", sessionId, sequence: 1 });
  await Bun.sleep(0);
  expect(failures.filter((code) => code === "outcome_unknown")).toHaveLength(1);
  expect(failures.filter((code) => code === "engine_unavailable")).toHaveLength(63);
  expect(getEventListeners(signal, "abort")).toHaveLength(0);
  const read = sibling.execute(0, { kind: "text" });
  const { id } = last();
  for (const msg of late) send({ id: msg.id, dispatched: false, error: "cancelled" });
  send({ id, dispatched: false, result: "ok" });
  expect(await read).toBe("ok");
  expect(client.available).toBe(true);
  client.close();
});

test("aborted setControl keeps the last written chooser generation", async () => {
  const { session, reply, last, send, sent } = await pair();
  const events: string[] = [];
  const opening = session.openPage((e) => events.push(e.type));
  const chooser = {
    pageId: last().pageId,
    event: "chooser",
    requestId: "f",
    multiple: false,
    extensions: [],
  };
  reply();
  const page = await opening;
  const control = page.setControl(1, true);
  reply();
  await control;
  await expect(page.setControl(2, false, AbortSignal.abort())).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(sent.filter((m) => m.op === "setControl")).toHaveLength(1);
  send({ ...chooser, generation: 1, sequence: 1 });
  expect(events).toEqual(["chooser"]);
  const handback = page.setControl(2, false);
  reply();
  await handback;
  send({ ...chooser, generation: 1, sequence: 2 });
  expect(events).toEqual(["chooser"]);
});

test("a lost session leaves an already pending sibling read intact", async () => {
  const { client, open, reply, send, last } = await pair();
  const page = await open();
  const other = client.session([], () => {});
  const { sessionId } = last();
  reply();
  await other;
  const read = page.execute(0, { kind: "text" });
  send({ event: "sessionLost", sessionId, sequence: 1 });
  reply("sibling");
  expect(await read).toBe("sibling");
  client.close();
});

test("cancelled hosted opens release pipe capacity without waiting for either reply", async () => {
  const { client, open, send, last, sent } = await pair();
  const page = await open();
  const stop = new AbortController();
  const opening = client.session([], () => {}, stop.signal);
  const { sessionId, id } = last();
  stop.abort();
  await expect(opening).rejects.toMatchObject({ name: "AbortError" });
  expect(last()).toMatchObject({ op: "closeSession", sessionId });
  const cleanup = last().id;
  const first = sent.length;
  const calls = Array.from({ length: 64 }, () => page.execute(0, { kind: "text" }));
  const results = Promise.all(calls);
  send({ id, dispatched: false, result: null });
  send({ id: cleanup, dispatched: false, result: null });
  for (const msg of sent.slice(first)) send({ id: msg.id, dispatched: false, result: "ok" });
  expect(await results).toEqual(Array(64).fill("ok"));
  expect(client.available).toBe(true);
  client.close();
});

for (const op of ["openSession", "openPage", "closePage", "closeSession"]) {
  test(`an unanswered ${op} only retires its session and accepts one late reply`, async () => {
    const { client, open, session, last, reply, send, losses } = await pair(25);
    const sibling = client.session([], () => {
      throw Error("lost sibling");
    });
    reply();
    const healthy = await sibling;
    const page = await open();
    const work =
      op === "openSession"
        ? client.session([], () => {})
        : op === "openPage"
          ? session.openPage(() => {})
          : op === "closePage"
            ? page.close()
            : session.close();
    const { id, sessionId } = last();
    const result = await Promise.race([
      work.catch((e) => e.code),
      Bun.sleep(500).then(() => "pending"),
    ]);
    expect(result).toBe(op === "closeSession" ? undefined : "timeout");
    expect(losses()).toBe(op === "openSession" ? 0 : 1);
    expect(last()).toMatchObject({ op: "closeSession", sessionId });
    send({ id, result: null, dispatched: false });
    if (op !== "closeSession") reply();
    const read = healthy.stopDiagnostics();
    reply();
    await read;
    expect(client.available).toBe(true);
    client.close(true);
  });
}

test("a full pipe still admits a page close and rejects another read", async () => {
  const { client, open, reply, last } = await pair();
  const page = await open();
  const requests = Array.from({ length: 64 }, () =>
    page.execute(0, { kind: "text" }).catch(() => {}),
  );
  await expect(page.execute(0, { kind: "text" })).rejects.toMatchObject({ code: "busy" });
  const closing = page.close().catch((e) => e.code);
  expect(last().op).toBe("closePage");
  reply();
  expect(await closing).toBeUndefined();
  client.close();
  await Promise.all(requests);
});

test("1024 retired IDs still allow a live session to read", async () => {
  const { client, open, reply } = await pair();
  const page = await open();
  for (let i = 0; i < 512; i++) {
    const stop = new AbortController();
    const opening = client.session([], () => {}, stop.signal);
    stop.abort();
    await opening.catch(() => {});
  }
  expect(client.available).toBe(true);
  const read = page.execute(0, { kind: "text" });
  reply("live");
  expect(await read).toBe("live");
  client.close();
});

test("granted dispatch leaves a human edit on the other tab pending", async () => {
  const { task, click, reply, last, sent, send } = await agentPair(true);
  try {
    const tab = await task.open();
    const { generation } = await task.takeover(tab);
    reply();
    const edit = task.humanInput(tab, { kind: "text", text: "name" }, generation);
    await Bun.sleep(0);
    expect(last().op).toBe("humanInput");
    const { id } = last();
    const approved = click();
    await Bun.sleep(0);
    expect(last().op).toBe("activate");
    reply(null, true);
    await approved;
    expect(sent).not.toContainEqual({ v: 1, op: "cancel", id });
    send({ id, dispatched: true, result: null });
    await edit;
  } finally {
    await task.close();
  }
});

test("a rejected live takeover still fails the session", async () => {
  const { task, send, last } = await agentPair();
  try {
    const tab = await task.open();
    await task.takeover(tab);
    expect(last().op).toBe("setControl");
    send({ id: last().id, dispatched: false, error: "action_failed" });
    await Bun.sleep(0);
    expect(task.state).toBe("failed");
  } finally {
    await task.close();
  }
});

for (const wrong of ["reply", "event"]) {
  test(`lost pages drop buffered frames but reject mismatched ${wrong} IDs`, async () => {
    const { open, sessionId, client, last, send, reply } = await pair();
    const page = await open();
    const { pageId } = last();
    const preview = page.preview({ width: 640, height: 480, quality: 60 }, () => {});
    const { subscriptionId } = last();
    reply();
    await preview;
    const scroll = page.execute(0, { kind: "scroll", x: 0, y: 40 }).catch((e) => e.code);
    const { id } = last();
    send({ event: "sessionLost", sessionId, sequence: 1 });
    send({
      event: "frame",
      sequence: 2,
      frame: {
        tabId: pageId,
        subscriptionId,
        base64: "",
        timestamp: 1,
        viewportWidth: 640,
        viewportHeight: 480,
      },
    });
    send({ event: "closed", sequence: 3, pageId });
    expect(client.available).toBe(true);
    expect(await scroll).toBe("outcome_unknown");
    if (wrong === "reply") send({ id: pageId, dispatched: false, result: null });
    else send({ event: "closed", sequence: 4, pageId: id });
    expect(client.available).toBe(false);
  });
}

for (const lost of [false, true]) {
  test(`cancellation replies after ${lost ? "loss" : "close"} are consumed once`, async () => {
    const { open, session, sessionId, client, last, send, reply } = await pair();
    const page = await open();
    const edit = () =>
      page.execute(0, { kind: "fill", ref: "field", value: "one" }).catch((e) => e.code);
    const first = edit();
    const { id } = last();
    const second = edit();
    session.cancelEffects?.();
    if (lost) send({ event: "sessionLost", sessionId, sequence: 1 });
    else {
      const closing = session.close();
      reply();
      await closing;
    }
    const ack = { id, dispatched: false, error: "cancelled" };
    send(ack);
    expect(await first).toBe(lost ? "outcome_unknown" : "cancelled");
    expect(await second).toBe("outcome_unknown");
    expect(client.available).toBe(true);
    send(ack);
    expect(client.available).toBe(false);
  });
}

test("ordinary close does not accumulate lost-page IDs", async () => {
  const { open, session, client, last, send, reply } = await pair();
  await open();
  const { pageId } = last();
  const closing = session.close();
  reply();
  await closing;
  expect(client.available).toBe(true);
  send({ event: "closed", pageId, sequence: 1 });
  expect(client.available).toBe(false);
});

test("restart waits for cleanup and quit propagates a prompt cleanup error", async () => {
  const control = new Control(import.meta.dir, () => {});
  const gate = Promise.withResolvers<void>();
  const endpoint = { close: () => gate.promise };
  Object.assign(control, {
    status: "connected",
    data: { engine: "failed" },
    cleanupMs: 10,
    endpoint,
  });
  control.start = async () => {};
  const restart = control.act(["restart"]);
  await Bun.sleep(40);
  expect(Bun.peek.status(restart)).toBe("pending");
  gate.resolve();
  expect(await restart).toBe(true);
  Object.assign(control, {
    endpoint: {
      close: async () => {
        throw Error("cleanup failed");
      },
    },
  });
  await expect(control.close()).rejects.toThrow("cleanup failed");
});

test("hosted transport carries full snapshots with opaque ids even with since", async () => {
  const { open, reply } = await pair();
  const page = await open();
  const view = {
    id: "new",
    url: "about:blank",
    title: "Example",
    text: "Hello",
    truncated: false,
    elements: [],
  };
  const read = page.execute(0, { kind: "snapshot", since: "old" });
  reply(view);
  expect(await read).toEqual(view);
});

test("a missing allowOrigin acknowledgement retires only its shared session", async () => {
  const { client, last, reply, session } = await pair(25);
  let losses = 0;
  const opening = client.session([], () => losses++, undefined, undefined, true);
  const { sessionId } = last();
  reply();
  const shared = await opening;
  if (!shared.allowOrigin) throw Error("missing shared driver");
  await expect(shared.allowOrigin("https://site.example")).rejects.toMatchObject({
    code: "timeout",
  });
  expect(losses).toBe(1);
  expect(last()).toMatchObject({ op: "closeSession", sessionId });
  reply();
  await expect(shared.openPage(() => {})).rejects.toThrow();
  const active = session.stopDiagnostics();
  reply();
  await active;
});
