import { expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lines } from "../packages/protocol";
import { openSession } from "../packages/sdk";
import { recordedAgent, type Sample } from "./efficiency";
import { compare, markdown, summarize } from "./efficiency-report";
import { tasks } from "./efficiency-tasks";

const hello = { connectionId: "c", agentId: "a", resumeToken: "r" };
const session = {
  id: "s",
  task: { id: "t", agent: { id: "a" }, state: "running" },
  identityId: null,
  mode: "private",
};
const tab = {
  id: "p",
  sessionId: "s",
  ownership: { controller: { id: "a" }, observers: [], generation: 0 },
};
const frame = (id: number, result: unknown) =>
  `{ "jsonrpc": "2.0", "id": ${id}, "result": ${JSON.stringify(result)} }\n`;
const failure = (id: number, code: string) =>
  `${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: code, data: { code, approvalId: "review" } } })}\n`;

async function withPeer(
  reply: (method: string, id: number) => string,
  run: (agent: Awaited<ReturnType<typeof recordedAgent>>) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "bz-peer-"));
  const socketPath = join(dir, "peer.sock");
  const server = createServer((socket) => {
    socket.on(
      "data",
      lines(
        4096,
        (line) => {
          const { method, id, params } = JSON.parse(line);
          socket.write(method === "hello" ? frame(id, hello) : reply(method, id ?? params.id));
        },
        () => socket.destroy(),
      ),
    );
  });
  try {
    server.listen(socketPath);
    await once(server, "listening");
    const agent = await recordedAgent(socketPath);
    try {
      await run(agent);
    } finally {
      await agent.client.close();
    }
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function payload(...values: unknown[]) {
  const lengths = values.map((v) => Buffer.byteLength(JSON.stringify(v)));
  return {
    resultBytes: lengths.reduce((sum, n) => sum + n, 0),
    estimatedTokens: lengths.reduce((sum, n) => sum + Math.ceil(n / 4), 0),
  };
}

test("counts actual frames, a refused action, SDK approval poll and retry, excluding hello", async () => {
  const approval = { id: "review", status: "approved", expiresAt: Date.now() + 60000 };
  const responses = [
    frame(2, session),
    frame(3, tab),
    failure(4, "approval_required"),
    frame(5, approval),
    frame(6, null),
    frame(7, null),
  ];
  await withPeer(
    (_, id) => responses[id - 2] ?? "",
    async ({ client, sample }) => {
      const task = await openSession(client, { waitForApproval: true });
      const page = await task.newPage();
      await page.submit("button");
      expect(sample).toThrow("Task did not complete");
      await task.complete();
      expect(sample()).toEqual({
        calls: 6,
        actionCalls: 2,
        responseBytes: Buffer.byteLength(responses.join("")),
        ...payload(session, tab, approval, null, null),
        wallMs: expect.any(Number),
      });
      expect(sample().wallMs).toBeGreaterThan(0);
    },
  );
});

test("counts coalesced out-of-order Unicode replies and rounds each result separately", async () => {
  const first = "🌊a";
  const second = "茶";
  const replies = [frame(2, session), "", frame(4, second) + frame(3, first), frame(5, null)];
  await withPeer(
    (_, id) => replies[id - 2] ?? "",
    async ({ client, sample }) => {
      await client.session_create();
      const text = () => client.action_run({ tabId: "p", generation: 0, action: { kind: "text" } });
      expect(await Promise.all([text(), text()])).toEqual([first, second]);
      await client.task_complete({ taskId: "t" });
      expect(sample()).toMatchObject({
        calls: 4,
        actionCalls: 2,
        responseBytes: Buffer.byteLength(replies.join("")),
        ...payload(session, first, second, null),
      });
    },
  );
});

test("cancelled calls count once each, only a remote cancellation has response bytes", async () => {
  const abort = new AbortController();
  await withPeer(
    (method, id) => {
      if (method === "session_create") return frame(id, session);
      if (method === "action_run") {
        abort.abort();
        return "";
      }
      if (method === "$/cancelRequest") return failure(id, "cancelled");
      return frame(id, null);
    },
    async ({ client, sample }) => {
      await client.session_create();
      for (let i = 0; i < 2; i++) {
        await expect(
          client.action_run({ tabId: "p", generation: 0, action: { kind: "text" } }, abort.signal),
        ).rejects.toMatchObject({ code: "cancelled" });
      }
      await client.task_complete({ taskId: "t" });
      expect(sample()).toMatchObject({
        calls: 4,
        actionCalls: 2,
        responseBytes: Buffer.byteLength(
          frame(2, session) + failure(3, "cancelled") + frame(5, null),
        ),
        ...payload(session, null),
      });
    },
  );
});

test("registration distinguishes the two textboxes from their identically named labels", async () => {
  const metadata = { id: "s1", url: "about:blank", title: "Register", truncated: false };
  const field = (label: string, ref: string) => [
    { testId: null, tag: "label", label, ref: `${ref}-label` },
    { testId: null, tag: "input", label, ref },
  ];
  const button = (label: string) => ({ testId: null, tag: "button", label, ref: label });
  const contact = {
    ...metadata,
    text: "textbox Full name [ref=n]\ntextbox Email [ref=e]",
    elements: [...field("Full name", "n"), ...field("Email", "e"), button("Next")],
  };
  const workshop = {
    ...metadata,
    text: "combobox Workshop [ref=w]",
    elements: [{ testId: null, tag: "select", label: "Workshop", ref: "w" }, button("Review")],
  };
  const review = {
    ...metadata,
    text: "Ada Reed · ada@example.org · Bird count",
    elements: [button("Submit registration")],
  };
  const results = [
    session,
    tab,
    null,
    contact,
    null,
    null,
    null,
    workshop,
    null,
    null,
    review,
    null,
    { met: true },
    "Registration confirmed\nConfirmation ID registration-1",
    null,
  ];
  await withPeer(
    (_, id) => frame(id, results[id - 2]),
    async ({ client, sample }) => {
      await tasks.registration(client, "http://127.0.0.1:12345");
      expect(sample().actionCalls).toBe(12);
    },
  );
});

for (const drop of [false, true]) {
  test(`log task ${drop ? "rejects a missing row" : "completes with all paged rows"}`, async () => {
    const ids = Array.from({ length: 150 }, (_, i) => [String(i + 1), "note"]);
    if (drop) ids.splice(95, 1);
    const page = (offset: number) => ({
      columns: ["ID", "Notes"],
      rows: ids.slice(offset, offset + 75),
      offset,
      total: 150,
      truncated: offset === 0,
      ...(offset === 0 && { nextOffset: 75 }),
    });
    const results = [
      session,
      tab,
      null,
      { tables: [{ ref: "xt1", caption: "Log", total: 150 }] },
      page(0),
      page(75),
      null,
    ];
    await withPeer(
      (_, id) => frame(id, results[id - 2]),
      async ({ client, sample }) => {
        const run = tasks.log(client, "http://127.0.0.1:12345");
        if (drop) {
          await expect(run).rejects.toThrow();
          expect(sample).toThrow("Task did not complete");
        } else {
          await run;
          expect(sample().calls).toBe(7);
        }
      },
    );
  });
}

for (const total of [10, 11]) {
  test(`cart task checks intermediate total $${total} even when clearing succeeds`, async () => {
    const view = (items: number, dollars: number) => ({
      id: "s2",
      url: "about:blank",
      title: "Cart",
      truncated: false,
      text: `paragraph Items ${items} · Total $${dollars}\n  button Checkout${items ? "" : " disabled"} [ref=c]\n`,
      elements: ["Add notebook", "Add pen", "Clear cart"].map((label, i) => ({
        label,
        testId: null,
        tag: "button",
        ref: String(i),
      })),
    });
    const results = [
      session,
      tab,
      null,
      view(0, 0),
      null,
      view(1, 8),
      null,
      view(2, total),
      null,
      view(0, 0),
      null,
    ];
    await withPeer(
      (_, id) => frame(id, results[id - 2]),
      async ({ client, sample }) => {
        const run = tasks.cart(client, "http://127.0.0.1:12345");
        if (total === 10) {
          await run;
          expect(sample().actionCalls).toBe(8);
        } else {
          await expect(run).rejects.toThrow();
          expect(sample).toThrow("Task did not complete");
        }
      },
    );
  });
}

const typical: Sample = {
  calls: 9,
  actionCalls: 6,
  responseBytes: 1330,
  resultBytes: 1000,
  estimatedTokens: 251,
  wallMs: 100,
};
function series(change: Partial<Sample> = {}, center = typical) {
  return summarize("cart", [center, center, { ...center, ...change }, center, center]);
}

test("medians keep original order and tolerate both byte and time boundaries", () => {
  const samples = [150, 100, 50, 110, 90].map((wallMs, i) => ({
    ...typical,
    wallMs,
    resultBytes: i === 0 ? 980 : 1020,
  }));
  samples[1] = { ...typical };
  samples[2] = { ...typical, wallMs: 50 };
  const result = summarize("cart", samples);
  expect(result.median).toEqual(typical);
  expect(result.samples.map((s) => s.wallMs)).toEqual([150, 100, 50, 110, 90]);
  expect(result.noisy).toBe(false);
  expect(() => summarize("cart", samples.slice(1))).toThrow();
});

test("flags each noisiness criterion and uses the larger time allowance", () => {
  expect(series({ calls: 10, actionCalls: 7, resultBytes: 979, wallMs: 151 }).flags).toEqual([
    "calls",
    "action calls",
    "result bytes",
    "wall time",
  ]);
  const slow = { ...typical, wallMs: 1000 };
  expect(series({ wallMs: 1150 }, slow).noisy).toBe(false);
  expect(series({ wallMs: 849 }, slow).flags).toEqual(["wall time"]);
  expect(series({ responseBytes: 2000, estimatedTokens: 300 }).noisy).toBe(false);
});

test("comparison uses signed candidate minus baseline medians and keeps noise visible", () => {
  const base = {
    commit: "a",
    bun: "1.5",
    browser: "Chromium",
    preset: "balanced",
    loadBefore: [],
    loadAfter: [],
    results: [series()],
    noisy: false,
  };
  const candidate = {
    ...base,
    commit: "b",
    results: [
      series(
        { calls: 10 },
        { ...typical, calls: 8, actionCalls: 5, resultBytes: 990, wallMs: 170 },
      ),
    ],
    noisy: true,
  };
  expect(markdown(candidate)).toContain("noisy (calls)");
  expect(markdown(candidate)).toContain("Estimated tokens");
  expect(compare(base, candidate)).toContain(
    "| cart | -1 | -1 | 0 | -10 | 0 | +70.0 | calls, action calls, wall time, noisy candidate |",
  );
  expect(compare(base, base)).toContain("within tolerance");
});

test("observe + since verifies all cart states and counts compact replies", async () => {
  function cart(id: string, items: number, dollars: number) {
    const elements = ["Add notebook", "Add pen", "Clear cart"].map((label, i) => ({
      ref: `${id}-${i}`,
      label,
      tag: "button",
      testId: null,
    }));
    const view = { id, url: "about:blank", title: "Cart", truncated: false, elements };
    const lines = [
      `paragraph Items ${items} · Total $${dollars}`,
      `button Checkout${items ? "" : " disabled"}`,
    ];
    const text = [...elements.map((e) => `button ${e.label} [ref=${e.ref}]`), ...lines, ""].join(
      "\n",
    );
    return {
      actionResult: null,
      observation:
        id === "one"
          ? { ...view, text }
          : { ...view, prefix: 3, suffix: 0, lines, refLines: [0, 1, 2] },
    };
  }
  const results = [
    session,
    tab,
    cart("one", 0, 0),
    cart("two", 1, 8),
    cart("three", 2, 10),
    cart("four", 0, 0),
    null,
  ];
  await withPeer(
    (_, id) => frame(id, results[id - 2]),
    async ({ client, sample }) => {
      await tasks.cart(client, "http://127.0.0.1:12345", true);
      expect(sample()).toMatchObject({ calls: 7, actionCalls: 4, ...payload(...results) });
    },
  );
});
