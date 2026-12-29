import assert from "node:assert/strict";
import type { Action, Observation } from "../packages/protocol";
import { type Client, openSession, type Session } from "../packages/sdk";

type Context = { client: Client; session: Session; url: string; delta: boolean };

// Strategies return evidence. Only the task's shared check can authorize completion.
function task<T>(
  path: string,
  baseline: (context: Context) => Promise<T>,
  verify: (outcome: T) => void,
) {
  return async (client: Client, origin: string, delta = false) => {
    const options = {
      mode: "private" as const,
      localOrigins: [origin],
      viewport: { width: 1280, height: 800 },
    };
    const session = await openSession(client, options);
    const outcome = await baseline({ client, session, url: origin + path, delta });
    verify(outcome);
    await session.complete();
  };
}

async function visit({ session, url, delta }: Context) {
  const page = await session.newPage();
  const options = delta ? ({ observe: "snapshot", delta: true } as const) : undefined;
  const observe = async (result: Awaited<ReturnType<typeof page.click>>) => {
    if (!delta) return page.snapshot();
    assert(result?.observation);
    return result.observation;
  };
  const initial = await observe(await page.goto(url, options));
  const click = async (ref: string) => observe(await page.click(ref, options));
  return { page, initial, click };
}

async function register(context: Context) {
  const { page, click } = await visit(context);
  const button = (name: string) => page.find({ role: "button", name });
  await page.fill(page.find({ role: "textbox", name: "Full name" }), "Ada Reed");
  await page.fill(page.find({ role: "textbox", name: "Email" }), "ada@example.org");
  await click(button("Next"));
  await page.select(page.find({ role: "combobox" }), "birds");
  const review = await click(button("Review"));
  assert.match(review.text, /Ada Reed · ada@example\.org · Bird count/);
  await page.submit(button("Submit registration"));
  const wait = await page.wait({ text: "Registration confirmed" });
  return { wait, confirmation: await page.text() };
}

function cartState(snapshot: Observation) {
  const totals = /Items (\d+) · Total \$(\d+)\b/.exec(snapshot.text);
  const button = /^\s*button Checkout( disabled)?(?: \[ref=[^\]]+\])?$/m.exec(snapshot.text);
  assert(totals && button, `Missing cart state in ${snapshot.text}`);
  return { items: Number(totals[1]), dollars: Number(totals[2]), disabled: !!button[1] };
}

async function shop(context: Context) {
  const { page, initial, click } = await visit(context);
  const states = [cartState(initial)];
  for (const name of ["Add notebook", "Add pen", "Clear cart"]) {
    states.push(cartState(await click(page.find({ role: "button", name }))));
  }
  return states;
}

// Page has no table helper. Use the same SDK connection for discovery and every page.
async function readTable({ client, session, url }: Context, caption: string) {
  const { id: tabId, ownership } = await client.tab_create({ sessionId: session.id });
  const run = (action: Action) =>
    client.action_run({ tabId, generation: ownership.generation, action });
  await run({ kind: "goto", url });
  const list = await run({ kind: "table" });
  assert(list && typeof list === "object" && "tables" in list);
  const table = list.tables.find((t) => t.caption === caption);
  assert(table, `Missing table: ${caption}`);
  const rows: string[][] = [];
  let offset = 0;
  for (;;) {
    const page = await run({ kind: "table", ref: table.ref, offset });
    assert(page && typeof page === "object" && "rows" in page);
    assert.equal(page.offset, offset);
    rows.push(...page.rows);
    if (page.nextOffset === undefined) {
      assert(!page.truncated);
      return rows;
    }
    assert(page.nextOffset > offset && page.nextOffset <= table.total);
    offset = page.nextOffset;
  }
}

async function delayed(context: Context) {
  const { page } = await visit(context);
  await page.click(page.find({ role: "button", name: "Delayed response" }));
  const wait = await page.wait({ text: '200 {"ms":100}' });
  return { wait, text: await page.text() };
}

export const tasks = {
  registration: task("/form", register, ({ wait, confirmation }) => {
    assert.deepEqual(wait, { met: true });
    assert.match(confirmation, /Registration confirmed\s+Confirmation ID registration-[1-9]\d*\b/);
  }),
  cart: task("/shop", shop, (states) => {
    assert.deepEqual(states, [
      { items: 0, dollars: 0, disabled: true },
      { items: 1, dollars: 8, disabled: false },
      { items: 2, dollars: 10, disabled: false },
      { items: 0, dollars: 0, disabled: true },
    ]);
  }),
  article: task(
    "/article",
    (context) => readTable(context, "Resting terns on 18 June, local time"),
    (rows) => {
      assert.deepEqual(rows, [
        ["06:00", "31", "5", "36"],
        ["07:00", "24", "12", "36"],
        ["08:00", "11", "25", "36"],
      ]);
      for (const [, pier, bank, total] of rows)
        assert.equal(Number(pier) + Number(bank), Number(total));
    },
  ),
  log: task(
    "/tables",
    (context) => readTable(context, "Log"),
    (rows) => {
      const ids = rows.map((row) => row[0]);
      assert.deepEqual(
        ids,
        Array.from({ length: 150 }, (_, i) => String(i + 1)),
      );
    },
  ),
  delayed: task("/slow?ms=100", delayed, ({ wait, text }) => {
    assert.deepEqual(wait, { met: true });
    assert.match(text, /200 \{"ms":100\}/);
  }),
};
