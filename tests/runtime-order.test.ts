import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { classifyClick } from "../apps/service/policy";
import { codeOf } from "../apps/service/tasks";
import { type AgentSession, type Options, Runtime } from "../packages/browser-runtime";
import { Scheduler } from "../packages/core";
import { client } from "./client";

const agent = { id: "owner" };
const scheduler = new Scheduler({ screenshots: 1 });
let runtime: Runtime, current: AgentSession | undefined;
let server: ReturnType<typeof Bun.serve>, release: () => void;
beforeAll(async () => {
  runtime = await Runtime.launch(scheduler);
});
afterEach(async () => {
  release();
  await current?.close();
  current = undefined;
  await server.stop(true);
});
afterAll(async () => {
  await runtime?.close();
});

const button = '<button data-testid="go" onclick="document.title+=1">Send</button>';
async function visit(html: string, options: Options = {}) {
  const held = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  release = resume.resolve;
  const sent: string[] = [];
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/hold") {
        held.resolve();
        await resume.promise;
        return new Response("ok");
      }
      if (path === "/send") sent.push(req.method);
      if (path === "/slow") await Bun.sleep(1500);
      return new Response(
        `<script>function hold() {
        const xhr = new XMLHttpRequest();
        xhr.open("GET", "/hold", false);
        xhr.send();
      }</script>${html}`,
        { headers: { "Content-Type": "text/html" } },
      );
    },
  });
  const url = server.url.origin;
  const s = await runtime.session(agent, { localOrigins: [url], ...options });
  current = s;
  const id = await s.open(),
    c = client(s, id, agent);
  await c.goto(url);
  // biome-ignore lint/complexity/useLiteralKeys: independent browser observations in tests
  const [page] = s["context"].pages();
  if (!page) throw Error("Missing page");

  // Synchronous XHR holds the renderer. Bun.sleep(0) drains host queue admission
  // while the page is still blocked, without racing the speed of Chromium.
  const block = async () => {
    const done = page.evaluate("hold()");
    await held.promise;
    return async () => {
      release();
      await done;
    };
  };
  async function approve() {
    const go = (await c.observe())("go");
    await expect(c.click(go)).rejects.toMatchObject({ code: "approval_required" });
    const review = s.pending;
    if (!review) throw Error("Missing review");
    s.approve(review, Date.now() + 15000);
    return { review, go };
  }
  // The session awaits policy after inspection. Finish the page change inside that
  // wait so the click cannot race it, and leave the actual policy in force.
  async function clickAfterChange(ref: string, change: () => Promise<unknown>) {
    // biome-ignore lint/complexity/useLiteralKeys: intercept only this session's policy wait
    const allows = s["allows"];
    let changed = false;
    // biome-ignore lint/complexity/useLiteralKeys: intercept only this session's policy wait
    s["allows"] = async (...args) => {
      if (!changed) {
        await change();
        changed = true;
      }
      return allows(...args);
    };
    const result = await c.click(ref).catch((e) => e);
    expect(changed).toBe(true);
    return result;
  }
  return { s, id, c, page, approve, url, block, held: held.promise, sent, clickAfterChange };
}

for (const reason of ["abort", "sibling review"]) {
  test(`a fill still resolving its target stops on ${reason}`, async () => {
    const { s, id, page, c, block, url } = await visit(`<input data-testid="name">${button}`);
    const ref = await c.observe();
    const resume = await block();
    const cancel = new AbortController();
    const action = { kind: "fill", ref: ref("name"), value: "late" };
    const fill = s.run(agent, { tabId: id, generation: 0, action }, cancel.signal).catch((e) => e);
    await Bun.sleep(0);
    if (reason === "abort") cancel.abort();
    else {
      const other = client(s, await s.open(), agent);
      await other.goto(url);
      await expect(other.click((await other.observe())("go"))).rejects.toMatchObject({
        code: "approval_required",
      });
      expect(s.state).toBe("waiting_approval");
    }
    await resume();
    const result = await fill;
    expect(await page.locator("input").inputValue()).toBe("");
    expect(result).toMatchObject(reason === "abort" ? { name: "AbortError" } : { code: "closed" });
  });
}

test("repeat takeover just after an empty handback keeps the session alive", async () => {
  const { s, id, page } = await visit("<input>");
  const { generation } = await s.takeover(id);
  await page.locator("input").focus();
  const back = s.handback(id, generation).catch((e) => e);
  await Promise.resolve();
  const next = s.takeover(id);
  expect(await back).toMatchObject({ code: "stale" });
  expect(await next).toEqual({ generation: generation + 1, settled: true });
  expect(s.state).toBe("running");
  await s.humanInput(id, { kind: "text", text: "current" }, generation + 1);
  expect(await page.locator("input").inputValue()).toBe("current");
});

