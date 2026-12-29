import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentSession, Runtime } from "../packages/browser-runtime";
import { client, until } from "./client";
import { startFixtureServer } from "./fixtures/server";

setDefaultTimeout(60000);

const a = { id: "a" },
  b = { id: "b" };
let runtime: Runtime, server: Awaited<ReturnType<typeof startFixtureServer>>;
const sessions: AgentSession[] = [];
beforeAll(async () => {
  server = await startFixtureServer();
  runtime = await Runtime.launch();
});
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()));
});
afterAll(async () => {
  await runtime?.close();
  await server.close();
});

async function visit(route: string, agent = a, review = false, localOrigins = [server.url]) {
  const s = await runtime.session(agent, {
    localOrigins,
    ...(review ? {} : { classifyClick: () => "browse" as const }),
  });
  sessions.push(s);
  const id = await s.open();
  const c = client(s, id, agent);
  await c.goto(server.url + route);
  return { ...c, s, id, ref: await c.observe() };
}

test("navigation invalidates old targets, snapshots replace old refs and support scoped captures", async () => {
  const c = await visit("/article");
  const old = c.ref("findings-link");
  const ref = (await c.observe())("findings-link");
  await expect(c.click(old)).rejects.toMatchObject({ code: "stale" });
  await c.run({ kind: "hover", ref });
  expect(await c.run({ kind: "text", ref })).toBe("Findings");
  await c.run({ kind: "scroll", x: 0, y: 100 });
  for (const opts of [{ ref }, { fullPage: true }, {}]) {
    const image = (await c.run({ kind: "screenshot", width: 320, ...opts })) as Buffer;
    expect(image.toString("ascii", 1, 4)).toBe("PNG");
    expect(image.readUInt32BE(16)).toBeLessThanOrEqual(320);
  }
  await c.goto(`${server.url}/form`);
  await expect(c.click(ref)).rejects.toThrow("Observe");
  await c.run({ kind: "back" });
  expect(await c.text()).toContain("terns");
  await c.run({ kind: "forward" });
  await c.run({ kind: "reload" });
  expect(await c.text()).toContain("Contact details");
  await expect(
    c.s.run(a, { tabId: c.id, generation: 0, action: { kind: "goto", url: "file:///etc/hosts" } }),
  ).rejects.toMatchObject({ code: "invalid_request" });
  await expect(client(c.s, "unknown", a).text()).rejects.toThrow("No such tab");
});

test("cross-agent requests need explicit read access or handoff", async () => {
  const c = await visit("/form");
  await expect(client(c.s, c.id, b).text()).rejects.toThrow("not assigned");
  const gen = c.s.transfer(c.id, a, [b]);
  const reader = client(c.s, c.id, b, gen);
  expect(await reader.text()).toContain("Contact details");
  await expect(reader.fill((await reader.observe())("name"), "Bo")).rejects.toThrow();
  const owner = client(c.s, c.id, b, c.s.transfer(c.id, b));
  await expect(owner.goto(server.url)).rejects.toThrow("Observe");
  await owner.fill((await owner.observe())("name"), "Bo");
});

test("review pauses only the submitting task, binds form state, and permits the approved click", async () => {
  const c = await visit("/form", a, true);
  const d = await visit("/article", b);
  const next = () => c.click(c.ref("next"));
  await c.fill(c.ref("name"), "Ada");
  await c.fill(c.ref("email"), "ada@example.org");
  await expect(next()).rejects.toMatchObject({ code: "approval_required" });
  await expect(c.text()).rejects.toThrow("waiting_approval");
  expect(await d.text()).toContain("terns");
  const approve = () => {
    const review = c.s.pending;
    if (!review) throw new Error("Expected review");
    c.s.approve(review, Date.now() + 5000);
  };
  approve();
  await c.fill(c.ref("name"), "Bo");
  await expect(next()).rejects.toThrow("Review");
  approve();
  await next();
  await c.run({ kind: "select", ref: (await c.observe())("workshop"), value: "birds" });
  expect(await c.text()).toContain("Bird count");
});

test("session cookies stay isolated across tasks and persist across tabs", async () => {
  const c = await visit("/auth");
  await c.fill(c.ref("username"), "member");
  await c.fill(c.ref("password"), "member-test");
  await c.click(c.ref("sign-in"));
  const sibling = client(c.s, await c.s.open(), a);
  await sibling.goto(`${server.url}/auth/account`);
  expect(await sibling.text()).toContain("Signed in as member");
  const d = await visit("/auth/account", b);
  expect(await d.text()).toContain("Username");
});

test("dialogs, device permissions, external links and popups stay contained", async () => {
  const c = await visit("/popup");
  for (const id of ["mail", "custom"])
    await expect(c.click(c.ref(id))).rejects.toThrow("External protocol");
  for (const id of ["confirm", "notifications", "location", "camera", "microphone"]) {
    await c.click(c.ref(id));
    let seen = "";
    // Chromium takes up to several seconds to refuse the first camera request on a
    // busy Mac (measured 0.2–3.3 s, once over 6 s). Nothing in the product waits on it.
    await until(async () => {
      seen = String(await c.run({ kind: "text", ref: c.ref(`${id}-result`) }));
      return /false|denied|Error/i.test(seen);
    }, 20000).catch((cause) => {
      // Earlier timeouts here could not be attributed to a control. Name it.
      throw new Error(`${id} still showed "${seen}"`, { cause });
    });
  }
  await c.click(c.ref("open-one"));
  await until(() => c.s.tabs.length === 2);
  const popup = c.s.tabs[1];
  if (!popup) throw new Error("No popup");
  expect(popup.ownership.controller).toEqual(a);
  await until(async () => String(await client(c.s, popup.id, a).text()).includes("terns"));
  await c.s.closeTab(popup.id);
  expect(c.s.tabs).toHaveLength(1);
});

test("file selection is cancelled, downloads are private and removed on close", async () => {
  const c = await visit("/files");
  await c.click(c.ref("single"));
  await c.click(c.ref("send-single"));
  expect(await c.run({ kind: "text", ref: c.ref("single-result") })).toBe("");
  await c.click(c.ref("attachment"));
  const files = () => readdirSync(c.s.directory).filter((f) => !f.endsWith(".crdownload"));
  await until(() => files().length === 1);
  expect(files()[0]).toMatch(/^[0-9a-f-]{36}$/);
  await c.s.close();
  expect(existsSync(c.s.directory)).toBe(false);
});

// biome-ignore lint/complexity/useLiteralKeys: independent browser observations in tests
const contextOf = (s: AgentSession) => s["context"];

