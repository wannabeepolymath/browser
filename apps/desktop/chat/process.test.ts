import { afterEach, expect, spyOn, test } from "bun:test";
import { setTimeout as wait } from "node:timers/promises";
import { fakeAgent } from "./fixtures/fake";
import { ChatProcess, MAX_LINE_BYTES, MAX_PENDING } from "./process";

const agents: ChatProcess[] = [];
afterEach(async () => {
  for (const agent of agents.splice(0)) await agent.close();
});

function start(
  script: string,
  options: Partial<ConstructorParameters<typeof ChatProcess>[0]> = {},
) {
  const agent = new ChatProcess({
    ...fakeAgent(`
      import { createInterface } from "node:readline";
      const send = message => console.log(JSON.stringify(message));
      const lines = createInterface({ input: process.stdin });
      ${script}`),
    args: [],
    onNotification() {},
    ...options,
  });
  agents.push(agent);
  return agent;
}

test("fragmented UTF-8, coalesced lines, malformed, unknown and duplicate replies", async () => {
  const events: string[] = [];
  const agent = start(
    `
    lines.on("line", line => {
      if (JSON.parse(line).id !== 2) return;
      const first = Buffer.from('{"method":"hi 🐾"}\\n');
      const cut = first.indexOf(240) + 1;
      process.stdout.write(first.subarray(0, cut));
      setTimeout(() => process.stdout.write(Buffer.concat([first.subarray(cut), Buffer.from([
        'bad', 'null', '{"method":"second"}', '{"id":3,"result":"unknown"}',
        '{"id":"1","result":"wrong"}','{"id":1,"result":4,"error":null}',
        '{"id":1,"error":{}}', '{"id":1,"method":false,"result":0}', '{"id":1}',
        '{"id":2,"result":2}', '{"id":2,"result":3}', '{"id":1,"result":1}', ''
      ].join("\\n"))])), 25);
    });`,
    { onNotification: (method) => events.push(method) },
  );
  expect(await Promise.all([agent.request("one", {}), agent.request("two", {})])).toEqual([1, 2]);
  expect(events).toEqual(["hi 🐾", "second"]);
});

test("explicit cwd, argument boundaries and minimal environment", async () => {
  const fake = fakeAgent(`
    process.stdin.once("data", () => console.log(JSON.stringify({
      id: 1, result: [process.cwd(), process.argv.slice(2), process.env.PATH,
        process.env.BROWZER_TEST_TOKEN ?? null, process.env.UNRELATED_TEST ?? null]
    })));
  `);
  const args = ["two words", "$(false)"];
  process.env.BROWZER_TEST_TOKEN = process.env.UNRELATED_TEST = "synthetic";
  try {
    const agent = start("", { ...fake, args });
    expect(await agent.request("env", {})).toEqual([fake.cwd, args, process.env.PATH, null, null]);
  } finally {
    delete process.env.BROWZER_TEST_TOKEN;
    delete process.env.UNRELATED_TEST;
  }
});

test("unhandled and throwing server requests get an error even with overlapping ids", async () => {
  for (const handler of [
    {},
    {
      onRequest() {
        throw new Error("refuse");
      },
    },
  ]) {
    const agent = start(
      `
      lines.on("line", line => {
        const msg = JSON.parse(line);
        if (msg.method) send({id:msg.id, method:"unknown"});
        else send({id:1,result:msg});
      });`,
      handler,
    );
    expect(await agent.request("test", {})).toEqual({
      id: 1,
      error: { code: -32601, message: "Request refused" },
    });
  }
});

test("limits both unterminated output and outgoing messages in bytes", async () => {
  const agent = start(`process.stdout.write("ø".repeat(${MAX_LINE_BYTES / 2 + 1}));`);
  await expect(agent.request("test", {})).rejects.toThrow("output line too long");
  await expect(start("").request("test", "ø".repeat(MAX_LINE_BYTES / 2))).rejects.toThrow(
    "input line too long",
  );
});

test("pending limit closes the transport and rejects every request without retry", async () => {
  const agent = start("");
  const pending = Array.from({ length: MAX_PENDING }, () => agent.request("call", {}));
  const results = Promise.allSettled(pending);
  await expect(agent.request("extra", {})).rejects.toThrow("Too many");
  expect(
    (await results).every((r) => r.status === "rejected" && /Too many/.test(r.reason)),
  ).toBeTrue();
  await expect(agent.request("later", {})).rejects.toThrow("closed");
  expect(() => agent.notify("later", {})).toThrow("closed");
});

test("exit rejects all outstanding calls, missing executable fails cleanly", async () => {
  const agent = start('lines.once("line", () => process.exit(3))');
  const calls = await Promise.allSettled([agent.request("a", {}), agent.request("b", {})]);
  expect(calls.map((c) => c.status)).toEqual(["rejected", "rejected"]);
  await expect(start("", { file: "/no/such/chat-agent" }).request("a", {})).rejects.toThrow();
});