test("repeat takeover during key release drains all held keys and buttons", async () => {
  const { s, id, page, held } = await visit(`<input>
    <script>
      addEventListener("keyup", e => {
        document.title += e.key + ",";
        if (e.key === "Shift") hold();
      });
      addEventListener("mouseup", e => document.title += e.button + ",");
      addEventListener("mousemove", e => {
        document.body.dataset.move = [e.shiftKey, e.ctrlKey, e.buttons].join();
      });
    </script>`);
  const { generation } = await s.takeover(id);
  for (const key of ["Shift", "Control"])
    await s.humanInput(id, { kind: "keyDown", key }, generation);
  await s.humanInput(id, { kind: "down", x: 20, y: 15 }, generation);
  const back = s.handback(id, generation).catch((e) => e);
  await held;
  const next = s.takeover(id);
  release();
  expect(await back).toMatchObject({ code: "stale" });
  expect(await next).toEqual({ generation: generation + 1, settled: true });
  expect(s.state).toBe("running");
  expect((await page.title()).split(",").filter(Boolean).sort()).toEqual(["0", "Control", "Shift"]);
  await s.humanInput(id, { kind: "move", x: 40, y: 15 }, generation + 1);
  expect(await page.locator("body").getAttribute("data-move")).toBe("false,false,0");
  await page.locator("input").focus();
  await s.humanInput(id, { kind: "text", text: "current" }, generation + 1);
  expect(await page.locator("input").inputValue()).toBe("current");
});

test("repeat takeover supersedes text still marking the focused field", async () => {
  const { s, id, page, block } = await visit("<input>");
  const { generation } = await s.takeover(id);
  await page.locator("input").focus();
  const resume = await block();
  const edit = s.humanInput(id, { kind: "text", text: "late" }, generation).catch((e) => e);
  await Bun.sleep(0);
  const next = s.takeover(id);
  await resume();
  await next;
  const result = await edit;
  expect(await page.locator("input").inputValue()).toBe("");
  expect(result).toMatchObject({ code: "stale" });
  expect(await Promise.resolve().then(() => s.diagnostics(id))).toBeDefined();
});

// A page cannot observe ownerFrame or disposal. Wrap only this page's resolved handles.
type Page = Awaited<ReturnType<typeof visit>>["page"];
type Locator = ReturnType<Page["getByRef"]>;
type Handle = Awaited<ReturnType<Locator["elementHandle"]>>;
function onHandle(page: Page, hook: (node: Handle) => void) {
  const byRef = page.getByRef.bind(page);
  page.getByRef = (...args) => {
    const locator = byRef(...args);
    const resolve = locator.elementHandle.bind(locator);
    locator.elementHandle = async (...options) => {
      const node = await resolve(...options);
      hook(node);
      return node;
    };
    return locator;
  };
}

function onDispose(page: Page, hook: () => Promise<void>) {
  onHandle(page, (node) => {
    const dispose = node.dispose.bind(node);
    node.dispose = async () => {
      await hook();
      await dispose();
    };
  });
}

for (const [kind, target] of [
  ["browse", "iframe"],
  ["granted", "iframe"],
  ["approved", "iframe"],
  ["browse", "main frame"],
  ["approved", "main frame"],
] as const) {
  const outcome = target === "iframe" ? "runs" : "is stale";
  test(`${kind} click ${outcome} when the ${target} changes fragment during classification`, async () => {
    let navigate: (() => Promise<void>) | undefined;
    let navigation: Promise<void> | undefined;
    const { s, c, page, approve } = await visit(`${button}<iframe srcdoc="Child"></iframe>`, {
      classifyClick: () => {
        navigation ??= navigate?.();
        return kind === "approved" ? "submit" : kind;
      },
    });
    const main = page.mainFrame();
    const frame = target === "iframe" ? main.childFrames()[0] : main;
    if (!frame) throw Error("Missing iframe");
    const original = page.url();
    const ref = kind === "approved" ? (await approve()).go : (await c.observe())("go");
    navigate = () =>
      frame.evaluate(() => {
        location.hash = "changed";
      });
    const result = await c.click(ref).catch((e) => e);
    await navigation;
    expect(new URL(frame.url()).hash).toBe("#changed");
    expect(s.state).toBe("running");
    expect(s.pending).toBeUndefined();
    if (target === "main frame") {
      expect(result).toMatchObject({ code: "stale" });
      expect(await page.title()).toBe("");
      return;
    }
    expect(page.url()).toBe(original);
    expect(result).toBeUndefined();
    expect(await page.title()).toBe("1");
    if (kind === "approved") {
      // The iframe navigation expired the snapshot. A second click needs a new approval.
      const next = (await c.observe())("go");
      await expect(c.click(next)).rejects.toMatchObject({ code: "approval_required" });
      expect(await page.title()).toBe("1");
    }
  });
}

async function expectFreshReview(c: ReturnType<typeof client>, result: unknown) {
  // A stale snapshot may require observing again before requesting review.
  if (codeOf(result) === "stale_snapshot") {
    const next = (await c.observe())("go");
    await expect(c.click(next)).rejects.toMatchObject({ code: "approval_required" });
  } else expect(result).toMatchObject({ code: "approval_required" });
}

async function changeFragment(page: Page, frame = page.mainFrame()) {
  await Promise.all([
    page.waitForEvent("framenavigated", (f) => f === frame),
    frame.evaluate(() => {
      location.hash = "changed";
    }),
  ]);
}