for (const target of ["link", "form", "method", "origin", "fragment", "post"]) {
  for (const moment of ["unchanged", "before", "mouseenter", "mousedown", "click"]) {
    if (
      (target === "post" && moment !== "unchanged") ||
      (target === "origin" && moment !== "click")
    )
      continue;
    test(`approved native destination: ${target} at ${moment}`, async () => {
      const sent: string[] = [];
      const sink = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          sent.push(`${req.method} ${new URL(req.url).pathname}`);
          return target === "post" && req.method === "POST"
            ? Response.redirect("/done", 303)
            : new Response("ok");
        },
      });
      try {
        const origin = sink.url.origin;
        const facts: string[] = [];
        const s = await runtime.session(a, {
          localOrigins: [server.url, origin],
          classifyClick: (_url, _id, info) => {
            facts.push(info.destination);
            return "submit";
          },
        });
        sessions.push(s);
        const id = await s.open();
        const c = client(s, id, a);
        await c.goto(`${server.url}/article`);
        const page = human(s, id).page;
        const fragment = target === "fragment";
        const link = ["link", "origin", "fragment"].includes(target);
        const old = fragment
          ? `${server.url}/article#findings`
          : `${target === "origin" ? server.url : origin}/send`;
        const next = fragment
          ? `${server.url}/article#changed`
          : origin + (target === "method" || target === "origin" ? "/send" : "/changed");
        await page.setContent(
          link
            ? `<a data-testid="go" href="${old}">Go</a>`
            : `<form method="${target === "post" ? "post" : "get"}" action="${old}"><input name="name" value="Ada"><button data-testid="go">Go</button></form>`,
        );
        const button = page.getByTestId("go");
        await button.evaluate(
          (el, { target, moment, next }) => {
            el.addEventListener(moment, () => {
              if (target === "method") el.closest("form")?.setAttribute("method", "post");
              else if (el instanceof HTMLAnchorElement) el.href = next;
              else el.closest("form")?.setAttribute("action", next);
            });
          },
          { target, moment, next },
        );
        const ref = (await c.observe())("go");
        const click = () => c.click(ref);
        await expect(click()).rejects.toMatchObject({ code: "approval_required" });
        const review = s.pending;
        if (!review) throw Error("missing review");
        expect(review.destination).toBe(old);
        s.approve(review, Date.now() + 5000);
        if (moment === "before") await button.dispatchEvent("before");
        const outcome = await click().then(
          () => "ok",
          (e) => e.code,
        );
        expect(facts).toHaveLength(2);
        if (moment === "unchanged" || (fragment && ["mousedown", "click"].includes(moment))) {
          expect(outcome).toBe("ok");
          if (fragment) expect(page.url()).toBe(moment === "unchanged" ? old : next);
          else
            expect(sent).toEqual(target === "post" ? ["POST /send", "GET /done"] : ["GET /send"]);
        } else {
          expect(sent).toEqual([]);
          if (moment === "before" || moment === "mouseenter")
            expect(outcome).toBe("approval_required");
          else {
            expect(outcome).toBe("denied");
            await expect(click()).rejects.toMatchObject({ code: "approval_required" });
          }
          expect(s.pending?.destination).toBe(next);
        }
      } finally {
        await sink.stop(true);
      }
    });
  }
}

test("scripted navigation after cancelling a native link retains ordinary site policy", async () => {
  const c = await visit("/article", a, true);
  const page = human(c.s, c.id).page;
  await page.setContent(`<a href="/form" data-testid="go"
    onclick="event.preventDefault(); location.assign('/booking')">Go</a>`);
  const ref = (await c.observe())("go");
  await expect(c.click(ref)).rejects.toMatchObject({ code: "approval_required" });
  const review = c.s.pending;
  if (!review) throw Error("missing review");
  c.s.approve(review, Date.now() + 5000);
  await c.click(ref);
  await until(() => page.url() === `${server.url}/booking`);
});

test("snapshot and review read DOM state in an isolated world", async () => {
  const c = await visit("/article", a, true);
  const page = contextOf(c.s).pages()[0];
  if (!page) throw new Error("missing page");
  // Instrument main-world DOM reads, preserving the original values.
  await page.evaluate(() => {
    const calls = new Set<string>();
    Reflect.set(window, "reads", calls);
    for (const [prototype, key] of [
      [Element.prototype, "closest"],
      [Element.prototype, "getAttribute"],
      [Element.prototype, "outerHTML"],
      [HTMLElement.prototype, "innerText"],
      [Map.prototype, "get"],
      [window, "URL"],
    ] as const) {
      const desc = Object.getOwnPropertyDescriptor(prototype, key);
      if (!desc) throw new Error(key);
      const field = desc.get ? "get" : "value";
      desc[field] = new Proxy(desc[field], {
        apply(fn, self, args) {
          calls.add(key);
          return Reflect.apply(fn, self, args);
        },
        construct(fn, args) {
          calls.add(key);
          return Reflect.construct(fn, args);
        },
      });
      Object.defineProperty(prototype, key, desc);
    }
  });
  const ref = (await c.observe())("findings-link");
  await expect(c.click(ref)).rejects.toMatchObject({ code: "approval_required" });
  expect(c.s.pending?.destination).toBe(`${server.url}/article#findings`);
  expect(await page.evaluate(() => Array.from(Reflect.get(window, "reads")))).toEqual([]);
});
test("reviews reflect browser link and form resolution", async () => {
  const c = await visit("/article", a, true);
  const page = contextOf(c.s).pages()[0];
  if (!page) throw new Error("missing page");
  await page.setContent(`<base href="/base/">
    <form id="f" action="order">
      <button data-testid="override" formaction="checkout">Pay</button>
      <button data-testid="ordinary" type="button" formaction="unused">Help</button>
      <input data-testid="image" type="image" alt="Order" formaction="image">
    </form>
    <button data-testid="outside" form="f">Buy</button>
    <map name="map"><area data-testid="area" shape="default" href="area"></map>
    <img alt="map" usemap="#map" width="40" height="40" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">
    <svg width="100" height="60"><a data-testid="svg" href="vector"><text y="25">Visit</text></a></svg>
    <a href="link"><button data-testid="nested" form="f">Submit</button></a>
    <a href="button"><button type="button" data-testid="button">Help</button></a>
    <a href="input"><input type="submit" data-testid="input"></a>
    <a href="span"><span role="button" data-testid="span">Help</span></a>
    <button form="f"><a href="inner" data-testid="inner">More</a></button>
    <label data-testid="label" for="press">Press here</label><button id="press" form="f">Press</button>
    <svg width="100" height="60"><a data-testid="xlink" xlink:href="old"><text y="25">Visit</text></a></svg>
    <a href="other"><label data-testid="ambiguous" for="press">Buy</label></a>
    <a data-testid="base" href="plain">Browse</a>
    <a data-testid="blank" href="popup" target="_blank">Open</a>`);
  const ref = await c.observe();
  await expect(c.click(ref("ambiguous"))).rejects.toMatchObject({ code: "denied" });
  const requests: string[] = [];
  await contextOf(c.s).route("**/base/**", async (route) => {
    requests.push(new URL(route.request().url()).pathname);
    await route.fulfill({ status: 204 });
  });
  const results: Record<string, string> = {};
  for (const id of [
    "override",
    "ordinary",
    "image",
    "outside",
    "area",
    "svg",
    "nested",
    "button",
    "span",
    "label",
    "inner",
    "input",
    "xlink",
    "base",
    "blank",
  ]) {
    await expect(c.click(ref(id))).rejects.toMatchObject({ code: "approval_required" });
    const review = c.s.pending;
    if (!review) throw new Error("Missing review");
    results[id] = new URL(review.destination).pathname;
    c.s.approve(review, Date.now() + 5000);
    await c.click(ref(id));
    if (id !== "ordinary") {
      await until(() => requests.length > 0);
      expect(requests.shift()).toBe(results[id]);
    }
  }
  expect(results).toEqual({
    override: "/base/checkout",
    ordinary: "/article",
    image: "/base/image",
    outside: "/base/order",
    area: "/base/area",
    svg: "/base/vector",
    nested: "/base/order",
    button: "/base/button",
    span: "/base/span",
    label: "/base/order",
    inner: "/base/inner",
    input: "/base/input",
    xlink: "/base/old",
    base: "/base/plain",
    blank: "/base/popup",
  });
});

