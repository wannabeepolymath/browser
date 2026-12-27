import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { DestinationChanged } from "../../packages/browser-runtime/destinations";
import { driverClient } from "./driver-client";
import { fromDesktop, pipeReader } from "./driver-pipe";

async function pair() {
  const output = new PassThrough();
  const sent: Record<string, string>[] = [];
  output.on("data", (line) => sent.push(JSON.parse(line)));
  let losses = 0;
  const client = driverClient(output);
  const read = pipeReader(
    fromDesktop,
    () => {},
    client.receive,
    () => client.close(),
  );
  read(Buffer.from("token\n"));
  const last = () => sent.at(-1) ?? {};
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
  return { client, sent, last, send, reply, session, sessionId, open, losses: () => losses };
}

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