const postForm = '<form id="post" method="post" action="/send"></form>';
for (const navigation of ["an unrelated iframe fragment change", "same-URL pushState"]) {
  test(`an approved button becoming a POST submitter during ${navigation} needs fresh review`, async () => {
    const { s, c, page, approve, sent, url, clickAfterChange } = await visit(
      `${postForm}${button}<iframe srcdoc="Child"></iframe>`,
    );
    const { go, review } = await approve();
    expect(review.destination).toBe(`${url}/`);
    const result = await clickAfterChange(go, async () => {
      await page.evaluate(() => {
        document.querySelector("button")?.setAttribute("form", "post");
      });
      if (navigation === "same-URL pushState") {
        await Promise.all([
          page.waitForEvent("framenavigated", (f) => f === page.mainFrame()),
          page.evaluate(() => history.pushState({}, "", location.href)),
        ]);
      } else {
        const child = page.mainFrame().childFrames()[0];
        if (!child) throw Error("Missing iframe");
        await changeFragment(page, child);
      }
    });
    expect(sent).toEqual([]);
    expect(await page.title()).toBe("");
    await expectFreshReview(c, result);
    expect(s.pending?.destination).toBe(`${url}/send`);
    expect(sent).toEqual([]);
  });
}

for (const kind of ["browse link", "approved button"]) {
  test(`${kind} changed to mailto during destination policy is denied before click`, async () => {
    const browse = kind === "browse link";
    const { c, page, approve, clickAfterChange } = await visit(
      browse
        ? '<a data-testid="go" href="/first" onclick="event.preventDefault();document.title+=1">Contact</a>'
        : `<form id="contact" action="mailto:test@example.invalid" onsubmit="event.preventDefault()"></form>${button}`,
      { classifyClick: () => (browse ? "browse" : "submit") },
    );
    const go = browse ? (await c.observe())("go") : (await approve()).go;
    const result = await clickAfterChange(go, () =>
      page.evaluate(() => {
        document.querySelector("a")?.setAttribute("href", "mailto:test@example.invalid");
        document.querySelector("button")?.setAttribute("form", "contact");
      }),
    );
    expect(await page.title()).toBe("");
    expect(codeOf(result)).toBe("permission_denied");
  });
}

test("an approved Send button renamed Delete needs exactly one new Delete approval", async () => {
  const { s, c, page, approve, clickAfterChange } = await visit(button, {
    classifyClick: (_url, _id, info) => classifyClick(info),
  });
  const { go, review } = await approve();
  expect(review).toMatchObject({ actionLabel: "Send", operation: "send" });
  const result = await clickAfterChange(go, () =>
    page.locator("button").evaluate((el) => {
      el.textContent = "Delete";
    }),
  );
  expect(await page.title()).toBe("");
  await expectFreshReview(c, result);
  const next = s.pending;
  if (!next) throw Error("Missing Delete review");
  expect(next).toMatchObject({ actionLabel: "Delete" });
  expect(await page.title()).toBe("");
  s.approve(next, Date.now() + 15000);
  const retry = await s.run(agent, next.request).catch((e) => codeOf(e));
  expect({ operation: next.operation, retry, title: await page.title() }).toEqual({
    operation: "delete",
    retry: undefined,
    title: "1",
  });
});

const childButton =
  '<iframe srcdoc="<button data-testid=go onclick=parent.document.title+=1>Send</button>"></iframe>';
for (const change of [
  "main document reload",
  "target iframe replacement",
  "target iframe detachment",
]) {
  test(`${change} after inspection makes the click stale`, async () => {
    const { page, approve, clickAfterChange } = await visit(
      change === "main document reload" ? button : childButton,
    );
    const { go } = await approve();
    const result = await clickAfterChange(go, async () => {
      if (change === "main document reload") return page.reload();
      const iframe = page.locator("iframe");
      if (change === "target iframe detachment") return iframe.evaluate((el) => el.remove());
      await iframe.evaluate(
        (el: HTMLIFrameElement) =>
          new Promise<void>((resolve) => {
            el.onload = () => resolve();
            el.srcdoc = "Replacement";
          }),
      );
    });
    expect(await page.title()).toBe("");
    expect(codeOf(result)).toBe("stale_snapshot");
  });
}

for (const target of ["main frame", "target iframe"]) {
  test(`an iframe button is stale when only the ${target} changes fragment`, async () => {
    const { page, approve, clickAfterChange } = await visit(childButton);
    const { go } = await approve();
    const main = page.mainFrame();
    const child = main.childFrames()[0];
    if (!child) throw Error("Missing iframe");
    const [changed, unchanged] = target === "main frame" ? [main, child] : [child, main];
    const original = unchanged.url();
    const result = await clickAfterChange(go, () => changeFragment(page, changed));
    expect(new URL(changed.url()).hash).toBe("#changed");
    expect(unchanged.url()).toBe(original);
    expect(await page.title()).toBe("");
    expect(codeOf(result)).toBe("stale_snapshot");
  });
}