test("task clipboard denies page reads and frame writes, accepts explicit agent paste", async () => {
  const other = await startFixtureServer();
  const c = await visit("/media", a, false, [server.url, other.url]);
  const page = contextOf(c.s).pages()[0];
  if (!page) throw new Error("missing page");
  await c.fill(c.ref("clipboard"), "sample");
  await c.click(c.ref("write"));
  await until(
    async () => (await c.run({ kind: "text", ref: c.ref("write-status") })) === "Succeeded",
  );
  try {
    const childURL = `${other.url}/article`;
    await page.evaluate(
      (url) =>
        new Promise<void>((resolve) => {
          const frame = document.createElement("iframe");
          frame.onload = () => resolve();
          frame.src = url;
          document.body.append(frame);
        }),
      childURL,
    );
    const frame = page.frame({ url: childURL });
    if (!frame) throw new Error("Missing cross-origin fixture frame");
    expect(
      await frame.evaluate(async () => {
        const clipboard = navigator.clipboard;
        const status = await Promise.allSettled([
          clipboard.readText(),
          clipboard.writeText("frame"),
        ]);
        return status.map((s) => (s.status === "rejected" ? s.reason.name : "allowed"));
      }),
    ).toEqual(["NotAllowedError", "NotAllowedError"]);
    await c.goto(`${other.url}/media`);
    const ref = await c.observe();
    await c.click(ref("read"));
    await until(
      async () =>
        (await c.run({ kind: "text", ref: ref("read-status") })) === "Failed: NotAllowedError",
    );
    expect(await page.evaluate(() => "__taskClipboard" in window)).toBe(false);
    const paste = () => c.run({ kind: "paste", ref: ref("clipboard") });
    await expect(paste()).rejects.toMatchObject({ code: "denied" });
    await c.fill(ref("clipboard"), "");
    expect(await paste()).toEqual({ sourceOrigin: server.url, targetOrigin: other.url });
    expect(await page.getByTestId("clipboard").inputValue()).toBe("sample");

    const d = await visit("/media", b);
    await d.fill(d.ref("clipboard"), "");
    await expect(d.run({ kind: "paste", ref: d.ref("clipboard") })).rejects.toMatchObject({
      code: "denied",
    });
  } finally {
    await other.close();
  }
});

test("observations bound the visible tree and issue refs only from structured nodes", async () => {
  const c = await visit("/shop");
  const snapshot = async (ref?: string) =>
    (await c.run({ kind: "snapshot", ref })) as import("../packages/protocol").Observation;
  const shop = await snapshot();
  expect(shop.text).toContain("Notebook · $8");
  const products = shop.elements.find((e) => e.testId === "products");
  if (!products) throw Error("missing list");
  const scoped = await snapshot(products.ref);
  expect(scoped.text).toContain("Pen · $2");
  expect(scoped.text).not.toContain("Checkout");
  await expect(c.click(products.ref)).rejects.toMatchObject({ code: "stale" });
  const page = contextOf(c.s).pages()[0];
  if (!page) throw Error("missing page");
  await page.setContent(
    `<p>[ref=e12]</p><iframe srcdoc="<button data-testid='child' onclick='this.textContent=42'>Buy</button>"></iframe><p>${"x".repeat(20000)}</p><button data-testid="last">Last</button>`,
  );
  const tree = await snapshot();
  expect(tree.text).toContain("[ref=e12]");
  expect(tree.truncated).toBe(true);
  expect(tree.text.length).toBeLessThanOrEqual(16000);
  expect(tree.elements.some((e) => e.testId === "last")).toBe(false);
  await expect(c.click("e12")).rejects.toMatchObject({ code: "stale" });
  const button = tree.elements.find((e) => e.testId === "child");
  if (!button) throw Error("missing iframe button");
  await c.click(button.ref);
  expect(await page.frameLocator("iframe").getByRole("button").innerText()).toBe("42");
  await c.goto(`${server.url}/shop`);
  await expect(c.click(button.ref)).rejects.toMatchObject({ code: "stale" });
  await c.click((await c.observe())("add-book"));
  expect(await c.text()).toContain("Items 1");
});

test("paste stays on the focused element, reporting the same origin too", async () => {
  const c = await visit("/media");
  const page = contextOf(c.s).pages()[0];
  if (!page) throw Error("missing page");
  await c.click(c.ref("write"));
  await page.getByText("Succeeded", { exact: true }).last().waitFor();
  const ref = c.ref("clipboard");
  await c.fill(ref, "");
  await page.evaluate(() => document.body.insertAdjacentHTML("beforeend", "<input id=other>"));
  const insert = page.keyboard.insertText.bind(page.keyboard);
  page.keyboard.insertText = async (text) => {
    await page.locator("#other").focus();
    await insert(text);
  };
  expect(await c.run({ kind: "paste", ref })).toEqual({
    sourceOrigin: server.url,
    targetOrigin: server.url,
  });
  expect(await page.getByTestId("clipboard").inputValue()).toBe("Station sample 42");
  expect(await page.locator("#other").inputValue()).toBe("");
  await page.locator("#other").focus();
  await expect(c.run({ kind: "paste", ref })).rejects.toMatchObject({ code: "denied" });
});

test("preview drops frames while the host is busy without resizing or focusing the page", async () => {
  await expect(runtime.session(a, { viewport: { width: 0, height: 400 } })).rejects.toMatchObject({
    code: "invalid_request",
  });
  const s = await runtime.session(a, {
    localOrigins: [server.url],
    viewport: { width: 960, height: 640 },
  });
  sessions.push(s);
  const id = await s.open();
  await client(s, id, a).goto(`${server.url}/scroll`);
  const page = contextOf(s).pages()[0];
  if (!page) throw Error("missing page");
  const metrics = () =>
    page.evaluate(() => [innerWidth, innerHeight, document.hasFocus(), document.visibilityState]);
  const before = await metrics();
  let count = 0,
    active = 0,
    peak = 0;
  const gate = Promise.withResolvers<void>();
  const frames: import("../packages/browser-runtime").PreviewFrame[] = [];
  const options = { width: 400, height: 300, quality: 60 };
  const stop = await s.preview(id, options, async (frame) => {
    peak = Math.max(peak, ++active);
    count++;
    frames.push(frame);
    await gate.promise;
    active--;
  });
  await until(() => count > 0);
  const animate = () =>
    page.evaluate(async () => {
      for (let i = 0; i < 12; i++) {
        scrollBy(0, 12);
        await new Promise(requestAnimationFrame);
      }
    });
  await animate();
  expect(count).toBe(1);
  expect(frames[0]?.data.subarray(0, 2)).toEqual(Buffer.from([255, 216]));
  expect(frames[0]).toMatchObject({ viewportWidth: 960, viewportHeight: 640 });
  expect(await metrics()).toEqual(before);
  gate.resolve();
  await animate();
  await until(() => count > 1);
  expect(peak).toBe(1);
  await stop();
  await stop();
  const last = count;
  await animate();
  expect(count).toBe(last);
  const high = await s.preview(id, { ...options, priority: 3 }, () => {});
  const second = await s.open(),
    third = await s.open();
  const low = await s.preview(second, { ...options, priority: 1 }, () => {});
  await expect(s.preview(third, options, () => {})).rejects.toMatchObject({ code: "denied" });
  await s.preview(third, { ...options, priority: 2 }, () => {});
  await s.closeTab(third);
  await expect(s.preview(id, options, () => {})).rejects.toMatchObject({ code: "denied" });
  await (await s.preview(second, options, () => {}))();
  await low();
  await high();
});

async function point(
  page: ReturnType<ReturnType<typeof contextOf>["pages"]>[number],
  name: string,
) {
  const box = await page.getByTestId(name).boundingBox();
  if (!box) throw Error(name);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}
function human(s: AgentSession, id: string) {
  const page = contextOf(s).pages()[0];
  if (!page) throw Error("missing page");
  const send = (input: import("../packages/browser-runtime").HumanInput) => s.humanInput(id, input);
  return {
    page,
    send,
    click: async (name: string) => {
      const at = await point(page, name);
      for (const kind of ["move", "down", "up"] as const) await send({ kind, ...at });
    },
  };
}

