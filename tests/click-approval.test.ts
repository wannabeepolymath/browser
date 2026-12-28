import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { reviewText } from "../apps/desktop/agent-model";
import { classifyClick } from "../apps/service/policy";
import { type AgentSession, Runtime } from "../packages/browser-runtime";
import { client } from "./client";

const agent = { id: "sender" };
let runtime: Runtime, session: AgentSession, site: ReturnType<typeof Bun.serve>;
beforeAll(async () => {
  runtime = await Runtime.launch();
});
afterEach(async () => {
  await session?.close();
  await site.stop(true);
});
afterAll(async () => {
  await runtime?.close();
});

const send = '<button type="button" data-testid="go">Send</button>';
const delivered = ["pointerdown:go", "pointerup:go", "click:go"];

async function visit(html: string, policy: "normal" | "review link" = "normal") {
  site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(html, { headers: { "Content-Type": "text/html" } }),
  });
  session = await runtime.session(agent, {
    localOrigins: [site.url.origin],
    // The service browses ordinary links. Exercise the runtime's reviewed link path explicitly.
    classifyClick: (_url, _id, info) => (policy === "review link" ? "send" : classifyClick(info)),
  });
  const c = client(session, await session.open(), agent);
  // biome-ignore lint/complexity/useLiteralKeys: independent browser observations in tests
  const [page] = session["context"].pages();
  if (!page) throw Error("Missing page");
  await page.addInitScript(() => {
    for (const type of ["pointerdown", "pointerup", "click"]) {
      window.addEventListener(
        type,
        (event) => {
          const target = event.composedPath()[0] as Element;
          const input = JSON.parse(sessionStorage.input ?? "[]");
          input.push(`${type}:${target.getAttribute("data-testid") ?? target.localName}`);
          sessionStorage.input = JSON.stringify(input);
        },
        true,
      );
    }
  });
  await c.goto(site.url.origin);
  page.setDefaultTimeout(1500);
  const ref = (await c.observe())("go");
  const click = () => c.click(ref);
  const inputs = () => page.evaluate(() => JSON.parse(sessionStorage.input ?? "[]") as string[]);
  async function approve() {
    const result = await click().catch((e) => e);
    expect({ code: result?.code, input: await inputs() }).toEqual({
      code: "approval_required",
      input: [],
    });
    const review = session.pending;
    if (!review) throw Error("Missing review");
    session.approve(review, Date.now() + 15000);
    return review;
  }
  async function activate() {
    await click();
    expect(await inputs()).toEqual(delivered);
  }
  return { page, approve, click, inputs, activate };
}

for (const password of ["Send", "sample-password"]) {
  test(`Send requires approval when the password ${password === "Send" ? "matches" : "differs from"} its name`, async () => {
    const { approve, activate } = await visit(
      `<form><input type="password" value="${password}">${send}</form>`,
    );
    const review = await approve();
    expect(review.operation).toBe("send");
    expect(JSON.stringify(review)).not.toContain(password);
    await activate();
  });
}

test("Preview stays browsable beside a matching password", async () => {
  const { activate } = await visit(
    `<form><input type="password" value="Preview">${send.replace("Send", "Preview")}</form>`,
  );
  await activate();
});

const decision = `<form method="post" onsubmit="event.preventDefault()">
  <input type="hidden" name="token" value="initial">
  <button data-testid="go" name="decision" value="accept">Confirm</button></form>`;
for (const [attribute, value] of [
  ["value", "decline"],
  ["name", "override"],
] as const) {
  test(`changing the submitter ${attribute} requires fresh approval`, async () => {
    const { page, approve, activate } = await visit(decision);
    await approve();
    await page.locator("button").evaluate(
      (button, [key, next]) => {
        button.setAttribute(key, next);
      },
      [attribute, value] as const,
    );
    await approve();
    await activate();
  });
}

test("a rotated hidden token and submitter styling keep approval", async () => {
  const { page, approve, activate } = await visit(decision);
  await approve();
  await page.evaluate(() => {
    const token = document.querySelector("input");
    if (!token) throw Error("Missing token");
    token.value = "rotated";
    document.querySelector("button")?.classList.add("active");
  });
  await activate();
});

const draft = '<textarea name="draft">Meet at five</textarea>';
const shadow = (content: string) =>
  `<div><template shadowrootmode="open">${content}</template></div>`;