for (const reason of ["abort", "takeover", "fragment change", "no interruption"]) {
  const outcome =
    reason === "no interruption" ? "clicks once when uncovered" : `does not click after ${reason}`;
  test(`a covered approved button ${outcome}`, async () => {
    const { s, id, page, approve } = await visit(
      `<div style="height:200vh"></div>${button}<div id="cover" style="position:fixed;inset:0"></div>`,
    );
    const { go } = await approve();
    const cancel = new AbortController();
    const action = { kind: "click", ref: go };
    const retryWindow = 1500;
    page.setDefaultTimeout(retryWindow);
    const click = s.run(agent, { tabId: id, generation: 0, action }, cancel.signal).catch((e) => e);
    // Playwright scrolls the button into view before retrying the covered click.
    const covered = await page.waitForFunction(() => {
      const box = document.querySelector("button")?.getBoundingClientRect();
      return box && scrollY > 0 && document.elementFromPoint(box.x + 1, box.y + 1)?.id === "cover";
    });
    await covered.dispose();
    expect(await page.title()).toBe("");
    if (reason === "takeover") {
      await page.evaluate(() => {
        for (const type of ["pointermove", "pointerdown", "pointerup", "click"])
          document.addEventListener(
            type,
            () => document.body.setAttribute("data-input", type),
            true,
          );
      });
    }
    const takeover = reason === "takeover" ? s.takeover(id) : undefined;
    if (takeover) expect(s.tabs[0]?.ownership.controller).toBe("human");
    if (reason === "abort") cancel.abort();
    if (reason === "fragment change") await changeFragment(page);
    if (reason === "no interruption") await Bun.sleep(300);
    await page.locator("#cover").evaluate((el) => el.remove());
    const result = await click;
    if (reason === "no interruption") {
      expect(result).toBeUndefined();
      expect(await page.title()).toBe("1");
      return;
    }
    // A rejected promise alone must not leave a Playwright retry running.
    await Bun.sleep(retryWindow);
    if (takeover) {
      const { generation } = await takeover;
      expect(s.tabs[0]?.ownership).toMatchObject({ controller: "human", generation });
      expect({
        input: await page.locator("body").getAttribute("data-input"),
        title: await page.title(),
      }).toEqual({ input: null, title: "" });
    }
    expect(await page.title()).toBe("");
    expect(result).toBeInstanceOf(Error);
  });
}

test("a browse click waits for a slow server response and completes navigation", async () => {
  const { c, url, page } = await visit('<a data-testid="go" href="/slow">Read more</a>', {
    classifyClick: () => "browse",
  });
  await c.click((await c.observe())("go"));
  expect(page.url()).toBe(`${url}/slow`);
});

test("an outer frame overlay receives no click and protects the iframe underneath", async () => {
  const { page, c } = await visit(
    `${childButton}<div style="position:fixed;inset:0" onclick="document.title='overlay'"></div>`,
    { classifyClick: () => "browse" },
  );
  const go = (await c.observe())("go");
  page.setDefaultTimeout(1000);
  await expect(c.click(go)).rejects.toBeInstanceOf(Error);
  expect(await page.title()).toBe("");
});

for (const kind of ["click", "hover"] as const) {
  test(`aborting a browse ${kind} behind an outer overlay stops the pending input`, async () => {
    const { s, id, page, go, sent } = await clickFixture(
      `${spacer}<iframe srcdoc="<a href=/send data-testid=go>Go</a>"></iframe>${cover}`,
      "browse",
    );
    await watchInput(page);
    const abort = new AbortController();
    const action = { kind, ref: go };
    const result = s.run(agent, { tabId: id, generation: 0, action }, abort.signal).catch((e) => e);
    await (await page.waitForFunction(() => scrollY > 0)).dispose();
    abort.abort();
    await page.locator("#cover").evaluate((el) => el.remove());
    expect(await result).toMatchObject({ name: "AbortError" });
    expect(await page.title()).toBe("");
    expect(sent).toEqual([]);
    expect(s.state).toBe("running");
  });
}

test("twenty browse clicks survive a 300 ms host stall during each dispatch", async () => {
  const { page, c, go } = await clickFixture(
    button.replace("<button", `<button onpointerdown="console.log('press')"`),
    "browse",
  );
  let presses = 0;
  page.on("console", (event) => {
    if (event.text() !== "press") return;
    presses++;
    Bun.sleepSync(300);
  });
  for (let i = 0; i < 20; i++) await c.click(go);
  expect(presses).toBe(20);
  expect(await page.title()).toBe("1".repeat(20));
}, 30000);

test("a tooltip and a rotating hidden token leave a formless Send approval valid", async () => {
  const { go, page, clickAfterChange } = await clickFixture(
    `<input type="hidden" value="old"><textarea>Hello</textarea><div id="tip">Hint</div>
    ${button.replace("<button", `<button onmouseenter="this.setAttribute('aria-describedby','tip')"`)}`,
    "approved",
  );
  const result = await clickAfterChange(go, () =>
    page.locator("input").evaluate((e) => {
      e.setAttribute("value", "new");
    }),
  );
  expect(await page.locator("button").getAttribute("aria-describedby")).toBe("tip");
  expect(result).toBeUndefined();
  expect(await page.title()).toBe("1");
});

test("a rejected Send overrides a grant only at the reviewed destination", async () => {
  let granted = false;
  const { c, s, page, url } = await visit(button, {
    classifyClick: () => (granted ? "granted" : "send"),
  });
  const go = (await c.observe())("go");
  for (const active of [false, true]) {
    granted = active;
    await expect(c.click(go)).rejects.toMatchObject({ code: "approval_required" });
    const review = s.pending;
    if (!review) throw Error("Missing review");
    s.reject(review);
    expect(await page.title()).toBe("");
  }
  await c.goto(url + "/other");
  await c.click((await c.observe())("go"));
  expect(await page.title()).toBe("1");
});

test("a Send control gaining a nested link changes its classification despite the same label", async () => {
  const { approve, page, clickAfterChange } = await visit(
    '<div role="button" aria-label="Send" data-testid="go" onclick="document.title=1">Send</div>',
    { classifyClick: (_url, _id, info) => classifyClick(info) },
  );
  const { go } = await approve();
  const result = await clickAfterChange(go, () =>
    page.getByTestId("go").evaluate((el) => {
      el.insertAdjacentHTML("beforeend", '<a href="#details">Details</a>');
    }),
  );
  expect(result).toMatchObject({ code: "stale" });
  expect(await page.title()).toBe("");
});