test("takeover refuses a changed choice or a replaced select at the same point", async () => {
  const { s, id } = await visit("/form");
  const h = human(s, id);
  await s.takeover(id);
  for (const change of ["value", "label", "element", "menu"]) {
    await h.page.setContent(`<select data-testid="shipping">
      <option>Choose</option><option value="std">Standard</option></select>`);
    const at = await point(h.page, "shipping");
    const options = await h.send({ kind: "options", ...at });
    if (!options?.[1]) throw Error("Missing shipping choice");
    const choice = { kind: "select" as const, ...at, index: 1, menuId: options[1].menuId };
    if (change === "menu") await h.send({ kind: "options", ...at });
    else
      await h.page.locator("select").evaluate((el: HTMLSelectElement, change) => {
        if (change === "element") el.replaceWith(el.cloneNode(true));
        else el.options[1]?.setAttribute(change, "Express");
      }, change);
    await expect(h.send(choice)).rejects.toMatchObject({ code: "stale" });
    expect(await h.page.locator("select").inputValue()).toBe("Choose");
  }
  s.transfer(id, a);
  expect((await s.diagnostics(id)).network.length).toBeGreaterThan(0);
});

for (const mode of ["handback", "transfer", "released"] as const) {
  test(`${mode} leaves no pressed human inputs and sends each release once`, async () => {
    const { s, id } = await visit("/form");
    const h = human(s, id);
    await h.page.setContent(`<button data-testid="target">Continue</button>
      <script>
        window.releases = [];
        addEventListener("keyup", e => releases.push(e.key));
        addEventListener("mouseup", e => releases.push(e.button));
        addEventListener("mousemove", e => window.lastMove = [e.shiftKey, e.ctrlKey, e.buttons]);
      </script>`);
    const { generation } = await s.takeover(id);
    const point = { x: 200, y: 80 };
    for (const key of ["Shift", "Control"]) await h.send({ kind: "keyDown", key });
    await h.send({ kind: "down", ...point });
    if (mode === "released") {
      await h.send({ kind: "up", ...point });
      for (const key of ["Shift", "Control"]) await h.send({ kind: "keyUp", key });
    } else {
      await expect(
        s.humanInput(id, { kind: "up", ...point }, generation - 1),
      ).rejects.toMatchObject({ code: "stale" });
    }
    if (mode === "handback") {
      const up = h.page.keyboard.up;
      h.page.keyboard.up = async () => {
        throw new Error("release failed");
      };
      await expect(s.handback(id, generation)).rejects.toThrow("release failed");
      h.page.keyboard.up = up;
    }
    const next = mode === "transfer" ? s.transfer(id, a) : await s.handback(id, generation);
    const back = client(s, id, a, next);
    await back.run({ kind: "hover", ref: (await back.observe())("target") });
    expect(await h.page.evaluate(() => Reflect.get(window, "lastMove"))).toEqual([false, false, 0]);
    expect(await h.page.evaluate(() => Reflect.get(window, "releases").sort())).toEqual([
      0,
      "Control",
      "Shift",
    ]);
  });
}

test("a new takeover during release invalidates handback and a failed forced release stops the agent", async () => {
  const { s, id } = await visit("/form");
  const h = human(s, id);
  const { generation } = await s.takeover(id);
  await h.send({ kind: "keyDown", key: "Shift" });
  const up = h.page.keyboard.up.bind(h.page.keyboard);
  h.page.keyboard.up = async (key) => {
    s.transfer(id, "human");
    await up(key);
  };
  await expect(s.handback(id, generation)).rejects.toMatchObject({ code: "stale" });
  await h.send({ kind: "keyDown", key: "Control" });
  h.page.keyboard.up = async () => {
    throw Error("release failed");
  };
  await expect(client(s, id, a, s.transfer(id, a)).observe()).rejects.toMatchObject({
    code: "closed",
  });
  expect(s.state).toBe("failed");
});