test("shutdown kills a hung group even if its leader exits first", async () => {
  for (const hung of [true, false]) {
    const agent = start(`
      import { spawn } from "node:child_process";
      const child = spawn(process.execPath, ["-e",
        'process.on("SIGTERM", () => {}); console.log("ready"); setTimeout(() => {}, 4000)'
      ]);
      if (${hung}) { process.on("SIGTERM", () => {}); setTimeout(() => {}, 4000); }
      lines.once("close", () => { if (!${hung}) process.exit(0); });
      child.stdout.once("data", () => send({id:1, result:[process.pid,child.pid]}));`);
    const pids = (await agent.request("pids", {})) as number[];
    const before = Date.now();
    await agent.close();
    await wait(50);
    expect(Date.now() - before).toBeLessThan(1600);
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  }
});

test("exact line and pending boundaries pass and ids are released", async () => {
  const agent = start(`
    lines.on("line", line => {
      const {id} = JSON.parse(line);
      if (id === 1) console.log(JSON.stringify({id,result:id}).padEnd(${MAX_LINE_BYTES}));
      else send({id,result:id});
    });`);
  const calls = Array.from({ length: MAX_PENDING }, () => agent.request("read", {}));
  expect(await Promise.all(calls)).toEqual(calls.map((_, i) => i + 1));
  expect(await agent.request("read", {})).toBe(MAX_PENDING + 1);
});

test("rejects relative agent paths and working directories", () => {
  expect(() => start("", { file: "./nonexistent-fake" })).toThrow("absolute");
  expect(() => start("", { cwd: "." })).toThrow("absolute");
});

test("a stalled reader cannot grow the write queue indefinitely", async () => {
  const { file, cwd } = fakeAgent("setTimeout(() => {}, 3000)");
  const agent = start("", { file, cwd });
  const call = agent.request("wait", {});
  const data = "x".repeat(512 * 1024);
  for (let i = 0; i < 12; i++) {
    try {
      agent.notify("chunk", data);
    } catch {
      break;
    }
  }
  await expect(call).rejects.toThrow("backed up");
});

test("shutdown offers EOF before sending signals", async () => {
  const { file, cwd } = fakeAgent(`
    import {writeFileSync} from "node:fs";
    process.stdin.on("end", () => writeFileSync("eof","ok"));
    process.stdin.on("data", () => console.log('{"id":1,"result":true}'));
  `);
  const agent = start("", { file, cwd });
  await agent.request("ready", {});
  await agent.close();
  expect(await Bun.file(`${cwd}/eof`).text()).toBe("ok");
});

test("only well-formed errors reject the correlated call", async () => {
  const agent = start(`
    lines.once("line", () => {
      send({id:1,error:{message:"missing code"}});
      send({id:1,error:{code:-1,message:"refused"}});
    });`);
  await expect(agent.request("test", {})).rejects.toThrow("refused");
});

test("concurrent closes share cleanup and deliver one terminal event", async () => {
  let count = 0;
  const agent = start("", { onClose: () => count++ });
  const closing = agent.close();
  expect(agent.close()).toBe(closing);
  await closing;
  expect(count).toBe(1);
});

test("deferred replies are single-use and share the pending bound", async () => {
  let count = 0;
  const agent = start(
    `
    lines.once("line",()=> {
      for(let id=0;id<${MAX_PENDING};id++) send({id,method:"ask"});
    });`,
    {
      onRequest() {
        count++;
        return true;
      },
    },
  );
  await expect(agent.request("wait", {})).rejects.toThrow("Too many");
  expect(count).toBe(MAX_PENDING - 1);
});

test("duplicate pending ids and late answers never produce extra replies", async () => {
  const fake = fakeAgent(`
    import {appendFileSync} from "node:fs";
    import {createInterface} from "node:readline";
    createInterface({input:process.stdin}).on("line",s=>appendFileSync("answers",s+"\\n"));
    for(const id of [1,1,2])console.log(JSON.stringify({id,method:"ask"}));
  `);
  const ready = Promise.withResolvers<void>();
  const replies: Array<(value?: unknown) => void> = [];
  const agent = start("", {
    ...fake,
    onRequest(_m, _p, reply, id) {
      replies.push(reply);
      if (id === 2) ready.resolve();
      return true;
    },
  });
  await ready.promise;
  expect(replies).toHaveLength(2);
  replies[0]?.("yes");
  replies[0]?.("no");
  await agent.close();
  replies[1]?.("late");
  const answers = (await Bun.file(`${fake.cwd}/answers`).text())
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  expect(answers).toMatchObject([
    { id: 1, result: "yes" },
    { id: 2, error: { code: -32601 } },
  ]);
});

test("shutdown treats a group it may no longer signal as gone", async () => {
  const agent = start("");
  const kill = process.kill.bind(process);
  const spy = spyOn(process, "kill").mockImplementation((pid, signal) => {
    // macOS answers EPERM, not ESRCH, while only unreaped members of the group remain.
    if (pid < 0 && signal === 0) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    return pid < 0 || kill(pid, signal);
  });
  try {
    await agent.close();
  } finally {
    spy.mockRestore();
  }
});