for (const scope of ["no form", "own form", "other form"]) {
  test(`Send checks the edited message according to its owner (${scope})`, async () => {
    const form = scope === "no form" ? "" : 'form="compose" type="button"';
    const field = scope === "own form" ? 'form="compose"' : 'form="other"';
    const { go, page, clickAfterChange } = await clickFixture(
      `<form id="compose"></form><form id="other"></form><textarea ${field}>Hello</textarea>
       ${button.replace("<button", `<button ${form}`)}`,
      "approved",
    );
    const result = await clickAfterChange(go, () => page.locator("textarea").fill("Changed"));
    if (scope === "other form") {
      expect(result).toBeUndefined();
      expect(await page.title()).toBe("1");
    } else {
      expect(result).toMatchObject({ code: "stale" });
      expect(await page.title()).toBe("");
    }
  });
}

test("a click follows the same button when it moves after inspection", async () => {
  const { page, approve, clickAfterChange } = await visit(`<div>${button}</div>`);
  const { go } = await approve();
  const result = await clickAfterChange(go, () =>
    page.locator("div").evaluate((el) => {
      el.style.marginLeft = "200px";
    }),
  );
  expect(result).toBeUndefined();
  expect(await page.title()).toBe("1");
});

const cover = '<div id="cover" style="position:fixed;inset:0;z-index:1"></div>';
const spacer = '<div style="height:200vh"></div>';

async function clickFixture(html: string, mode: "browse" | "granted" | "approved") {
  const fixture = await visit(html, {
    classifyClick: () => (mode === "approved" ? "send" : mode),
  });
  const go = mode === "approved" ? (await fixture.approve()).go : (await fixture.c.observe())("go");
  return { ...fixture, go };
}

async function watchInput(page: Page) {
  for (const frame of page.frames()) {
    await frame.evaluate(() => {
      for (const type of ["pointermove", "pointerdown", "pointerup", "click"])
        document.addEventListener(
          type,
          () => {
            if (window.top) window.top.document.title += type;
          },
          true,
        );
    });
  }
}

for (const mode of ["browse", "granted", "approved"] as const) {
  test(`${mode} clicks a wrapped link whose centre is between fragments`, async () => {
    const { c, go, page, sent, url } = await clickFixture(
      '<div style="font:16px/30px monospace;width:190px">Lorem ipsum abc <a href="/send" data-testid="go">Go now</a></div>',
      mode,
    );
    const gap = await page.locator("a").evaluate((el) => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return (
        el.getClientRects().length > 1 &&
        !el.contains(document.elementFromPoint(x + width / 2, y + height / 2))
      );
    });
    expect(gap).toBe(true);
    const start = performance.now();
    await c.click(go);
    expect(performance.now() - start).toBeLessThan(3000);
    expect(page.url()).toBe(`${url}/send`);
    expect(sent).toEqual(["GET"]);
  }, 15000);

  test(`${mode} scrolls past a fixed overlay across the viewport centre`, async () => {
    const { c, page, go } = await clickFixture(
      `${spacer}${button}${spacer}<div style="position:fixed;top:40%;height:20%;width:100%" onclick="document.title='overlay'"></div>`,
      mode,
    );
    const start = performance.now();
    await c.click(go);
    expect(performance.now() - start).toBeLessThan(3000);
    expect(await page.title()).toBe("1");
  }, 15000);

  test(`${mode} follows a covered button that moves below the fold when uncovered`, async () => {
    const { page, go, clickAfterChange } = await clickFixture(
      `<div id="gap"></div>${button}${cover}`,
      mode,
    );
    const start = performance.now();
    const result = await clickAfterChange(go, () =>
      page.evaluate(() => {
        setTimeout(() => {
          document.getElementById("cover")?.remove();
          document.getElementById("gap")?.style.setProperty("height", "200vh");
        }, 250);
      }),
    );
    expect(result).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(3000);
    expect(await page.evaluate(() => scrollY)).toBeGreaterThan(0);
    expect(await page.title()).toBe("1");
  }, 15000);

  test(`${mode} refuses a permanently covered button without input or session loss`, async () => {
    const { c, page, go, s } = await clickFixture(button + cover, mode);
    await watchInput(page);
    const result = await c.click(go).catch((e) => e);
    expect(result).toBeInstanceOf(Error);
    expect(codeOf(result)).not.toBe("outcome_unknown");
    expect(s.state).toBe("running");
    expect(await page.title()).toBe("");
  }, 15000);
}

const compose = `<form><textarea name="message">Hello</textarea>
  <span id="counter">1 online</span>${button.replace("<button", '<button type="button"')}</form>`;