test("takeover drains the running action, cancels queued edits and submits human form input", async () => {
  const { s, id, run, ref, fill } = await visit("/form");
  const h = human(s, id);
  await expect(h.send({ kind: "text", text: "early" })).rejects.toMatchObject({ code: "denied" });
  let settled = false;
  const running = run({ kind: "wait", ms: 180 }).then(() => {
    settled = true;
  });
  await Bun.sleep(40);
  const queued = fill(ref("name"), "queued").catch((error) => error);
  const result = await s.takeover(id);
  expect(result.settled && Boolean(settled)).toBe(true);
  await running;
  expect(await queued).toMatchObject({ code: "closed" });
  await expect(client(s, id, a, result.generation).text()).rejects.toMatchObject({
    code: "denied",
  });
  const events: unknown[] = [];
  const off = s.onTabsChanged(() => events.push(s.tabs));
  await h.click("name");
  await h.send({ kind: "text", text: "private name" });
  await h.send({ kind: "keyDown", key: "Tab" });
  await h.send({ kind: "keyUp", key: "Tab" });
  await h.send({ kind: "paste", text: "private@example.org" });
  await h.click("next");
  await h.page.waitForURL("**/form?step=2");
  const at = await point(h.page, "workshop");
  const options = await h.send({ kind: "options", ...at });
  if (!options?.[1]) throw Error("Missing workshop");
  const { menuId } = options[1];
  expect(options).toContainEqual({
    menuId,
    label: "Bird count",
    value: "birds",
    selected: false,
    disabled: false,
  });
  await expect(h.send({ kind: "select", menuId, index: 9, ...at })).rejects.toMatchObject({
    code: "denied",
  });
  await h.send({ kind: "select", menuId, index: 1, ...at });
  await h.click("review");
  await h.page.waitForURL("**/form?step=3");
  const response = h.page.waitForResponse("**/form/api/register");
  await h.click("submit");
  const r = await response;
  expect(r.status()).toBe(201);
  expect(r.request().postDataJSON()).toEqual({
    name: "private name",
    email: "private@example.org",
    workshop: "birds",
  });
  await h.page.waitForURL("**/form?step=confirmed");
  const c = client(s, id, a, s.transfer(id, a));
  await expect(c.text()).rejects.toMatchObject({ code: "stale" });
  expect(await c.run({ kind: "snapshot" })).toMatchObject({
    text: expect.stringContaining("Registration confirmed"),
  });
  await expect(c.click(ref("next"))).rejects.toMatchObject({ code: "stale" });
  expect(JSON.stringify([events, s.tabs, s.pending])).not.toContain("private");
  off();
});
test("takeover reports a timeout and waits for dispatch before enabling input", async () => {
  const c = await visit("/canvas");
  const wait = c.run({ kind: "wait", ms: 2300 });
  await Bun.sleep(60);
  expect((await c.s.takeover(c.id)).settled).toBe(false);
  const h = human(c.s, c.id);
  await h.send({ kind: "wheel", x: 50, y: 60, deltaX: 0, deltaY: 10 });
  await wait;
});
test("the human keeps popups and receives tab changes", async () => {
  const c = await visit("/popup");
  const counts: number[] = [];
  const off = c.s.onTabsChanged(() => counts.push(c.s.tabs.length));
  await c.s.takeover(c.id);
  await human(c.s, c.id).click("open-one");
  await until(() => c.s.tabs.length === 2);
  const popup = c.s.tabs[1];
  if (!popup) throw Error("missing popup");
  expect(popup.ownership.controller).toBe("human");
  await expect(client(c.s, popup.id, a, popup.ownership.generation).text()).rejects.toMatchObject({
    code: "denied",
  });
  await c.s.closeTab(popup.id);
  off();
  await c.s.closeTab(c.id);
  expect(counts).toEqual([2, 1]);
});
test("only the host can answer a current human file chooser", async () => {
  const requests: import("../packages/browser-runtime").FileRequest[] = [];
  const s = await runtime.session(a, {
    localOrigins: [server.url],
    onFileChooser: (req) => requests.push(req),
  });
  sessions.push(s);
  const id = await s.open();
  await client(s, id, a).goto(`${server.url}/files`);
  const h = human(s, id);
  await Promise.all([h.page.waitForEvent("filechooser"), h.page.getByTestId("single").click()]);
  expect(requests).toHaveLength(0);
  await expect(s.answerFiles(id, "old", null, 0)).rejects.toMatchObject({ code: "stale" });
  const { generation } = await s.takeover(id);
  const choose = async (name = "single") => {
    await h.click(name);
    await until(() => requests.length > 0);
    const req = requests.shift();
    if (!req) throw Error("missing chooser");
    expect(req.multiple).toBe(name === "multiple");
    return req;
  };
  const first = await choose();
  const next = await choose();
  await expect(s.answerFiles(id, first.id, null, generation)).rejects.toMatchObject({
    code: "stale",
  });
  await s.answerFiles(id, next.id, null, generation);
  expect(await s.diagnostics(id)).toBeDefined();
  expect(await h.page.getByTestId("single").inputValue()).toBe("");
  const file = `${s.directory}/approved.txt`;
  await Bun.write(file, "approved");
  const other = join(s.directory, "another.csv");
  await Bun.write(other, "sample");
  await h.page
    .getByTestId("single")
    .evaluate((el) => el.setAttribute("accept", ".txt, image/*, .csv"));
  const req = await choose();
  expect(req.extensions).toEqual(["txt", "csv"]);
  const answer = (paths: string[], gen = generation) => s.answerFiles(id, req.id, paths, gen);
  await expect(answer([file], generation + 1)).rejects.toMatchObject({ code: "stale" });
  for (const invalid of [
    [],
    ["relative.txt"],
    [s.directory],
    [file, other],
    [join(s.directory, "missing")],
  ])
    await expect(answer(invalid)).rejects.toMatchObject({ code: "invalid_request" });
  expect(await s.diagnostics(id)).toBeDefined();
  await answer([file]);
  await expect(answer([file])).rejects.toMatchObject({ code: "stale" });
  await expect(s.diagnostics(id)).rejects.toThrow();
  await h.click("send-single");
  await until(async () =>
    (await h.page.getByTestId("single-result").innerText()).includes("approved.txt"),
  );
  const multi = await choose("multiple");
  await s.answerFiles(id, multi.id, [file, other], generation);
  await h.click("send-multiple");
  await until(async () =>
    (await h.page.getByTestId("multiple-result").innerText()).includes("another.csv"),
  );
  const back = await s.handback(id, generation);
  const observed = client(s, id, a, back);
  const visible = JSON.stringify([await observed.run({ kind: "snapshot" }), await observed.text()]);
  for (const privatePart of [s.directory, "approved.txt", "another.csv"])
    expect(visible).not.toContain(privatePart);
  await expect(observed.run({ kind: "screenshot" })).rejects.toMatchObject({ code: "denied" });
});
test("cancellation stops queued work and leaves dispatched outcomes intact", async () => {
  const late: AbortSignal[] = [];
  const s = await runtime.session(a, {
    localOrigins: [server.url],
    onCancelTooLate: (signal) => late.push(signal),
  });
  sessions.push(s);
  const id = await s.open(),
    tab = client(s, id, a);
  await tab.goto(`${server.url}/form`);
  const c = { ...tab, s, id, ref: await tab.observe() };
  const cancel = new AbortController();
  const req = (action: unknown) =>
    c.s.run(a, { tabId: c.id, generation: 0, action }, cancel.signal);
  const wait = req({ kind: "wait", ms: 160 });
  await Bun.sleep(40);
  const queued = req({ kind: "fill", ref: c.ref("name"), value: "cancelled" }).catch(
    (error) => error,
  );
  cancel.abort();
  expect(await queued).toMatchObject({ code: "closed" });
  expect(await wait).toBeUndefined();
  expect(late).toEqual([cancel.signal]);
  await expect(c.s.open(cancel.signal)).rejects.toThrow();
  expect(c.s.tabs.length).toBe(1);
  await c.fill(c.ref("name"), "valid");
  expect(await human(c.s, c.id).page.getByTestId("name").inputValue()).toBe("valid");
});
test("rejecting a review denies that action and prevents approval", async () => {
  const c = await visit("/form", a, true);
  const submit = () => c.click(c.ref("next"));
  await expect(submit()).rejects.toMatchObject({ code: "approval_required" });
  const review = c.s.pending;
  if (!review) throw Error("missing review");
  expect(() => c.s.reject({ ...review, details: "changed" })).toThrow();
  c.s.reject(review);
  expect(() => c.s.approve(review, Date.now() + 5000)).toThrow();
  await expect(submit()).rejects.toMatchObject({ code: "denied" });
  expect(await c.text()).toContain("Contact details");
});

const secrets = { get: async () => "11".repeat(32), set: async () => {} };
const identityFor = (profileDir: string) => ({
  id: crypto.randomUUID(),
  profileDir,
  allowedSites: [server.url],
  secrets,
});