for (const location of ["light", "shadow"]) {
  test(`a formless shadow button rechecks a ${location} DOM draft`, async () => {
    const { page, approve, activate } = await visit(
      location === "light" ? draft + shadow(send) : shadow(draft + send),
    );
    await approve();
    await page.locator("textarea").fill("Meet at nine");
    await approve();
    await activate();
  });
}

const link = '<a href="/send" onclick="event.preventDefault()" data-testid="go">Send</a>';
for (const [name, open, close] of [
  ["dialog", "<dialog open>", "</dialog>"],
  ["role=dialog", '<div role="dialog">', "</div>"],
] as const) {
  test(`a reviewed link binds visible ${name} terms`, async () => {
    const { page, approve, activate } = await visit(
      `${open}<p>Transfer 50 to Alice</p>${link}${close}`,
      "review link",
    );
    const original = await approve();
    await page.locator("p").evaluate((p) => {
      p.textContent = "Transfer 5000 to Bob";
    });
    const replacement = await approve();
    expect(reviewText(original.details).text).toContain("Transfer 50 to Alice");
    expect(reviewText(replacement.details).text).toContain("Transfer 5000 to Bob");
    await activate();
  });
}

test("a reviewed link ignores edits outside its dialog", async () => {
  const { page, approve, activate } = await visit(
    `<input name="search" value="tea"><dialog open>Send order ${link}</dialog>`,
    "review link",
  );
  await approve();
  await page.locator("input").fill("coffee");
  await activate();
});

test("an unchanged reviewed link in a dialog activates once", async () => {
  const { approve, activate } = await visit(
    `<dialog open>Send order ${link}</dialog>`,
    "review link",
  );
  await approve();
  await activate();
});

const password = '<input type="password" value="private-passphrase">';
for (const where of ["outside", "inside"]) {
  test(`review masks an echoed password from ${where} the dialog`, async () => {
    const { approve, activate } = await visit(`
      ${where === "outside" ? password : ""}
      <dialog open>${where === "inside" ? password : ""}
      <p>Recipient Alice</p><span>private-passphrase</span>${send}</dialog>`);
    const text = reviewText((await approve()).details).text;
    expect(text).toContain("Recipient Alice");
    expect(text).not.toContain("private-passphrase");
    await activate();
  });
}

function expandingButton(coverLeft: number) {
  // Initial centre x=70 stays clear. After hover the centre moves to x=220.
  return `<button type="button" data-testid="go"
      style="position:fixed;left:20px;top:20px;width:100px;height:44px"
      onpointermove="this.style.width='400px'">Send</button>
    <div data-testid="cover" style="position:fixed;left:${coverLeft}px;top:20px;width:80px;height:44px">Help</div>`;
}

test("hover expansion cannot redirect an approved press to a cover", async () => {
  const { approve, click, inputs } = await visit(expandingButton(180));
  await approve();
  const success = await click().then(
    () => true,
    () => false,
  );
  expect(await inputs()).toEqual(success ? delivered : []);
});

test("hover expansion with a clear centre still clicks Send", async () => {
  const { approve, activate } = await visit(expandingButton(480));
  await approve();
  await activate();
});

for (const [name, style] of [
  ["translated", "transform:translateX(5px)"],
  ["centred", "position:fixed;left:50%;top:50%;transform:translate(-50%, -50%)"],
  ["bordered", "border:4px solid black;padding:6px"],
]) {
  test(`an approved button in a ${name} iframe activates once`, async () => {
    const { approve, activate } = await visit(
      `<iframe style="${style}" srcdoc='${send}'></iframe>`,
    );
    await approve();
    await activate();
  });
}

for (const parent of ["true", "false"]) {
  test(`aria-disabled=false enables Send under aria-disabled=${parent}`, async () => {
    const { page, approve, activate } = await visit(
      `<div role="group" aria-disabled="${parent}">${send.replace("<button", '<button aria-disabled="false"')}</div>`,
    );
    expect(await page.locator("button").isEnabled()).toBe(true);
    await approve();
    await activate();
  });
}

test("Send inherits aria-disabled without a nearer override", async () => {
  const { page, approve, click, inputs } = await visit(
    `<div role="group" aria-disabled="true">${send}</div>`,
  );
  expect(await page.locator("button").isEnabled()).toBe(false);
  await approve();
  await expect(click()).rejects.toBeInstanceOf(Error);
  expect(await inputs()).toEqual([]);
});