for (const change of [
  "becomes enabled",
  "gains a CSS class",
  "sees an unrelated token rotate",
  "sees a form counter increment",
]) {
  test(`one approval suffices when Send ${change}`, async () => {
    const html =
      change === "becomes enabled" ? compose.replace("<button", "<button disabled") : compose;
    const { page, s, go, clickAfterChange } = await clickFixture(
      `<input type="hidden" name="token" value="one">${html}`,
      "approved",
    );
    const result = await clickAfterChange(go, () =>
      page.evaluate((change) => {
        const send = document.querySelector("button");
        if (!send) throw Error("Missing Send");
        if (change === "becomes enabled") send.disabled = false;
        if (change === "gains a CSS class") send.classList.add("active");
        if (change === "sees an unrelated token rotate") {
          const token = document.querySelector("input");
          if (!token) throw Error("Missing token");
          token.value = "two";
        }
        if (change === "sees a form counter increment") {
          const counter = document.getElementById("counter");
          if (!counter) throw Error("Missing counter");
          counter.textContent = "2 online";
        }
      }, change),
    );
    expect(result).toBeUndefined();
    expect(s.pending).toBeUndefined();
    expect(await page.title()).toBe("1");
  });
}

test("an approved non-submit button needs fresh review for an edited message", async () => {
  const { go, c, page, clickAfterChange } = await clickFixture(compose, "approved");
  const result = await clickAfterChange(go, () =>
    page.locator("textarea").evaluate((el: HTMLTextAreaElement) => {
      el.value = "A different message";
    }),
  );
  expect(await page.title()).toBe("");
  await expectFreshReview(c, result);
  expect(await page.title()).toBe("");
});

for (const mode of ["browse", "granted"] as const) {
  test(`${mode} refuses a changed same-site href until a fresh observation`, async () => {
    const { go, page, c, url, sent, clickAfterChange } = await clickFixture(
      '<a data-testid="go" href="/first">Read</a>',
      mode,
    );
    const result = await clickAfterChange(go, () =>
      page.locator("a").evaluate((el: HTMLAnchorElement) => {
        el.href = "/send";
      }),
    );
    expect(sent).toEqual([]);
    expect(page.url()).toBe(`${url}/`);
    expect(codeOf(result)).toBe("stale_snapshot");
    await c.click((await c.observe())("go"));
    expect(sent).toEqual(["GET"]);
  });
}

test("an inspected button is stale if the isolated world remembers another node", async () => {
  const { go, page, clickAfterChange } = await clickFixture(
    `${button}<button>Send</button>`,
    "approved",
  );
  // Replace only the isolated world's reviewed identity. The original handle is still
  // connected with unchanged facts, so neither detachment nor a digest change can refuse it.
  const result = await clickAfterChange(go, () =>
    page.locator("button").last().locator("poolnode=review").textContent(),
  );
  expect(await page.title()).toBe("");
  expect(codeOf(result)).toBe("stale_snapshot");
});

for (const mode of ["approved", "granted", "hover"] as const) {
  for (const outer of [true, false]) {
    if (outer && mode === "hover") continue;
    for (const reason of ["abort", "takeover"]) {
      const where = outer ? "an outer-frame" : "a same-frame";
      test(`${mode} behind ${where} cover stops on ${reason} without input or session loss`, async () => {
        const { s, id, go, page } = await clickFixture(
          spacer + (outer ? childButton : button) + cover,
          mode === "hover" ? "browse" : mode,
        );
        const cancel = new AbortController();
        const action = { kind: mode === "hover" ? "hover" : "click", ref: go };
        const retryWindow = 1500;
        page.setDefaultTimeout(retryWindow);
        await watchInput(page);
        const running = s
          .run(agent, { tabId: id, generation: 0, action }, cancel.signal)
          .catch((e) => e);
        // Wait for the action to scroll the target into view behind the cover.
        const covered = await page.waitForFunction(() => {
          const box = document.querySelector("button,iframe")?.getBoundingClientRect();
          return (
            box && scrollY > 0 && document.elementFromPoint(box.x + 5, box.y + 5)?.id === "cover"
          );
        });
        await covered.dispose();
        const waiting = await Promise.race([
          running.then(() => false),
          Bun.sleep(200).then(() => true),
        ]);
        expect(waiting).toBe(true);
        expect(await page.title()).toBe("");
        const transfer = reason === "takeover" ? s.takeover(id) : undefined;
        if (!transfer) cancel.abort();
        await page
          .evaluate(() => document.getElementById("cover")?.remove())
          .catch((error) => {
            if (!page.isClosed()) throw error;
          });
        const result = await running;
        expect(codeOf(result)).not.toBe("outcome_unknown");
        expect(s.state).toBe("running");
        if (transfer) {
          await transfer;
          expect(s.tabs[0]?.ownership.controller).toBe("human");
        }
        // A rejected operation must not leave a pending pointer retry behind.
        await Bun.sleep(retryWindow);
        expect(await page.title()).toBe("");
        expect(result).toBeInstanceOf(Error);
      }, 15000);
    }
  }
}

test("one approval clicks an unchanged button only once", async () => {
  const { c, page, approve } = await visit(button);
  const { go } = await approve();
  expect(await c.click(go)).toBeUndefined();
  await expect(c.click(go)).rejects.toMatchObject({ code: "approval_required" });
  expect(await page.title()).toBe("1");
});

test("a browse link can change its same-site href on mousedown", async () => {
  const { c, page, url, sent } = await visit(
    '<a data-testid="go" href="/first" onmousedown="this.href=\'/send\'">Go</a>',
    { classifyClick: () => "browse" },
  );
  expect(await c.click((await c.observe())("go"))).toBeUndefined();
  expect(page.url()).toBe(`${url}/send`);
  expect(sent).toEqual(["GET"]);
});