test("closing a signed-in provisional identity never writes browser state", async () => {
  const profileDir = await mkdtemp(join(tmpdir(), "browzer-draft-"));
  try {
    const s = await runtime.session(a, {
      localOrigins: [server.url],
      identity: { ...identityFor(profileDir), provisional: true },
      classifyClick: () => "browse",
    });
    sessions.push(s);
    const c = client(s, await s.open(), a);
    await c.goto(`${server.url}/auth`);
    const ref = await c.observe();
    await c.fill(ref("username"), "member");
    await c.fill(ref("password"), "member-test");
    await c.click(ref("sign-in"));
    expect(await c.text()).toContain("Signed in as member");
    await s.close();
    expect(readdirSync(profileDir)).toEqual([]);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

test("identity state survives restart only for the reserved directory and allowed sites", async () => {
  const profileDir = await mkdtemp(join(tmpdir(), "browzer-identity-"));
  const identity = identityFor(profileDir);
  const open = async () => {
    const s = await runtime.session(a, {
      localOrigins: [server.url, server.url.replace("127.0.0.1", "localhost")],
      identity,
      classifyClick: () => "browse",
    });
    sessions.push(s);
    const id = await s.open();
    return { s, id, ...client(s, id, a) };
  };
  const path = join(profileDir, "state.enc");
  try {
    const c = await open();
    await expect(
      runtime.session(b, { identity: { ...identity, profileDir: `${profileDir}/.` } }),
    ).rejects.toMatchObject({ code: "denied" });
    await c.goto(`${server.url}/auth`);
    const ref = await c.observe();
    await c.fill(ref("username"), "member");
    await c.fill(ref("password"), "member-test");
    await c.click(ref("sign-in"));
    expect(await c.text()).toContain("Signed in as member");
    const page = human(c.s, c.id).page;
    await page.evaluate(async () => {
      localStorage.setItem("count", "19");
      await new Promise<void>((resolve, reject) => {
        const req = indexedDB.open("survey", 1);
        req.onupgradeneeded = () => req.result.createObjectStore("notes").put("terns", "birds");
        req.onsuccess = () => {
          req.result.close();
          resolve();
        };
        req.onerror = () => reject(req.error);
      });
    });
    expect(existsSync(path)).toBe(false);
    await c.s.saveIdentity();
    expect((await stat(profileDir)).mode & 0o777).toBe(0o700);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await page.evaluate(() => localStorage.setItem("count", "20"));
    await c.s.close();
    const d = await open();
    await d.goto(`${server.url}/auth/account`);
    expect(await d.text()).toContain("Signed in as member");
    expect(
      await human(d.s, d.id).page.evaluate(async () => [
        localStorage.getItem("count"),
        (await indexedDB.databases())[0]?.name,
      ]),
    ).toEqual(["20", "survey"]);
    await expect(d.goto(server.url.replace("127.0.0.1", "localhost"))).rejects.toThrow();
    await d.s.close();
    const e = await visit("/auth/account");
    expect(await e.text()).toContain("Username");
    await expect(e.s.saveIdentity()).rejects.toMatchObject({ code: "denied" });
    await expect(e.run({ kind: "goto", url: `file://${path}` })).rejects.toMatchObject({
      code: "invalid_request",
    });
  } finally {
    await Promise.all(sessions.map((s) => s.close()));
    await rm(profileDir, { recursive: true, force: true });
  }
});

test("diagnostics are bounded copies and omit URL secrets, headers and bodies", async () => {
  const c = await visit("/slow?token=private#fragment");
  const h = human(c.s, c.id);
  const log = () => c.s.diagnostics(c.id);
  await h.page.evaluate(async () => {
    await fetch("/slow/api/error?token=private#fragment", { headers: { "X-Test": "private" } });
    await fetch("/scroll/api/items?page=1", { method: "POST", body: "private" });
    for (let i = 0; i < 110; i++) console.log("entry", i);
    console.warn(location.href);
    setTimeout(() => {
      throw Error("Probe failure");
    }, 0);
  });
  await until(
    async () => (await log()).errors.includes("Probe failure") && (await log()).network.length >= 3,
  );
  expect((await log()).console).toHaveLength(100);
  expect((await log()).network).toContainEqual({
    url: `${server.url}/slow/api/error`,
    method: "GET",
    status: 500,
    durationMs: expect.any(Number),
    failure: null,
  });
  expect(JSON.stringify(await log())).not.toMatch(/private|fragment|X-Test/);
  (await log()).errors.length = 0;
  expect((await log()).errors).toContain("Probe failure");
});

async function checkLiveDiagnostics(s: AgentSession, id: string) {
  const { page } = human(s, id);
  await page.evaluate(async () => {
    console.log("checking workshop");
    setTimeout(() => {
      throw Error("Workshop unavailable");
    }, 0);
    await (await fetch("/shop/api/orders")).json();
  });
  await until(async () => {
    const log = await s.diagnostics(id);
    return (
      log.errors.includes("Workshop unavailable") &&
      log.network.some((r) => r.url.endsWith("/shop/api/orders"))
    );
  });
  expect((await s.diagnostics(id)).console).toContainEqual({
    type: "log",
    text: "checking workshop",
  });
}

test("pointer-only takeover leaves diagnostics available after handback", async () => {
  const { s, id } = await visit("/slow");
  const h = human(s, id);
  await expect(h.send({ kind: "text", text: "early" })).rejects.toMatchObject({ code: "denied" });
  await s.takeover(id);
  await h.send({ kind: "wheel", x: 50, y: 60, deltaX: 0, deltaY: 10 });
  await h.click("error");
  await h.page.getByTestId("error-result").filter({ hasText: "500" }).waitFor();
  s.transfer(id, a);
  await checkLiveDiagnostics(s, id);
  expect((await s.diagnostics(id)).network.some((r) => r.url.endsWith("/slow/api/error"))).toBe(
    false,
  );
});

async function expectDiagnosticsDenied(s: AgentSession, id: string) {
  await expect(s.diagnostics(id)).rejects.toThrow(expect.objectContaining({ code: "denied" }));
}

test("diagnostics withhold buffered entries and delayed console, errors and paths after input", async () => {
  const { s, id } = await visit("/form");
  const h = human(s, id);
  await h.page.evaluate(() => {
    document.addEventListener("input", (e) => {
      const value = (e.target as HTMLInputElement).value;
      console.log("during", value);
      window.addEventListener("release", () => {
        console.log("after", value);
        void fetch(`/echo/${value}`);
        throw Error(`Invalid ${value}`);
      });
    });
  });
  await checkLiveDiagnostics(s, id);
  await s.takeover(id);
  await h.click("name");
  await h.send({ kind: "text", text: "orchid427" });
  s.transfer(id, a);
  await Promise.all([
    h.page.waitForEvent("console", (m) => m.text() === "after orchid427"),
    h.page.waitForEvent("pageerror", (e) => e.message === "Invalid orchid427"),
    h.page.waitForEvent("requestfinished", (r) => r.url().endsWith("/echo/orchid427")),
    h.page.evaluate(() => window.dispatchEvent(new Event("release"))),
  ]);
  await expectDiagnosticsDenied(s, id);
  await s.closeTab(id);
  await expectDiagnosticsDenied(s, await s.open());
});

test("diagnostics stop on sibling tabs before a human paste reaches storage listeners", async () => {
  const { s, id } = await visit("/form");
  const h = human(s, id);
  const sibling = await s.open();
  await client(s, sibling, a).goto(`${server.url}/form`);
  const other = contextOf(s).pages()[1];
  if (!other) throw Error("missing sibling");
  await other.evaluate(() => window.addEventListener("storage", (e) => console.log(e.newValue)));
  await h.page.evaluate(() =>
    document.addEventListener("input", (e) =>
      localStorage.setItem("draft", (e.target as HTMLInputElement).value),
    ),
  );
  await s.takeover(id);
  await h.click("name");
  const logged = other.waitForEvent("console", (m) => m.text() === "orchid427");
  await h.send({ kind: "paste", text: "orchid427" });
  await logged;
  await expectDiagnosticsDenied(s, sibling);
  s.transfer(id, a);
  await expectDiagnosticsDenied(s, sibling);
});

for (const kind of ["keyDown", "keyUp", "select"] as const) {
  test(`diagnostics stop when the first human input is ${kind}`, async () => {
    const { s, id } = await visit("/form");
    const h = human(s, id);
    await s.takeover(id);
    if (kind === "select") {
      await h.page.evaluate(() => {
        document.querySelectorAll("fieldset")[1]?.removeAttribute("hidden");
      });
      const at = await point(h.page, "workshop");
      const options = await h.send({ kind: "options", ...at });
      if (!options?.[1]) throw Error("Missing workshop");
      expect((await s.diagnostics(id)).network.length).toBeGreaterThan(0);
      await h.send({ kind, menuId: options[1].menuId, index: 1, ...at });
    } else {
      await h.click("name");
      await h.send({ kind, key: "a" });
    }
    s.transfer(id, a);
    await expectDiagnosticsDenied(s, id);
  });
}

test("handback masks a private value copied into a custom tag and keeps unrelated tags", async () => {
  const { s, id } = await visit("/form");
  const h = human(s, id);
  const { generation } = await s.takeover(id);
  await h.click("name");
  await h.send({ kind: "text", text: "cedar-fern" });
  await h.page.evaluate(() => {
    const value = (document.querySelector("#name") as HTMLInputElement).value;
    for (const tag of [value, "field-note"]) {
      const el = document.createElement(tag);
      el.setAttribute("role", "button");
      el.textContent = tag === value ? "Private" : "Ordinary";
      document.body.append(el);
    }
    document.body.insertAdjacentHTML("beforeend", '<a href="/article">Report</a>');
  });
  const back = client(s, id, a, await s.handback(id, generation));
  const snapshot = await back.run({ kind: "snapshot" });
  expect(snapshot).toMatchObject({
    elements: expect.arrayContaining([
      expect.objectContaining({ label: "Private", tag: "…" }),
      expect.objectContaining({ label: "Ordinary", tag: "field-note" }),
      ...["input", "button", "a"].map((tag) => expect.objectContaining({ tag })),
    ]),
  });
  expect(JSON.stringify(snapshot)).not.toContain("cedar-fern");
});

test("handback masks copies before truncation and releases the next registration document", async () => {
  const { s, id, fill, ref } = await visit("/form");
  const h = human(s, id);
  await fill(ref("email"), "visitor@example.org");
  await s.takeover(id);
  await h.click("name");
  await h.send({ kind: "text", text: "OrchidWinter" });
  await h.page.evaluate(() => {
    const label = document.createElement("label");
    const value = (document.getElementById("name") as HTMLInputElement).value;
    label.dataset.testid = `${"i".repeat(94)}${value}0123456789`;
    label.textContent = `${"l".repeat(94)}${value}0123456789`;
    document.body.append(label);
  });
  const back = client(s, id, a, s.transfer(id, a));
  const snapshot = await back.run({ kind: "snapshot" });
  expect(JSON.stringify(snapshot)).not.toContain("Orchid");
  expect(snapshot).toMatchObject({
    text: expect.stringContaining(`label ${"l".repeat(94)}…01234 [ref=`),
    elements: expect.arrayContaining([
      expect.objectContaining({
        testId: `${"i".repeat(94)}…01234`,
        label: `${"l".repeat(94)}…01234`,
      }),
    ]),
  });
  const masked = String(await back.text());
  expect(masked).not.toContain("Orchid");
  // This offset would land inside the private name if slicing happened before masking.
  expect(await back.run({ kind: "text", offset: masked.indexOf("…0123456789") + 1 })).toBe(
    "0123456789",
  );
  await expect(back.run({ kind: "screenshot" })).rejects.toMatchObject({ code: "denied" });
  await back.click((await back.observe())("next"));
  await h.page.waitForURL("**/form?step=2");
  await back.run({ kind: "select", ref: (await back.observe())("workshop"), value: "birds" });
  await back.click((await back.observe())("review"));
  await h.page.waitForURL("**/form?step=3");
  // A later document may intentionally show the submitted name so the agent can continue.
  expect(await back.text()).toContain("OrchidWinter");
  expect(JSON.stringify(await back.run({ kind: "snapshot" }))).toContain("OrchidWinter");
  expect(Buffer.isBuffer(await back.run({ kind: "screenshot" }))).toBe(true);
  await expectDiagnosticsDenied(s, id);
});

test("normal sessions refuse private destinations and unsafe schemes, development permits only named origins", async () => {
  const s = await runtime.session(a);
  sessions.push(s);
  const id = await s.open();
  const c = client(s, id, a);
  for (const url of [
    server.url,
    "http://localhost:3000",
    "http://[::1]",
    "http://[::ffff:7f00:1]",
    "http://10.20.30.40",
    "http://172.20.1.1",
    "http://192.168.1.1",
    "http://[fe80::1]",
    "http://[fd00:ec2::254]",
    "http://169.254.169.254",
    "http://metadata.google.internal",
  ]) {
    await expect(c.goto(url)).rejects.toMatchObject({ code: "denied" });
  }
  for (const url of [
    "file:///tmp/example",
    "javascript:void(0)",
    "chrome://settings",
    "devtools://devtools/",
  ]) {
    await expect(c.goto(url)).rejects.toMatchObject({ code: "invalid_request" });
  }
  await expect(runtime.session(b, { localOrigins: ["http://10.20.30.40"] })).rejects.toMatchObject({
    code: "invalid_request",
  });
  const other = await visit("/shop", b);
  expect(await other.text()).toContain("Notebook");
  await expect(other.goto(server.url.replace("127.0.0.1", "localhost"))).rejects.toMatchObject({
    code: "denied",
  });
  const page = human(other.s, other.id).page;
  await page.setContent(
    '<a data-testid="bad" href="javascript:void(0)">Run</a><a data-testid="local" href="/shop">Items</a>',
  );
  const ref = await other.observe();
  await expect(other.click(ref("bad"))).rejects.toMatchObject({ code: "denied" });
  await other.click(ref("local"));
  expect(await other.text()).toContain("Notebook");
});

test("subresources and redirects are checked on every hop, including a popup's initial navigation", async () => {
  let reached = 0;
  const sink = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      reached++;
      return new Response("secret");
    },
  });
  const target = `http://127.0.0.1:${sink.port}/blocked`;
  const hop = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/")
        return new Response("<html>hello</html>", { headers: { "Content-Type": "text/html" } });
      return Response.redirect(
        path === "/safe" ? `${server.url}/article` : path === "/first" ? "/second" : target,
        302,
      );
    },
  });
  try {
    const base = `http://127.0.0.1:${hop.port}`;
    const c = await visit("/article", a, false, [server.url, base]);
    await c.goto(`${base}/safe`);
    expect(await c.text()).toContain("terns");
    await c.goto(base);
    const page = human(c.s, c.id).page;
    expect(
      await page.evaluate(async (url) => {
        const read = (u: string) =>
          fetch(u, { mode: "no-cors" }).then(
            () => true,
            () => false,
          );
        return Promise.all([read("/safe"), read(url), read("/first")]);
      }, target),
    ).toEqual([true, false, false]);
    await page.evaluate(() => {
      window.open("/first", "_blank");
    });
    await until(() => c.s.tabs.length === 2);
    await expect(c.goto(`${base}/first`)).rejects.toThrow();
    expect(reached).toBe(0);
    expect((await c.s.diagnostics(c.id)).network.some((r) => r.failure?.includes("BLOCKED"))).toBe(
      true,
    );
  } finally {
    await hop.stop(true);
    await sink.stop(true);
  }
});