for (const abort of [true, false]) {
  const outcome = abort ? "cancelled on abort at handle resolution" : "denied without abort";
  test(`external link is ${outcome}`, async () => {
    const { s, id, c, page } = await visit(
      '<a data-testid="go" href="mailto:test@example.invalid" onclick="document.title+=1">Contact</a>',
    );
    const cancel = new AbortController();
    if (abort) onHandle(page, () => cancel.abort());
    const action = { kind: "click", ref: (await c.observe())("go") };
    const result = await s
      .run(agent, { tabId: id, generation: 0, action }, cancel.signal)
      .catch((e) => e);
    expect(cancel.signal.aborted).toBe(abort);
    expect(await page.title()).toBe("");
    expect(result).toBeInstanceOf(Error);
    expect(codeOf(result)).toBe(abort ? "cancelled" : "permission_denied");
    expect(result).toMatchObject(abort ? { name: "AbortError" } : { code: "denied" });
  });
}

for (const stage of ["initial", "refreshed"]) {
  test(`closing a tab during ${stage} review disposal leaves siblings usable`, async () => {
    const { s, id, c, page, url, approve } = await visit(
      '<a data-testid="go" href="/first" onmouseenter="this.href=\'/send\';document.title=1">Go</a>',
    );
    const sibling = client(s, await s.open(), agent);
    await sibling.goto(url);
    onDispose(page, async () => {
      if (stage === "initial" || (await page.title()) === "1") await s.closeTab(id);
    });
    const go = stage === "initial" ? (await c.observe())("go") : (await approve()).go;
    await expect(c.click(go)).rejects.toBeInstanceOf(Error);
    expect(page.isClosed()).toBe(true);
    expect(s.pending).toBeUndefined();
    expect(s.state).toBe("running");
    expect(await sibling.text()).toBe("Go");
  });
}

test("closing during handle disposal preserves a completed approved click", async () => {
  const { s, c, page, approve } = await visit(button);
  let title: string | undefined;
  onDispose(page, async () => {
    title = await page.title();
    if (title === "1") await s.close();
  });
  const { go } = await approve();
  const result = await c.click(go).catch((e) => e);
  expect({ title, result, state: s.state }).toEqual({
    title: "1",
    result: undefined,
    state: "cancelled",
  });
});

test("closing during disposal after a refused native navigation preserves the denial", async () => {
  const { s, c, page, approve, sent } = await visit(
    '<a data-testid="go" href="/first" onclick="this.href=\'/send\';document.title=1">Go</a>',
  );
  onDispose(page, async () => {
    if ((await page.title()) === "1") await s.close();
  });
  const { go } = await approve();
  await expect(c.click(go)).rejects.toMatchObject({ code: "denied" });
  expect(sent).toHaveLength(0);
  expect(s.state).toBe("cancelled");
});

for (const kind of ["granted", "approved"] as const) {
  test(`${kind} click excludes a sibling after classification and before its effect`, async () => {
    let armed = false;
    const { s, c, page, url, held, approve } = await visit(button, {
      classifyClick: () => {
        if (armed) {
          armed = false;
          void page.evaluate("hold()");
        }
        return kind === "granted" ? "granted" : "submit";
      },
    });
    const other = client(s, await s.open(), agent);
    await other.goto(url);
    const go = (await other.observe())("go");
    const ref = kind === "granted" ? (await c.observe())("go") : (await approve()).go;
    armed = true;
    const click = c.click(ref);
    await held;
    const second = await other.click(go).catch((e) => e);
    release();
    await click;
    expect(await page.title()).toBe("1");
    expect(await page.context().pages()[1]?.title()).toBe("");
    expect(second).toMatchObject({ code: "closed" });
    expect(s.pending).toBeUndefined();
  });
}

for (const kind of ["browse", "granted", "approved"] as const) {
  test(`aborting after classification prevents dispatch of the ${kind} click`, async () => {
    const cancel = new AbortController();
    let armed = false;
    const { s, id, c, page, approve, sent } = await visit(
      `<button data-testid="go" onclick="document.title=1;
        const xhr=new XMLHttpRequest(); xhr.open('POST','/send',false); xhr.send()">Send</button>`,
      {
        classifyClick: () => {
          if (armed) queueMicrotask(() => cancel.abort());
          return kind === "approved" ? "submit" : kind;
        },
      },
    );
    const ref = kind === "approved" ? (await approve()).go : (await c.observe())("go");
    armed = true;
    const action = { kind: "click", ref };
    const result = await s
      .run(agent, { tabId: id, generation: 0, action }, cancel.signal)
      .catch((e) => e);
    expect(sent).toHaveLength(0);
    expect(await page.title()).toBe("");
    expect(result).toMatchObject({ name: "AbortError" });
    expect(s.state).toBe("running");
    // The one-shot approval was spent before the abort. Retrying requires fresh review.
    if (kind === "approved") {
      armed = false;
      await expect(c.click(ref)).rejects.toMatchObject({ code: "approval_required" });
      expect(sent).toHaveLength(0);
    }
  });
}

test("transfer during scoped screenshot disposal returns stale without bytes", async () => {
  const { s, id, c, page } = await visit(button);
  onDispose(page, async () => {
    s.transfer(id, "human");
  });
  const ref = (await c.observe())("go");
  const result = await c.run({ kind: "screenshot", ref }).catch((e) => e);
  expect(s.tabs[0]?.ownership.controller).toBe("human");
  expect(Buffer.isBuffer(result)).toBe(false);
  expect(result).toMatchObject({ code: "stale" });
});