test("handback keeps private edits in the page and withholds them from agent reads", async () => {
  const c = await visit("/form");
  const h = human(c.s, c.id);
  await h.page.setContent(
    '<p>Finish the form</p><div contenteditable="true" data-testid="note"></div>',
  );
  await c.s.takeover(c.id);
  await h.click("note");
  await h.send({ kind: "paste", text: "handwritten note" });
  const back = client(c.s, c.id, a, c.s.transfer(c.id, a));
  const observed = await back.run({ kind: "snapshot" });
  expect(JSON.stringify(observed)).not.toContain("handwritten note");
  expect(await back.text()).toContain("Finish the form");
  expect(await back.text()).not.toContain("handwritten note");
  expect(await h.page.getByTestId("note").innerText()).toBe("handwritten note");
  await expect(back.run({ kind: "screenshot" })).rejects.toMatchObject({ code: "denied" });
  await back.goto(`${server.url}/article`);
  expect(Buffer.isBuffer(await back.run({ kind: "screenshot" }))).toBe(true);
});

test("the live booking countdown can tick during approval without requiring a second review", async () => {
  const c = await visit("/booking", a, true);
  const page = human(c.s, c.id).page;
  await page.getByTestId("slot-9").click();
  const remaining = page.getByTestId("remaining");
  await until(async () => (await remaining.innerText()).includes("left"));
  const book = () => c.click(c.ref("book"));
  await expect(book()).rejects.toMatchObject({ code: "approval_required" });
  const review = c.s.pending;
  if (!review) throw Error("missing review");
  const initial = await remaining.innerText();
  await until(async () => (await remaining.innerText()) !== initial);
  c.s.approve(review, Date.now() + 5000);
  await book();
  await until(async () => ((await c.text()) as string).includes("Booking confirmed"));
});

test("review still binds amount, recipient, destination, input values and external accessible names", async () => {
  const c = await visit("/form", a, true);
  const page = human(c.s, c.id).page;
  await page.setContent(`<span hidden id="label">Pay now</span>
 <form action="/send">
   <p id="amount">$20</p><p id="recipient">North station</p>
   <input name="reference" value="Visit 9">
   <button data-testid="pay" aria-labelledby="label">Confirm</button>
 </form>`);
  const pay = (await c.observe())("pay");
  const ask = () => expect(c.click(pay)).rejects.toMatchObject({ code: "approval_required" });
  await ask();
  for (const change of [
    () =>
      page.locator("#amount").evaluate((el) => {
        el.textContent = "$30";
      }),
    () =>
      page.locator("#recipient").evaluate((el) => {
        el.textContent = "South station";
      }),
    () => page.locator("form").evaluate((el) => el.setAttribute("action", "/other")),
    () => page.locator("input").fill("Visit 10"),
    () =>
      page.locator("#label").evaluate((el) => {
        el.textContent = "Pay twice";
      }),
    () => page.getByTestId("pay").evaluate((el) => el.setAttribute("value", "different")),
  ]) {
    const review = c.s.pending;
    if (!review) throw Error("missing review");
    c.s.approve(review, Date.now() + 5000);
    await change();
    await ask();
  }
});