test("aborting during private value inspection returns no screenshot", async () => {
  const { s, id, block } = await visit("<p>Ready</p>");
  const human = await s.takeover(id);
  await s.humanInput(id, { kind: "keyDown", key: "Shift" }, human.generation);
  const generation = await s.handback(id, human.generation);
  await client(s, id, agent, generation).observe();
  const resume = await block();
  const cancel = new AbortController();
  const shot = s
    .run(agent, { tabId: id, generation, action: { kind: "screenshot" } }, cancel.signal)
    .catch((e) => e);
  await Bun.sleep(0);
  cancel.abort();
  await resume();
  expect(Buffer.isBuffer(await shot)).toBe(false);
  expect(await shot).toMatchObject({ name: "AbortError" });
});

test("aborting during approved link frame lookup prevents mouseenter", async () => {
  const { s, id, page, approve } = await visit(
    '<a data-testid="go" href="/send" onmouseenter="document.title=1">Go</a>',
  );
  const cancel = new AbortController();
  onHandle(page, (node) => {
    const owner = node.ownerFrame.bind(node);
    node.ownerFrame = async () => {
      const frame = await owner();
      cancel.abort();
      return frame;
    };
  });
  const { go } = await approve();
  const action = { kind: "click", ref: go };
  await expect(
    s.run(agent, { tabId: id, generation: 0, action }, cancel.signal),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(await page.title()).toBe("");
});

test("closing a tab interrupts its active wait promptly", async () => {
  const { s, id, c } = await visit("Waiting");
  const wait = c.run({ kind: "wait", ms: 2000 }).catch((e) => e);
  await Bun.sleep(50);
  await s.closeTab(id);
  const error = await Promise.race([wait, Bun.sleep(1000)]);
  expect(error).toBeInstanceOf(Error);
  expect(codeOf(error)).toBe("action_failed");
});

test("a queued forced handback cancels choosers and resumes clipboard and diagnostics", async () => {
  const requests: string[] = [];
  const { s, id, c, page } = await visit('<input type="file">', {
    onFileChooser: (req) => requests.push(req.id),
  });
  const input = page.locator("input");
  await input.setInputFiles({
    name: "chosen.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("ok"),
  });
  expect(await input.evaluate((el: HTMLInputElement) => el.files?.length)).toBe(1);
  // Keep the tab queue occupied while both synchronous transfers take effect.
  const wait = c.run({ kind: "wait", ms: 1000 });
  await Bun.sleep(0);
  s.transfer(id, "human");
  s.transfer(id, agent);
  const chooser = page.waitForEvent("filechooser");
  const written = await page.evaluate(async () => {
    document.querySelector("input")?.click();
    console.log("agent resumed");
    return navigator.clipboard.writeText("agent").then(
      () => true,
      () => false,
    );
  });
  await chooser;
  await wait;
  expect(requests).toHaveLength(0);
  const files = await input.evaluate((el: HTMLInputElement) => el.files?.length);
  const logged = (await s.diagnostics(id)).console.some((e) => e.text === "agent resumed");
  expect({ files, written, logged }).toEqual({ files: 0, written: true, logged: true });
});

test("the first snapshot after four queued agent transfers uses the current generation", async () => {
  const { s, id, c } = await visit(button);
  const wait = c.run({ kind: "wait", ms: 200 });
  await Bun.sleep(0);
  let generation = s.transfer(id, "human");
  for (let i = 0; i < 4; i++) generation = s.transfer(id, agent);
  const [, ref] = await Promise.all([wait, client(s, id, agent, generation).observe()]);
  expect(ref("go")).toBeTruthy();
});

test("a scoped screenshot leaves capacity free while resolving its target", async () => {
  const { c, block } = await visit(button);
  const ref = await c.observe();
  const resume = await block();
  const shot = c.run({ kind: "screenshot", ref: ref("go") });
  await Bun.sleep(0);
  const slot = scheduler.screenshots.tryAcquire();
  slot?.();
  await resume();
  expect(Buffer.isBuffer(await shot)).toBe(true);
  expect(slot).toBeDefined();
});

test("a blob document has no HTTP origin for task listings", async () => {
  const { s, id, page } = await visit("Blob");
  await page.goto(
    await page.evaluate(() => URL.createObjectURL(new Blob(["test"], { type: "text/html" }))),
  );
  expect(s.origin(id)).toBeNull();
});

test("a disappearing approved button is stale and its approval is spent", async () => {
  let remove = false;
  const { s, c, page, approve, sent } = await visit(
    '<button data-testid="go" onclick="document.title+=1;fetch(\'/send\')">Send</button>',
    {
      classifyClick: () => {
        if (remove)
          void page.evaluate("window.saved=document.querySelector('button'); saved.remove()");
        return "submit";
      },
    },
  );
  const { review, go } = await approve();
  // A detached ref must time out before we reattach the very same button.
  page.setDefaultTimeout(1000);
  remove = true;
  await expect(c.click(go)).rejects.toMatchObject({ code: "stale" });
  expect(await page.title()).toBe("");
  expect(s.state).toBe("running");
  remove = false;
  await page.evaluate("document.body.append(saved)");
  await expect(c.click(go)).rejects.toMatchObject({ code: "approval_required" });
  expect(s.pending).toEqual(review);
  expect(sent).toHaveLength(0);
}, 15000);