test("cancelled downloads report only a display name, byte count and state", async () => {
  const slow = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(65536));
          },
        }),
        { headers: { "Content-Disposition": 'attachment; filename="partial.txt"' } },
      ),
  });
  try {
    const c = await visit("/files", a, false, [server.url, slow.url.origin]);
    const page = human(c.s, c.id).page;
    await page
      .getByTestId("attachment")
      .evaluate((node, url) => node.setAttribute("href", url), slow.url.href);
    const event = page.waitForEvent("download");
    await c.click(c.ref("attachment"));
    await (await event).cancel();
    const log = () => c.s.diagnostics(c.id);
    await until(async () => (await log()).downloads?.[0]?.state === "cancelled");
    expect((await log()).downloads).toEqual([
      { state: "cancelled", name: "partial.txt", bytes: expect.any(Number) },
    ]);
    expect(JSON.stringify(await log())).not.toContain(c.s.directory);
  } finally {
    await slow.stop(true);
  }
});

test("simultaneous downloads land exclusively in the initiating session directory", async () => {
  const [first, second] = await Promise.all([visit("/files"), visit("/files", b)]);
  await Promise.all([first.click(first.ref("attachment")), second.click(second.ref("large"))]);
  const onlyFile = async (s: AgentSession) => {
    const files = () => readdirSync(s.directory);
    await until(() => files().length === 1 && !files()[0]?.endsWith(".crdownload"));
    const [name] = files();
    if (!name) throw Error("missing download");
    return Bun.file(join(s.directory, name)).bytes();
  };
  // The final file name can exist before its bytes do; read only after completion.
  for (const { s, id } of [first, second])
    await until(async () => (await s.diagnostics(id)).downloads?.[0]?.state === "completed");
  expect(await onlyFile(first.s)).toEqual(new TextEncoder().encode("Station report\n"));
  expect((await onlyFile(second.s)).every((b) => b === 42)).toBe(true);
  expect((await onlyFile(second.s)).length).toBe(2 ** 20);
  expect(readdirSync(first.s.directory)).toHaveLength(1);
  for (const { s, id } of [first, second]) {
    await until(async () => (await s.diagnostics(id)).downloads?.[0]?.state === "completed");
    expect(JSON.stringify(await s.diagnostics(id))).not.toContain(s.directory);
  }
  expect((await first.s.diagnostics(first.id)).downloads).toEqual([
    { state: "completed", name: "attachment.txt", bytes: 15, downloadId: expect.any(String) },
  ]);
  expect((await second.s.diagnostics(second.id)).downloads).toEqual([
    { state: "completed", name: "large.bin", bytes: 2 ** 20, downloadId: expect.any(String) },
  ]);
});

test("a scoped canvas capture matches the target pixels at the requested height", async () => {
  const c = await visit("/canvas");
  const image = (await c.run({
    kind: "screenshot",
    ref: c.ref("canvas"),
    width: 320,
    height: 60,
  })) as Buffer;
  expect(image.readUInt32BE(16)).toBe(120);
  expect(image.readUInt32BE(20)).toBe(60);
  const samples = await human(c.s, c.id).page.evaluate(async (data) => {
    const img = new Image();
    img.src = `data:image/png;base64,${data}`;
    await img.decode();
    const ctx = document.createElement("canvas").getContext("2d");
    if (!ctx) throw Error("missing canvas");
    ctx.drawImage(img, 0, 0);
    return [
      [20, 15],
      [5, 5],
    ].map(([x, y]) => [...ctx.getImageData(x ?? 0, y ?? 0, 1, 1).data]);
  }, image.toString("base64"));
  expect(samples).toEqual([
    [21, 84, 69, 255],
    [227, 238, 235, 255],
  ]);
});

test("headless and hosted fixtures expose the same named actions", async () => {
  const { checkActions, search } = await import("../apps/desktop/hosted/cases");
  for (const name of ["form", "shop", "article"] as const) {
    const c = await visit(`/${name}`);
    const page = contextOf(c.s).pages()[0];
    if (!page) throw Error("Missing fixture");
    if (name === "article") await page.evaluate(search);
    checkActions(
      (await c.run({ kind: "snapshot" })) as import("../packages/protocol").Observation,
      name,
    );
  }
});

test("snapshot deltas follow a public fill and an observed click, never a private fill or handback", async () => {
  const c = await visit("/form");
  const page = contextOf(c.s).pages()[0];
  if (!page) throw Error("No page");
  await page.setContent(`<h1>Workshop registration for the summer field study</h1>
    <input aria-label="Name" data-testid="name"><input type="password" data-testid="password">
    <button data-testid="toggle" onclick="document.querySelector('p').textContent='Done'">Check</button>
    <p>Pending</p><footer>Help and contact information</footer>`);
  const read = (since?: string) =>
    c.run({ kind: "snapshot", since }) as Promise<import("../packages/protocol").Observation>;
  const before = await read();
  const target = (v: Pick<typeof before, "elements">, id: string) => {
    const ref = v.elements.find((e) => e.testId === id)?.ref;
    if (!ref) throw Error("Missing control");
    return ref;
  };
  await c.fill(target(before, "name"), "Ada");
  const filled = (await read(before.id)) as typeof before & {
    prefix: number;
    suffix: number;
    lines: string[];
  };
  expect(filled).toMatchObject({ lines: [" textbox Name filled"], truncated: false });
  await expect(c.click(target(before, "toggle"))).rejects.toMatchObject({ code: "stale" });
  const change = await c.s.run(a, {
    tabId: c.id,
    generation: 0,
    action: { kind: "click", ref: target(filled, "toggle") },
    observe: "snapshot",
    since: filled.id,
  });
  if (
    !change ||
    typeof change !== "object" ||
    !("observation" in change) ||
    !change.observation ||
    !("lines" in change.observation)
  )
    throw Error("No delta");
  const delta = change.observation;
  expect(delta.lines.join("\n")).toContain("Done");
  const after = await read();
  const plain = (v: typeof before) =>
    v.text
      .replace(/ \[ref=[^\]]+\]/g, "")
      .slice(0, -1)
      .split("\n");
  const first = plain(before);
  const base = [
    ...first.slice(0, filled.prefix),
    ...filled.lines,
    ...first.slice(first.length - filled.suffix),
  ];
  expect([
    ...base.slice(0, delta.prefix),
    ...delta.lines,
    ...base.slice(base.length - delta.suffix),
  ]).toEqual(plain(after));
  expect(delta.elements.map(({ ref: _, ...el }) => el)).toEqual(
    after.elements.map(({ ref: _, ...el }) => el),
  );
  await c.fill(target(after, "password"), "private-test-42");
  const privateRead = await read(after.id);
  expect(privateRead.text).toContain("Done");
  expect(JSON.stringify(privateRead)).not.toContain("private-test-42");
  await c.fill(target(privateRead, "password"), "");
  const cleared = await read(privateRead.id);
  expect(cleared.text).toContain("Done");
  const { generation } = await c.s.takeover(c.id);
  const back = await c.s.handback(c.id, generation);
  const owner = client(c.s, c.id, a, back);
  expect(await owner.run({ kind: "snapshot", since: cleared.id })).toHaveProperty("text");
  const shared = c.s.transfer(c.id, a, [b]);
  const fresh = (await client(c.s, c.id, a, shared).run({ kind: "snapshot" })) as typeof before;
  expect(
    await client(c.s, c.id, b, shared).run({ kind: "snapshot", since: fresh.id }),
  ).toHaveProperty("text");
});
