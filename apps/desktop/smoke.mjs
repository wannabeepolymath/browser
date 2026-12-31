import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as https } from "node:https";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { connect } from "@browzer/sdk";
import executablePath from "electron";
import { _electron } from "playwright-core";
import { exerciseAgents, external, gone, tree } from "./agent-smoke.mjs";

assert.doesNotMatch(
  readFileSync(join(import.meta.dirname, "dist/page.cjs"), "utf8"),
  /offerLogin|answerLogin|neverSave|\.password\(|node:|sqlite|CREATE TABLE|safeStorage/i,
  "The sandboxed page preload must not include Node or password vault code",
);
delete process.env.ELECTRON_RUN_AS_NODE;
const dir = mkdtempSync(join(tmpdir(), "browzer-hidden-"));
const socketPath = join(dir, "agents", "browzer.sock");
const folder = join(dir, process.env.BROWZER_CAPTURE_DEFAULT ? "Downloads" : "Saved pages");
mkdirSync(folder);
const fixture = join(dir, "Google", "Chrome", "Default");
mkdirSync(fixture, { recursive: true });
const leaf = (name) => ({ type: "url", name, url: `https://example.org/${name}` });
writeFileSync(
  join(fixture, "Bookmarks"),
  JSON.stringify({
    roots: {
      bar: {
        type: "folder",
        children: [leaf("Reading"), { type: "folder", name: "Work", children: [leaf("Research")] }],
      },
    },
  }),
);
const visits = new DatabaseSync(join(fixture, "History"));
visits.exec(`CREATE TABLE urls(id INTEGER PRIMARY KEY,url TEXT,title TEXT);
 CREATE TABLE visits(url INTEGER,visit_time INTEGER);
 INSERT INTO urls VALUES(1,'https://example.org/research','Research');
 WITH RECURSIVE t(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM t WHERE n<2448)
 INSERT INTO visits SELECT 1,13344473600124000+n*1000 FROM t;`);
visits.close();
async function importSection(page) {
  const section = page.getByRole("region", { name: "Import from another browser" });
  await section.getByRole("combobox", { name: "Browser" }).selectOption("Chrome");
  await section.getByRole("combobox", { name: "History range" }).waitFor();
  return section;
}
async function smokePasswords(input = "", output = "") {
  await app.evaluate(
    ({ app }, [input, output]) => {
      // Opaque test tokens last only for this process. Never use the system Keychain.
      const values = new Map();
      app.smokeCrypto = {
        async isAsyncEncryptionAvailable() {
          return true;
        },
        async encryptStringAsync(text) {
          const key = String(values.size);
          values.set(key, text);
          return Buffer.from(key);
        },
        async decryptStringAsync(bytes) {
          const result = values.get(bytes.toString());
          if (result && result === app.unreadableFixture) throw Error("Unreadable fixture");
          return { result, shouldReEncrypt: false };
        },
      };
      process.env.BROWZER_PASSWORD_IMPORT = input;
      process.env.BROWZER_PASSWORD_EXPORT = output;
      process.env.BROWZER_PASSWORD_AUTH = "no";
    },
    [input, output],
  );
}
async function exercisePasswords(page, captures) {
  const input = join(dir, "logins.csv");
  const output = join(dir, "export.csv");
  const rows = [
    "https://shop.example,ada@example.test,synthetic-horse",
    "https://mail.example,lee@example.test,synthetic-sun",
  ];
  writeFileSync(
    input,
    ["url,username,password", ...rows, rows[0], "http://shop.example,a,b"].join("\n"),
  );
  await smokePasswords(input, output);
  const list = (p) => p.evaluate(() => window.browzer.passwords({ op: "list" }));
  assert.ok((await list(page)).error);
  await page.evaluate(() => window.browzer.send("command", "settings"));
  const section = page.getByRole("region", { name: "Passwords" });
  const button = (name) => section.getByRole("button", { name, exact: true }).first();
  const focused = async (name) => {
    await button(name).and(section.locator(":focus")).waitFor();
    assert.equal(await page.locator(".settings-links [aria-current]").innerText(), "Passwords");
  };
  const secret = page.getByText("synthetic-horse", { exact: true });
  async function capture(name) {
    await section.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await delay(160);
    assert.equal(await visible(), false);
    await page.screenshot({ path: join(captures, `${name}.png`) });
  }
  await section.getByText("No saved passwords.").waitFor();
  assert.deepEqual(await list(page), { entries: [] });
  if (process.env.BROWZER_NOTES_CAPTURES) {
    const notes = section.getByRole("region", { name: "Secure notes" });
    const search = page.getByRole("searchbox", { name: "Search settings" });
    await search.fill("Secure notes");
    await search.press("Enter");
    assert.ok(await notes.evaluate((el) => el === document.activeElement));
    const click = (name) => notes.getByRole("button", { name, exact: true }).first().click();
    const body = notes.getByLabel("Note body");
    const theme = async (mode) => {
      await page.getByLabel("Browser color mode").selectOption(mode);
      await page.locator(`[data-theme="${mode}"]`).waitFor();
    };
    await notes.getByText("Notes you add are encrypted with your saved passwords.").waitFor();
    for (const mode of ["light", "dark"]) {
      await theme(mode);
      await capture(`${mode}-empty`);
      assert.equal(await page.locator(".settings-links [aria-current]").innerText(), "Passwords");
    }
    for (const title of ["Home network", "Travel details"]) {
      await click("New note");
      await notes.getByRole("heading", { name: "New secure note" }).waitFor();
      await notes.getByLabel("Note title").fill(title);
      await body.fill(
        title === "Home network" ? "Guest Wi-Fi" : "Reservation for two\nCheck in after 3 pm.",
      );
      await click("Save");
      await notes.getByText(title).waitFor();
      assert.ok(
        await notes.locator("[data-new-note]").evaluate((el) => el === document.activeElement),
      );
    }
    await click("Open");
    await notes.getByText(/Touch ID is required/).waitFor();
    assert.equal(await body.count(), 0);
    await click("New note");
    await click("Cancel");
    await app.evaluate(() => {
      process.env.BROWZER_PASSWORD_AUTH = "yes";
    });
    for (const mode of ["light", "dark"]) {
      await theme(mode);
      await body.waitFor({ state: "detached" });
      await capture(`${mode}-list`);
      await click("Open");
      assert.equal(await body.inputValue(), "Reservation for two\nCheck in after 3 pm.");
      await notes.getByRole("heading", { name: "Edit secure note" }).waitFor();
      for (const label of ["Note title", "Note body"]) {
        assert.ok(await notes.getByText(label, { exact: true }).isVisible());
        assert.ok(await notes.getByRole("textbox", { name: label, exact: true }).isVisible());
      }
      assert.equal(
        await notes.getByRole("button", { name: /^(New note|Open|Delete)$/ }).count(),
        0,
      );
      await capture(`${mode}-editor`);
    }
    await click("Cancel");
    assert.ok(
      await notes
        .locator("[data-open-note]")
        .first()
        .evaluate((el) => el === document.activeElement),
    );
    await click("Delete");
    await click("Confirm delete");
    await notes.getByText("Travel details").waitFor({ state: "detached" });
    return;
  }
  for (const theme of ["light", "dark"]) {
    await page.getByLabel("Browser color mode").selectOption(theme);
    await page.locator(`[data-theme="${theme}"]`).waitFor();
    await button("Import from CSV…").click();
    await section
      .getByText(
        theme === "light"
          ? "2 imported · 1 duplicate · 1 skipped"
          : "0 imported · 3 duplicates · 1 skipped",
      )
      .waitFor();
    await section.getByText("lee@example.test").waitFor();
    await section.getByText(/Check that each row has an HTTPS address/).waitFor();
    await capture(`${theme}-import`);
    await focused("Import from CSV…");
    const search = section.getByLabel("Search sites or usernames");
    assert.equal(await search.getAttribute("placeholder"), "Search passwords");
    await search.fill("ADA");
    assert.equal(await section.getByText("lee@example.test").count(), 0);
    const guidance = section.getByText(/Check that each row has an HTTPS address/);
    assert.ok(await guidance.isVisible());
    await search.clear();
    assert.ok(await guidance.isVisible());
    await button("Dismiss password notice").click();
    await capture(`${theme}-list`);
    assert.ok(await search.evaluate((el) => document.activeElement === el));
    assert.equal(await page.locator(".settings-links [aria-current]").innerText(), "Passwords");
    assert.equal(await section.getByText(/Check that each row has an HTTPS address/).count(), 0);
    await app.evaluate(() => {
      process.env.BROWZER_PASSWORD_AUTH = "no";
    });
    await button("Show password").click();
    await section.getByText(/Touch ID is required/).waitFor();
    await section
      .getByRole("alert")
      .filter({ hasText: "Touch ID is required" })
      .locator("svg")
      .waitFor();
    assert.equal(await secret.count(), 0);
    await section.getByRole("alert").filter({ hasText: "Try again" }).waitFor();
    assert.equal(await button("Show password").getAttribute("aria-expanded"), "false");
    await capture(`${theme}-denied`);
    await app.evaluate(() => {
      process.env.BROWZER_PASSWORD_AUTH = "yes";
    });
    await button("Show password").click();
    await secret.waitFor();
    await section.getByText(/^Hides in \d+s$/).waitFor();
    assert.equal(await button("Hide password").getAttribute("aria-expanded"), "true");
    await capture(`${theme}-reveal`);
    await focused("Hide password");
    await button("Hide password").click();
    await secret.waitFor({ state: "detached" });
    await focused("Show password");
  }
  await button("Export all passwords…").click();
  await section.getByText("Passwords exported.").waitFor();
  await focused("Export all passwords…");
  assert.equal(statSync(output).mode & 0o777, 0o600);
  const text = readFileSync(output, "utf8");
  assert.ok(rows.every((row) => text.replaceAll('"', "").includes(row)));
  assert.equal(await section.locator("[aria-live] .warning").count(), 0);
  await app.evaluate(({ app }) => {
    app.unreadableFixture = "synthetic-horse";
  });
  await button("Export all passwords…").click();
  await section
    .locator("[aria-live]")
    .getByText("1 saved login couldn't be read on this Mac and was left out. Exported 1 password.")
    .waitFor();
  assert.equal(await section.locator("[aria-live] .warning").count(), 1);
  await app.evaluate(({ app }) => {
    delete app.unreadableFixture;
  });
  await button("Edit password").click();
  await section.getByLabel("New password").fill("synthetic-new");
  await button("Save").click();
  await section.getByText("Password updated.").waitFor();
  await button("Show password").click();
  await section.getByText("synthetic-new").waitFor();
  await button("Delete").click();
  assert.ok(await button("Confirm delete").evaluate((el) => el.classList.contains("warning")));
  await button("Confirm delete").click();
  await section.getByText("Login deleted.").waitFor();
  assert.deepEqual(
    (await list(page)).entries.map((e) => e.username),
    ["lee@example.test"],
  );
  const opened = nextChromeWindow();
  await page.evaluate(() => window.browzer.send("command", "private"));
  const privatePage = await opened;
  await privatePage.getByText("Private window", { exact: true }).waitFor();
  await privatePage.evaluate(() => window.browzer.send("command", "settings"));
  await privatePage.getByRole("heading", { name: "Settings" }).waitFor();
  assert.ok((await list(privatePage)).error);
  assert.equal(await privatePage.getByRole("region", { name: "Passwords" }).count(), 0);
}

const spaceShots = process.env.BROWZER_SPACE_CAPTURES;
const startup = new DatabaseSync(join(dir, "browser.sqlite"));
startup.exec("CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT)");
startup.prepare("INSERT INTO kv VALUES('folder',?)").run(JSON.stringify(folder));
if (spaceShots)
  startup
    .prepare("INSERT INTO kv VALUES('spacePartitions',?)")
    .run(JSON.stringify([crypto.randomUUID()]));
startup.close();
let homepageUserAgent;
const filterShots = process.env.BROWZER_FILTER_CAPTURES;
const blockingSmoke = process.env.BROWZER_BLOCKING_SMOKE || filterShots;
const peekShots = process.env.BROWZER_PEEK_CAPTURES;
const readerShots = process.env.BROWZER_READER_CAPTURES;
const photos = [];
let trackerHits = 0;
const server = createServer((req, res) => {
  if (req.url === "/photo") {
    photos.push([req.headers.cookie, req.headers.referer]);
    res.writeHead(200, {
      "Content-Type": "image/svg+xml",
      "Set-Cookie": "image=yes; SameSite=None; Secure",
    });
    return res.end(
      '<svg xmlns="http://www.w3.org/2000/svg" width="840" height="180"><path fill="#b8d6db" d="M0 0H840V180H0z"/><path fill="#598688" d="M0 95Q420 190 840 65V180H0z"/><circle fill="#fff3d6" cx="650" cy="60" r="30"/></svg>',
    );
  }
  if (req.url === "/article") {
    res.writeHead(200, { "Content-Type": "text/html", "Set-Cookie": "owner=yes" });
    return res.end(`<!doctype html><meta charset="utf-8"><title>A morning on the estuary</title><meta name="author" content="Mira Wells">
      <article><h1>A morning on the estuary</h1>
      <figure><img src="/photo" onload="document.body.id='ran'"><figcaption>The tide turns at seven.</figcaption></figure>
      <script>document.body.dataset.script='ran'</script><form><input></form><iframe></iframe>
      <img src="data:,bad"><img src="/tiny" width="1"><img hidden src="/hidden">
      <a href="javascript:alert(1)">From the</a> <a href="data:,bad">coastal survey</a> · <a href="/notes">Notes</a>
      <h2>At low tide</h2>${"<p>Before sunrise the mudflats stretch all the way to the far bank. A curlew moves along the edge of the water, stopping every few steps to probe the sand. At this hour the only other sound is the knock of boats against the pier.</p>".repeat(9)}</article>`);
  }
  if (req.url === "/notes" || req.url === "/reading") {
    const notes = req.url === "/notes";
    const title = notes ? "Field notes" : "Reading list";
    res.setHeader("Content-Type", "text/html");
    return res.end(`<!doctype html><title>${title}</title>
      <style>body{margin:${peekShots && notes ? "3%" : "10%"};font:16px/1.6 system-ui;color:#254744;background:${notes ? "#fbf7ee" : "#f2f7f5"}}
      h1{font:36px Georgia}p{padding:18px 0;border-top:1px solid #25474433}</style>
      <small>COASTAL SURVEY</small><h1>${title}</h1>
      ${(notes
        ? [
            "Low tide at 7 am. The sandbar is visible from the pier.",
            "Check the nesting sites before noon.",
          ]
        : [
            "A guide to the intertidal zone",
            "Salt marshes and the changing tide",
            "Birds of the estuary",
          ]
      )
        .map((s) => `<p>${s}</p>`)
        .join("")}
      ${peekShots ? '<a href="/reading">Read more</a> &middot; <a href="/next">Next</a>' : ""}`);
  }
  if (blockingSmoke && req.url === "/blocking") {
    res.setHeader("Content-Type", "text/html");
    // EasyPrivacy's ://analytics.*/collect rule. Same path, different loopback hosts.
    return res.end(`<!doctype html><body>
      <script src="/collect.js"></script><script src="${tracker}collect.js"></script>
      <script>document.title = document.body.textContent = window.scripts</script>`);
  }
  if (blockingSmoke && req.url === "/collect.js") {
    const listed = req.headers.host === new URL(tracker).host;
    if (listed) trackerHits++;
    res.setHeader("Content-Type", "application/javascript");
    return res.end(
      listed
        ? 'window.scripts = window.scripts ? "First party and tracker" : "Tracker only"'
        : 'window.scripts = "First party"',
    );
  }
  if (req.url === "/submit") {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
    });
    req.on("end", () => res.end(`${req.method} ${data}`));
    return;
  }
  if (req.url === "/") homepageUserAgent = req.headers["user-agent"];
  if (req.url === "/slow") {
    res.setHeader("Content-Disposition", 'attachment; filename="slow.txt"');
    res.setHeader("Content-Type", "application/octet-stream");
    res.write("Start".repeat(2000));
    const timer = setInterval(() => res.write("more".repeat(1024)), 100);
    res.on("close", () => clearInterval(timer));
    return;
  }

  if (req.url === "/file") {
    res.setHeader("Content-Disposition", 'attachment; filename="hello.txt"');
    res.end("Local download");
    return;
  }
  res.setHeader("Content-Type", "text/html");
  res.end(
    '<!doctype html><title>Local library</title><p>Local reading list</p><a target="_blank" href="/two">Another page</a>',
  );
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/`;
const tracker = url.replace("127.0.0.1", "analytics.localhost");
const captures = process.env.BROWZER_LOGIN_CAPTURES;
const httpsShots = process.env.BROWZER_HTTPS_CAPTURES;
const headless = captures && process.env.BROWZER_LOGIN_HEADLESS;
const flags = [];
if (blockingSmoke || process.env.BROWZER_TRANSLATE_SMOKE || spaceShots)
  flags.push(
    "--host-resolver-rules=MAP analytics.localhost 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  );
let posts = 0;
const origins = [];
if (captures || httpsShots) {
  const key = join(dir, "key.pem");
  const cert = join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-days",
      "1",
    ],
    { stdio: "ignore" },
  );
  const tls = { key: readFileSync(key), cert: readFileSync(cert) };
  const spki = new X509Certificate(tls.cert).publicKey.export({ type: "spki", format: "der" });
  flags.push(
    `--ignore-certificate-errors-spki-list=${createHash("sha256").update(spki).digest("base64")}`,
  );
  if (headless) {
    // Mirror only the installed shell's relative Playwright path inside this temporary run.
    const wrapper = join(dir, "engines", ...headless.split(sep).slice(-3));
    mkdirSync(dirname(wrapper), { recursive: true });
    writeFileSync(
      wrapper,
      `#!/bin/sh
echo "$$" > "$BROWZER_SMOKE_DIR/headless.pid"
exec "$BROWZER_LOGIN_HEADLESS" "$@" "${flags[0]}"
`,
      { mode: 0o700 },
    );
  }
  if (httpsShots)
    flags.push(
      "--host-resolver-rules=MAP *.browzer.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    );
  for (let i = 0; i < (httpsShots ? 1 : 2); i++) {
    const site = https(tls, (req, res) => {
      if (req.url === "/timeout") return;
      if (req.url === "/downgrade")
        return res.writeHead(302, { Location: `http://${req.headers.host}/plain` }).end();
      if (req.method === "POST") return res.writeHead(303, { Location: `/?done=${++posts}` }).end();
      res.setHeader("Content-Type", "text/html");
      res.end(`<!doctype html><title>Example sign in</title>
        <form method="post" action="/session"><input type="email" data-testid="username" aria-label="Email" autocomplete="username">
        <input type="password" data-testid="password" aria-label="Password" autocomplete="current-password"><button data-testid="submit">Sign in</button></form>
        <p id="status"></p><script>
          function check() {
            document.getElementById("status").textContent =
              !window.browzer && [...document.querySelectorAll("input")].every(input=>!input.value) ? "Empty fields" : "Populated";
          }
          if (location.pathname === "/signup") document.querySelector("input[type=password]").autocomplete = "new-password";
          check(); if (${!!headless}) addEventListener("input",check);
        </script>`);
    });
    await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
    server.on("close", () => site.close());
    origins.push(`https://127.0.0.1:${site.address().port}/`);
  }
}

function watchLogins() {
  window.canaryHits = 0;
  const check = (text) => {
    if (text.includes("fake-canary-")) window.leaked = true;
  };
  window.browzer.subscribe((state) => {
    const text = JSON.stringify(state);
    check(text);
    window.canaryHits += text.split("fake-canary-owner-vault-4").length - 1;
    if (window.checkExclusion && (state.canFill || state.fill || state.login))
      window.offered = true;
    if (state.fill?.generate) window.candidate = state.fill.generate;
    if (Array.isArray(state.fill))
      window.pick = state.fill.find((a) => a.username === "ada@example.test")?.id;
  });
  new MutationObserver(() => check(document.body.innerHTML)).observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
  });
}
async function exerciseLogins(page, cmd) {
  const touchID = page.getByRole("checkbox", { name: "Ask for Touch ID before filling" });
  if (process.env.BROWZER_FILL_TOUCH_ID_SMOKE) {
    await cmd("settings");
    await page.getByText("Touch ID isn’t available on this Mac right now.").waitFor();
    assert.ok(await touchID.isDisabled());
    await cmd("close");
    await touchID.waitFor({ state: "detached" });
  }
  await smokePasswords();
  await page.evaluate(watchLogins);
  const tray = page.locator(".tray.login-row");
  const button = (name) => tray.getByRole("button", { name, exact: true });
  const owner = (value) =>
    app.evaluate((_, value) => {
      process.env.BROWZER_PASSWORD_AUTH = value;
    }, value);
  async function visit(chrome, address) {
    const bar = chrome.getByLabel("Address or search");
    await bar.fill(address);
    await bar.press("Enter");
    await bar.blur();
    await chrome
      .getByRole("button", { name: "Example sign in", exact: true })
      .last()
      .waitFor({ timeout: 5000 });
    for (let i = 0; i < 100 && !app.windows().some((p) => p.url() === address); i++)
      await delay(30);
    const site = app.windows().find((p) => p.url() === address);
    assert.ok(site);
    site.setDefaultTimeout(5000);
    return site;
  }
  let site = await visit(page, origins[0]);
  const key = (chrome) => chrome.getByRole("button", { name: "Fill password", exact: true });
  const picker = page.getByRole("region", { name: "Saved logins" });
  const changed = picker.getByText("This page changed. Try again.");
  const closed = () => picker.waitFor({ state: "detached" });
  const empty = () =>
    site.evaluate(() => [...document.querySelectorAll("input")].every((field) => !field.value));
  const open = async () => {
    await key(page).click();
    await picker.getByText("ada@example.test").waitFor();
    assert.ok(
      await picker
        .getByRole("button", { name: "ada@example.test" })
        .evaluate((el) => getComputedStyle(el).backgroundColor !== "rgba(0, 0, 0, 0)"),
    );
    return page.evaluate(() => window.pick);
  };
  const replay = async (id) => {
    await page.evaluate((id) => window.browzer.send("fill", id), id);
    await delay(120);
    assert.ok(await empty());
  };

  let username;
  let count = 0;
  async function submit(value, how = "click", chrome = page) {
    count = posts;
    await site.locator("input[type=email]").fill(username);
    const field = site.locator("input[type=password]").first();
    await field.fill(`fake-canary-${value}`);
    if (how === "enter") await field.press("Enter");
    else await site.locator("button").click();
    await site.waitForURL(`**/?done=${++count}`);
    if (how === "silent") {
      await delay(180);
      assert.equal(await chrome.locator(".tray.login-row").count(), 0);
    }
  }
  if (headless) {
    const canary = "fake-canary-owner-vault-4";
    const origin = new URL(origins[0]).origin;
    username = "ada@example.test";
    await submit("owner-vault-4");
    await button("Save").click();
    await tray.waitFor({ state: "detached" });
    async function fillSaved() {
      await open();
      assert.equal(await picker.locator("bdi").count(), 1);
      assert.ok(await empty());
      await picker.getByText("ada@example.test").click();
      await closed();
      assert.ok(
        await site.evaluate((secret) => document.forms[0].elements[1].value === secret, canary),
      );
      await site.evaluate(() => document.forms[0].reset());
    }
    await fillSaved();
    console.log("PASS owner key and explicit fill");
    username = "other@example.test";
    for (const theme of ["light", "dark"]) {
      await submit("first");
      await button("Never for this site").click();
      await tray.waitFor({ state: "detached" });
      await submit("first", "silent");
      await fillSaved();
      await cmd("settings");
      await page.getByLabel("Browser color mode").selectOption(theme);
      await page.locator(`[data-theme="${theme}"]`).waitFor();
      const section = page.getByRole("region", { name: "Passwords" });
      const heading = section.getByRole("heading", {
        name: "Sites where Browzer never offers to save",
      });
      const capture = async (state) => {
        await section.evaluate((el) => el.scrollIntoView({ block: "center" }));
        await delay(160);
        assert.equal(await visible(), false);
        await page.screenshot({ path: join(captures, `${theme}-${state}.png`) });
      };
      await heading.waitFor();
      const neverSite = section.locator(`span[title="${origin}"]`);
      assert.equal(await neverSite.innerText(), new URL(origin).host);
      await capture("before");
      await section.getByRole("button", { name: "Allow saving again", exact: true }).click();
      await heading.waitFor({ state: "detached" });
      assert.equal(await neverSite.count(), 0);
      await section.getByText("ada@example.test").waitFor();
      await capture("after");
      await cmd("close");
      await submit("first");
      await button("Save").waitFor();
      await button("Dismiss").click();
      await tray.waitFor({ state: "detached" });
      console.log("PASS", theme, "Never suppresses offers, filling works, Remove restores offers");
    }
    async function excluded(chrome) {
      await chrome.evaluate(() => window.browzer.send("fill", "open"));
      await delay(200);
      assert.equal(await chrome.getByLabel("Reader", { exact: true }).count(), 0);
      assert.equal(await key(chrome).count(), 0);
      assert.equal(await chrome.locator(".login-row").count(), 0);
      assert.ok(!(await chrome.evaluate(() => window.offered)));
    }
    await cmd("agents");
    await page.locator("article.agents").waitFor();
    await page.evaluate(() => {
      window.checkExclusion = true;
    });
    const reports = await agentLogins(page, origin, excluded);
    const opened = nextChromeWindow();
    await cmd("private");
    const priv = await opened;
    await priv.getByText("Private window", { exact: true }).waitFor({ timeout: 5000 });
    await priv.evaluate(watchLogins);
    await priv.evaluate(() => {
      window.checkExclusion = true;
    });
    site = await visit(priv, origins[0]);
    await excluded(priv);
    assert.ok(await empty());
    await submit("private", "silent", priv);
    await excluded(priv);
    console.log("PASS private, no key, no vault fill, no offer after POST");
    const counts = { chrome: 0 };
    for (const chrome of [page, priv]) {
      assert.ok(!(await chrome.evaluate(() => window.leaked)));
      counts.chrome += await chrome.evaluate(() => window.canaryHits);
    }
    for (const [name, values] of Object.entries(reports)) {
      assert.ok(values.length);
      counts[name] = JSON.stringify(values).split(canary).length - 1;
      console.log(name, values.length);
    }
    console.log("Canary counts", counts);
    assert.ok(Object.values(counts).every((n) => n === 0));
    return;
  }
  for (const theme of ["light", "dark"]) {
    username = theme === "light" ? "ada@example.test" : "lee@example.test";
    await cmd("settings");
    await page.getByLabel("Browser color mode").selectOption(theme);
    await page.locator(`[data-theme="${theme}"]`).waitFor();
    await cmd("close");
    await page.getByLabel("Browser color mode").waitFor({ state: "detached" });
    async function capture(name) {
      await delay(150);
      assert.equal(await visible(), false);
      await page.screenshot({ path: join(captures, `${theme}-${name}.png`), scale: "css" });
    }
    await submit("first");
    await button("Save").waitFor();
    assert.ok((await tray.innerText()).includes(username));
    await page.getByLabel("Address or search").waitFor();
    await page.getByRole("button", { name: "Back", exact: true }).waitFor();
    await page.waitForFunction(() => !document.querySelector(".login-row .primary")?.disabled);
    await capture("save");
    assert.ok(
      await tray.locator("bdi, strong").evaluateAll((words) =>
        words.every((word) => {
          const range = document.createRange();
          range.selectNodeContents(word);
          return new Set([...range.getClientRects()].map((r) => r.top)).size === 1;
        }),
      ),
    );
    await button("Save").click();
    await tray.waitFor({ state: "detached" });
    await cmd("settings");
    await page.getByRole("region", { name: "Passwords" }).getByText(username).waitFor();
    if (process.env.BROWZER_FILL_TOUCH_ID_SMOKE) {
      assert.ok(!(await touchID.isChecked()));
      await page.getByText("Applies to saved passwords and one-time codes.").waitFor();
      await touchID.click();
      await page.locator('input[aria-labelledby="fill-touch-id"]:checked:enabled').waitFor();
      for (const mode of ["light", "dark"]) {
        await page.getByLabel("Browser color mode").selectOption(mode);
        await page.locator(`[data-theme="${mode}"]`).waitFor();
        await touchID.evaluate((el) => el.scrollIntoView({ block: "center" }));
        await capture(`${mode}-touch-id`);
      }
      await touchID.click();
      await page.getByText(/Touch ID is required/).waitFor();
      assert.ok(await touchID.isChecked());
      await cmd("close");
      await open();
      await picker.getByText(username).click();
      await changed.waitFor();
      assert.ok(await empty());
      await button("Dismiss").click();
      await closed();
      await owner("yes");
      await open();
      await picker.getByText(username).click();
      await closed();
      assert.equal(await site.locator("input[type=password]").inputValue(), "fake-canary-first");
      console.log("PASS unavailable, enabled, denied disable, denied fill and approved fill");
      return;
    }
    if (process.env.BROWZER_TOTP_SMOKE) {
      await owner("yes");
      const section = page.getByRole("region", { name: "Passwords" });
      const click = (name) => section.getByRole("button", { name, exact: true }).click();
      await page.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", {
          value: { writeText: async (v) => (window.copied = v) },
        });
      });
      const win = await app.browserWindow(page);
      const resize = (width) => win.evaluate((w, width) => w.setContentSize(width, 850), width);
      for (const mode of ["light", "dark"]) {
        await page.getByLabel("Browser color mode").selectOption(mode);
        await click("Add one-time code");
        const field = section.getByLabel("Setup key");
        for (const width of [1250, 760]) {
          await resize(width);
          await section.evaluate((el) => el.scrollIntoView({ block: "center" }));
          await capture(`${mode}-setup-${width}`);
          const [row, user, note, input, save, cancel] = await field.evaluate((el) => {
            const row = el.closest(".row");
            return [
              row,
              row.querySelector("span"),
              row.querySelector("p"),
              ...el.form.elements,
            ].map((item) => item.getBoundingClientRect().toJSON());
          });
          assert.ok(note.top >= user.bottom && input.top >= note.bottom);
          assert.equal(input.left, row.left);
          assert.equal(cancel.right, row.right);
          assert.equal(input.top, save.top);
          assert.equal(save.top, cancel.top);
          assert.ok(save.left > input.right && cancel.left > save.right);
          if (width === 1250) assert.ok(note.height < input.height);
        }
        await resize(1250);
        await field.fill("GEZDGNBVGY3TQOJQ".repeat(2));
        await click("Save");
        await click("Show code");
        await section.getByText("287082").waitFor();
        await capture(`${mode}-code`);
        await click("Copy");
        assert.equal(await page.evaluate(() => window.copied), "287082");
        if (mode === "light") {
          await click("Edit one-time code");
          await click("Cancel");
          await click("Edit one-time code");
          await click("Remove code");
        }
      }
      await cmd("close");
      const field = site.locator("input[type=password]");
      await field.evaluate((el) => (el.autocomplete = "one-time-code"));
      await field.focus();
      await open();
      await picker.getByText("Fill one-time code for").waitFor();
      assert.ok(await empty());
      await picker.getByText(username).click();
      await closed();
      assert.equal(await field.inputValue(), "287082");
      return;
    }
    await cmd("close");
    if (theme === "light") {
      await open();
      assert.equal(await picker.locator("bdi").count(), 1);
      assert.ok(await empty());
      await button("Dismiss").click();
      await closed();
    }
    await submit("first", "silent");
    await submit(`second-${theme}`, "enter");
    await button("Update").waitFor();

    await owner("no");
    await button("Update").click();
    await tray.getByText(/Touch ID is required/).waitFor();

    await button("Dismiss").click();
    await tray.waitFor({ state: "detached" });
    await submit("first", "silent");
    await owner("yes");
    await submit(`second-${theme}`);
    await button("Update").click();
    await tray.waitFor({ state: "detached" });
    await submit(`second-${theme}`, "silent");
    console.log(
      "PASS",
      theme,
      "same-origin redirect, Save, Settings, unchanged, denied and allowed Update",
    );
  }
  for (const theme of ["light", "dark"]) {
    await cmd("settings");
    await page.getByLabel("Browser color mode").selectOption(theme);
    await page.locator(`[data-theme="${theme}"]`).waitFor();
    await cmd("close");
    await key(page).waitFor();
    const capture = async (name, target = page) => {
      assert.equal(await visible(), false);
      await target.screenshot({ path: join(captures, `${theme}-${name}.png`) });
    };
    await capture("key");
    await site.evaluate(() => {
      window.observed = [];
      const record = () => {
        const inputs = [...document.querySelectorAll("input")].map((el) => el.value);
        if (inputs.some(Boolean) || document.body.innerHTML.includes("@example.test"))
          window.observed.push("read");
      };
      window.watch = setInterval(record, 10);
      addEventListener("message", () => window.observed.push("message"));
      new MutationObserver(record).observe(document.body, {
        attributes: true,
        subtree: true,
        childList: true,
      });
      for (const event of ["input", "change", "submit"])
        document.addEventListener(event, (e) => window.observed.push(e.target.type + event));
    });
    const id = await open();
    assert.ok(id);
    await picker.getByText("lee@example.test").waitFor();
    assert.equal(await picker.locator("bdi").count(), 2);
    await capture("accounts");
    assert.deepEqual(
      await site.evaluate(() => {
        clearInterval(window.watch);
        return window.observed;
      }),
      [],
    );
    await picker.getByText("ada@example.test").click();
    await closed();
    assert.ok(
      await site.evaluate(() => {
        const [user, pass] = document.querySelectorAll("input");
        return (
          user.value === "ada@example.test" &&
          pass.value === "fake-canary-second-light" &&
          !document.body.innerHTML.includes("lee@example.test")
        );
      }),
    );
    assert.deepEqual(await site.evaluate(() => window.observed), [
      "emailinput",
      "emailchange",
      "passwordinput",
      "passwordchange",
    ]);
    await capture("filled", site);
    await site.evaluate(() => document.forms[0].reset());
    await replay(id);
    await open();
    await site.evaluate(() => {
      const field = document.querySelector("input[type=password]");
      field.replaceWith(field.cloneNode());
    });
    await picker.getByText("lee@example.test").click();
    await changed.waitFor();
    assert.ok(await empty());
    await capture("changed");
    await button("Dismiss").click();
    await closed();
    await site.reload();
    console.log("PASS", theme, "key, explicit selection, form events, replay and replaced field");
    await cmd("new");
    const temp = await visit(page, origins[1]);
    const name = `signup-${theme}@example.test`;
    for (const step of ["drop", "edit", "save"]) {
      if (step === "save" && theme === "light") break;
      const signup = step === "drop" ? temp : site;
      await signup.locator("input[type=email]").fill(name);
      await signup.evaluate(() => {
        const field = document.querySelector("input[type=password]");
        field.autocomplete = "new-password";
        field.insertAdjacentHTML("afterend", '<input type="password" maxlength="16">');
        window.edits = new Set();
        document.oninput = (e) => window.edits.add(e.target);
        field.focus();
      });
      await key(page).click();
      await button("Reveal").waitFor();
      if (step === "edit") await capture("generated");
      await button("Reveal").click();
      await button("Hide").waitFor();
      if (step === "drop") {
        if (theme === "light") await temp.reload();
        else await cmd("close");
        await changed.waitFor();
        assert.ok(
          await page.evaluate(async () => !(await window.browzer.revealStrong(window.candidate))),
        );
        await button("Dismiss").click();
        if (theme === "light") await cmd("close");
        continue;
      }
      const secret = await tray.locator(".font-mono").innerText();
      assert.equal(secret.length, 16);
      if (step === "edit") await capture("reveal");
      await button("Use a strong password").click();
      await closed();
      const matches = (s) =>
        window.edits.size === 2 && [...window.edits].every((e) => e.value === s);
      assert.ok(await site.evaluate(matches, secret));
      const fields = site.locator("input[type=password]");
      if (step === "edit") await fields.nth(theme === "light" ? 0 : 1).fill("changed");
      await site.locator("button").click();
      await site.waitForURL(`**/?done=${++count}`);
      if (step === "edit") {
        await delay(180);
        assert.equal(await tray.count(), 0);
        continue;
      }
      await button("Save").click();
      await tray.waitFor({ state: "detached" });
      await key(page).click();
      await button(name).click();
      await closed();
      assert.ok(await site.evaluate((s) => document.forms[0].elements[1].value === s, secret));
      await site.locator("button").click();
      await site.waitForURL(`**/?done=${++count}`);
      console.log("PASS", theme, "generation, discard, edit, save and sign in");
    }
  }
  const stale = await open();
  await site.reload();
  await changed.waitFor();
  await replay(stale);
  await button("Dismiss").click();
  const inactive = await open();
  await cmd("new");
  await changed.waitFor();
  await replay(inactive);
  await button("Dismiss").click();
  await cmd("close");
  await open();
  await page.keyboard.press("Escape");
  await closed();
  await open();
  await site.locator("input[type=email]").click();
  await closed();
  await site.evaluate(() => (document.forms[0].method = "get"));
  await key(page).click();
  await picker.getByText("Browzer can't fill this sign-in form.").waitFor();
  await button("Dismiss").click();
  await site.reload();
  username = "other@example.test";
  await site.evaluate(() => {
    document.querySelector("input[type=email]").value = "script@example.test";
    document.querySelector("input[type=password]").value = "fake-canary-script";
    document.forms[0].requestSubmit();
  });
  await site.waitForURL(`**/?done=${++count}`);
  await delay(180);
  assert.equal(await tray.count(), 0);
  await site.evaluate(() =>
    document.forms[0].insertAdjacentHTML("beforeend", '<input type="password">'),
  );
  await submit("registration", "silent");
  await submit("discard");
  await button("Save").waitFor();
  site = await visit(page, origins[1]);
  await tray.waitFor({ state: "detached" });
  assert.equal(await key(page).count(), 0);
  await submit("never");
  await button("Never for this site").click();
  await tray.waitFor({ state: "detached" });
  await submit("never", "silent");
  await site.goto(url);
  await page.getByRole("button", { name: "Local library", exact: true }).waitFor();
  assert.equal(await key(page).count(), 0);
  assert.ok(!(await page.evaluate(() => window.leaked)));
  const opened = nextChromeWindow();
  await cmd("private");
  const priv = await opened;
  await priv.getByText("Private window", { exact: true }).waitFor({ timeout: 5000 });
  site = await visit(priv, origins[0]);
  assert.equal(await key(priv).count(), 0);
  await submit("private", "silent", priv);
  console.log(
    "PASS scripted submit, registration, cross-origin discard, Never, canary and private window",
  );
}

// Run against the desktop's private service. Only the fixture receives a form POST.
async function agentLogins(page, origin, excluded) {
  const agent = await connect({ name: "Login checks", socketPath });
  const reports = { observations: [], events: [], diagnostics: [] };
  try {
    const { pid, hostedAvailable } = await agent.status();
    const shell = Number(readFileSync(join(dir, "headless.pid"), "utf8"));
    console.log("Service and headless PIDs", pid, shell);
    assert.ok(tree(app.process().pid).includes(pid) && tree(pid).includes(shell));
    assert.ok(hostedAvailable);
    for (const engine of ["headless", "hosted"]) {
      const { id: sessionId } = await agent.session_create({ engine, localOrigins: [origin] });
      const { id: tabId, ownership } = await agent.tab_create({ sessionId });
      let generation = ownership.generation;
      const run = async (action) => {
        const result = await agent.action_run({ tabId, generation, action });
        reports.observations.push(result);
        return result;
      };
      await run({ kind: "goto", url: `${origin}/signup` });
      const card = page.locator(`[data-task="${sessionId}"]`);
      await card.getByRole("button", { name: "Watch tab 1", exact: true }).click();
      const preview = card.getByRole("region", { name: "Page preview" });
      await preview.getByText("Live", { exact: true }).waitFor();
      const snapshot = await run({ kind: "snapshot" });
      assert.equal(new URL(snapshot.url).origin, origin);
      const ref = (name) => snapshot.elements.find((e) => e.testId === name).ref;
      // Ordinary agent fill accepts a literal value. It cannot request a saved login.
      await assert.rejects(run({ kind: "fill", ref: ref("password") }), {
        code: "invalid_request",
      });
      await excluded(page);
      assert.ok((await run({ kind: "text" })).includes("Empty fields"));
      await run({ kind: "fill", ref: ref("username"), value: "agent@example.test" });
      await run({ kind: "fill", ref: ref("password"), value: "synthetic-agent" });
      const click = () => run({ kind: "click", ref: ref("submit") });
      await assert.rejects(click(), { code: "approval_required" });
      const before = posts;
      const request = await agent.approval_request({ sessionId });
      const approve = page.getByRole("button", { name: "Approve once", exact: true }).first();
      // Scrolling the review resets its arming delay.
      await approve.scrollIntoViewIfNeeded();
      await page.locator(".review .primary:enabled").first().waitFor();
      await approve.click({ scroll: "none" });
      await approve.waitFor({ state: "detached", timeout: 3000 });
      assert.equal((await agent.approval_status({ ...request, waitMs: 1500 })).status, "approved");
      await click();
      await submitted(before);
      await excluded(page);
      await run({ kind: "snapshot" });
      reports.diagnostics.push(await agent.diagnostics({ tabId }));
      console.log("PASS", engine, "same origin, no key, no vault fill, no offer after POST");
      if (engine === "hosted") {
        await preview.getByRole("button", { name: "Take over", exact: true }).click();
        const back = preview.getByRole("button", { name: "Hand back to agent", exact: true });
        await back.waitFor();
        const human = await agent.control_status({ tabId });
        assert.equal(human.controller, "human");
        await excluded(page);
        const points = await app.evaluate(({ BrowserWindow }, origin) => {
          const wc = BrowserWindow.getAllWindows().find((w) =>
            w.webContents.getURL().startsWith(`${origin}/`),
          ).webContents;
          return wc.executeJavaScript(`document.forms[0].elements[1].autocomplete="new-password"; [...document.forms[0].elements].map(e=>{
            const {x,y}=e.getBoundingClientRect();return {x:x+8,y:y+8,empty:!e.value}
          })`);
        }, origin);
        assert.ok(points.every((p) => p.empty));
        const input = async (input) =>
          assert.notEqual(
            await page.evaluate((args) => window.browzer.remote("human_input", args), {
              tabId,
              generation: human.generation,
              input,
            }),
            false,
          );
        const prior = posts;
        for (const [i, { x, y }] of points.entries()) {
          for (const kind of ["down", "up"]) await input({ kind, x, y });
          if (i < 2)
            await input({ kind: "text", text: i ? "synthetic-owner" : "human@example.test" });
        }
        await submitted(prior);
        await excluded(page);
        await back.click();
        await preview.getByRole("button", { name: "Take over", exact: true }).waitFor();
        generation = (await agent.control_status({ tabId })).generation;
        await run({ kind: "snapshot" });
        await assert.rejects(agent.diagnostics({ tabId }), { code: "permission_denied" });
        console.log(
          "PASS takeover, no key, no vault fill, no offer after POST, diagnostics blocked after human input",
        );
      }
      await agent.session_close({ sessionId });
      const events = await page.evaluate((id) => window.browzer.timeline(id), sessionId);
      assert.ok(events.length);
      reports.events.push(...events);
    }
    return reports;
  } finally {
    await agent.close();
  }
}
async function submitted(before) {
  for (let i = 0; posts === before && i < 80; i++) await delay(50);
  assert.equal(posts, before + 1);
}

// Only this process must stay in the background. The owner can switch apps.
function watchFocus(pid) {
  if (process.platform !== "darwin") return () => {};
  const asn = (...args) =>
    execFileSync("lsappinfo", args, { encoding: "utf8" }).match(/^ASN:0x[\da-f]+-0x[\da-f]+/i)?.[0];
  const ours = asn("find", `pid=${pid}`);
  assert.ok(ours, "Expected a registered Electron process");
  let focused = asn("front") === ours;
  const timer = setInterval(() => {
    focused ||= asn("front") === ours;
  }, 500).unref();
  return () => {
    clearInterval(timer);
    assert.ok(!focused, "Hidden Electron took focus");
  };
}
let app;
let checkFocus;
// A tab's WebContentsView can emit the first window event before its shell.
function nextChromeWindow() {
  return app.waitForEvent("window", {
    timeout: 5000,
    predicate: (p) => p.url() === "browzer://chrome/",
  });
}
async function launch() {
  app = await _electron.launch({
    executablePath,
    args: [
      ".",
      `--user-data-dir=${dir}`,
      "--use-mock-keychain",
      "--use-fake-device-for-media-stream",
      "--disable-audio-output",
      ...flags,
    ],
    env: {
      ...process.env,
      BROWZER_SMOKE_DIR: dir,
      ...(headless && { PLAYWRIGHT_BROWSERS_PATH: join(dir, "engines") }),
    },
    timeout: 15000,
  });
  console.log("PID", app.process().pid, dir);
  checkFocus = watchFocus(app.process().pid);
  await app.firstWindow({ timeout: 7000 });
  for (let i = 0; i < 100 && !app.windows().some((p) => p.url() === "browzer://chrome/"); i++)
    await delay(50);
  const page = app.windows().find((p) => p.url() === "browzer://chrome/");
  assert.ok(page);
  page.setDefaultTimeout(5000);
  page.on("pageerror", console.error);
  page.on("console", (m) => {
    if (m.type() === "error") console.error(m.text());
  });
  assert.equal(await visible(), false);
  assert.equal(await app.evaluate(({ app }) => app.getName()), "Browzer");
  return page;
}
async function exit(kill = false) {
  if (!app) return;
  const child = app.process();
  const pids = await app.evaluate(({ app }) => app.getAppMetrics().map((p) => p.pid));
  pids.push(...tree(child.pid));
  if (kill) assert.ok(child.kill("SIGKILL"));
  else await app.close();
  app = undefined;
  await gone([...new Set(pids)]);
  checkFocus?.();
  checkFocus = undefined;
}
const visible = () =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isVisible()));
try {
  const page = await launch();
  const send = (...a) => page.evaluate((a) => window.browzer.send(...a), a);
  const cmd = (c) => send("command", c);
  const menu = (accelerator, label) =>
    app.evaluate(
      ({ Menu }, [accelerator, label]) => {
        const item = Menu.getApplicationMenu()
          .items.flatMap((i) => i.submenu?.items ?? [])
          .find((i) => i.accelerator === `CmdOrCtrl+${accelerator}`);
        if (item?.label !== label || !item.enabled) throw Error(`Missing ${label} shortcut`);
        item.click();
      },
      [accelerator, label],
    );
  // Observe the real IPC request at the point where hidden mode stops native UI.
  async function nativeAction(name, expected) {
    const received = app.evaluate(
      ({ ipcMain }, kind) =>
        new Promise((resolve) => {
          function listen(_, action) {
            if (action.at(-1) !== kind) return;
            ipcMain.off("action", listen);
            resolve(action);
          }
          ipcMain.on("action", listen);
        }),
      expected.at(-1),
    );
    await page.getByRole("button", { name, exact: true }).click();
    assert.deepEqual(await Promise.race([received, delay(2000)]), expected);
  }
  await page.locator("main h1").waitFor();
  assert.equal(await page.locator("main h1").textContent(), "Browzer");
  assert.equal(await page.locator(".workspaces > span").nth(1).textContent(), "Personal");
  console.log("PASS hidden chrome, default workspace and internal page");
  if (process.env.BROWZER_APPEARANCE_CAPTURES) {
    const { exerciseAppearance } = await import("./appearance-smoke.mjs");
    await exerciseAppearance({
      app,
      page,
      cmd,
      send,
      url,
      output: process.env.BROWZER_APPEARANCE_CAPTURES,
    });
    assert.equal(await visible(), false);
    await exit();
    const restarted = await launch();
    await restarted.evaluate(() =>
      window.browzer.subscribe((s) => {
        window.lastState = s;
      }),
    );
    await restarted.waitForFunction(
      () =>
        window.lastState?.prefs.appearance?.theme?.preset === "Glass" &&
        window.lastState.prefs.agentAppearance?.badges?.chat?.colour === "Amber" &&
        window.lastState.prefs.sites?.readerSpacing === "relaxed",
    );
    assert.equal(await visible(), false);
    await exit();
    console.log("PASS appearance, agent and Reader settings persist across restart");
    server.close();
    rmSync(dir, { recursive: true, force: true });
    process.exit(0);
  }
  if (spaceShots) {
    // An interrupted deletion left a partition without a saved workspace.
    const startupIds = await app.evaluate(async ({ app }) => {
      const { store } = app.spaceShell.profile;
      for (let i = 0; i < 100 && store.get("spacePartitions").length; i++)
        await new Promise((done) => setTimeout(done, 30));
      return store.get("spacePartitions");
    });
    assert.deepEqual(startupIds, []);
    const switcher = page.getByLabel("Workspace", { exact: true });
    const checkbox = page.getByRole("checkbox", { name: "Separate logins" });
    const button = (name) => page.getByRole("button", { name, exact: true });
    const create = async (name, separate) => {
      await switcher.selectOption("new");
      await page.getByLabel("Workspace name").fill(name);
      assert.equal(await checkbox.isChecked(), false);
      if (separate) {
        await checkbox.check();
        await page.getByText("Browzer won’t save or fill passwords here.").waitFor();
        for (const mode of ["light", "dark"]) {
          await page.emulateMedia({ colorScheme: mode });
          await delay(170);
          await page.screenshot({ path: join(spaceShots, mode + ".png"), scale: "css" });
        }
      }
      await button("Create").click();
      await page.locator(`.workspaces[title="${name}"]`).waitFor();
    };
    const navigate = async (suffix) => {
      await send("navigate", url + suffix);
      await page.getByTitle("Local library", { exact: true }).first().waitFor();
      assert.equal(await app.evaluate(({ app }) => app.spaceShell.page.getURL()), url + suffix);
    };
    const read = (value) =>
      app.evaluate(async ({ app }, value) => {
        const wc = app.spaceShell.page;
        if (!wc.session.isPersistent()) throw Error("Expected a persistent partition");
        return wc.executeJavaScript(
          value
            ? `document.cookie = 'who=${value}; path=/'; localStorage.setItem('who','${value}'); [document.cookie, localStorage.getItem('who')]`
            : "[document.cookie, localStorage.getItem('who')]",
        );
      }, value);
    await navigate("personal");
    assert.deepEqual(await read("owner"), ["who=owner", "owner"]);
    await create("Reading", false);
    await navigate("ordinary");
    assert.deepEqual(await read(), ["who=owner", "owner"]);
    assert.deepEqual(await read("shared"), ["who=shared", "shared"]);
    await cmd("new");
    await page.locator("main h1").waitFor();
    await page.waitForFunction(() => document.activeElement.matches(".address-text input"));
    await create("Work", true);
    await navigate("work");
    assert.deepEqual(await read(), ["", null]);
    assert.deepEqual(await read("work"), ["who=work", "work"]);
    const work = await switcher.inputValue();
    await switcher.selectOption({ label: "Personal" });
    await page.locator('.workspaces[title="Personal"]').waitFor();
    assert.deepEqual(await read(), ["who=shared", "shared"]);
    await app.evaluate(({ app }) => app.spaceShell.clearBrowsingData());
    assert.deepEqual(await read(), ["", null]);
    await read("personal");
    await switcher.selectOption(work);
    await page.locator('.workspaces[title="Work"]').waitFor();
    assert.deepEqual(await read(), ["", null]);
    await read("discard");
    const answer = join(dir, "leave-site");
    writeFileSync(answer, "Stay");
    const kept = await app.evaluate(async ({ app }, draft) => {
      const shell = app.spaceShell;
      shell.peekLink(shell.front, draft);
      const peek = shell.page;
      await new Promise((done) => peek.once("did-finish-load", done));
      await peek.executeJavaScript(
        `document.body.innerHTML = "<textarea>unfinished</textarea>";
         window.onbeforeunload = e => { e.preventDefault(); e.returnValue = true };
         void 0;`,
        true,
      );
      await shell.deleteSpace(shell.tabs.current.id);
      return [
        app.leaveQuestions,
        peek === shell.page,
        !peek.isDestroyed() &&
          (await peek.executeJavaScript('document.querySelector("textarea").value')),
      ];
    }, url + "draft");
    assert.deepEqual(kept, [1, true, "unfinished"]);
    assert.deepEqual(await read(), ["who=discard", "discard"]);
    // Outside workspace deletion a preview remains disposable.
    await app.evaluate(({ app }) => app.spaceShell.finishPeek("close"));
    assert.equal(await app.evaluate(({ app }) => app.leaveQuestions), 1);
    writeFileSync(answer, "Leave");
    await switcher.selectOption("manage");
    await button("Rename Work").click();
    await page.getByText("Separate logins", { exact: true }).waitFor();
    assert.equal(await checkbox.count(), 0);
    await button("Save").click();
    await switcher.selectOption("manage");
    await button("Delete Work").click();
    await page.getByText("This workspace’s cookies and site data will be deleted.").waitFor();
    await button("Delete").click();
    await page.locator('.workspaces[title="Personal"]').waitFor();
    const cleared = await app.evaluate(async ({ app, session }, id) => {
      const shell = app.spaceShell;
      const old = session.fromPartition("persist:space-" + id);
      for (let i = 0; i < 100; i++) {
        if (!shell.profile.store.get("spacePartitions").includes(id) && !shell.page.isLoading())
          break;
        await new Promise((done) => setTimeout(done, 30));
      }
      return [
        shell.profile.store.get("spacePartitions"),
        await old.cookies.get({}),
        shell.page.session === shell.profile.session,
        shell.page.getURL(),
      ];
    }, work);
    assert.deepEqual(cleared, [[], [], true, url + "work"]);
    assert.deepEqual(await read(), ["who=personal", "personal"]);
    assert.equal(await visible(), false);
    console.log("PASS hidden workspace login separation, shared default, clear, delete and reload");
    await exit();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    process.exit(0);
  }
  if (process.env.BROWZER_TRANSLATE_SMOKE) {
    await send("navigate", url);
    await page.getByTitle("Local library", { exact: true }).waitFor();
    const source = app.windows().find((p) => p.url() === url);
    await source.evaluate(() =>
      document.body.insertAdjacentHTML(
        "beforeend",
        "<textarea>secret</textarea><span hidden>hidden</span><div contenteditable>draft</div>" +
          '<p><span style="display:contents">Visible note</span></p>' +
          '<div hidden><span style="display:contents">hidden note</span></div>',
      ),
    );
    for (const theme of ["dark", "light"]) {
      const result = await app.evaluate(async ({ app, Menu, nativeTheme }, theme) => {
        nativeTheme.themeSource = theme;
        const shell = app.translateShell;
        const view = Menu.getApplicationMenu().getMenuItemById("translate");
        const context = () => {
          shell.page.emit("context-menu", {}, { linkURL: "" });
          return app.linkItems.filter((i) => i.visible !== false).map((i) => i.label);
        };
        const local = { enabled: view.enabled, items: context() };
        const original = shell.front.url;
        const wc = shell.page;
        const getURL = wc.getURL;
        const translate = shell.translate;
        const calls = [];
        const originalRunner = shell.runTranslation;
        shell.runTranslation = async (input) => {
          const { paragraphs } = JSON.parse(input);
          calls.push(paragraphs);
          return JSON.stringify(paragraphs.map(() => "Lecture <img>"));
        };
        let task;
        shell.translate = () => {
          task = translate.call(shell);
        };
        view.click();
        await task;
        // Exercise real extraction and Reader with a synthetic public location, entirely offline.
        shell.front.url = "https://news.example/a?q=x#top";
        wc.getURL = () => shell.front.url;
        shell.paint();
        const page = { enabled: view.enabled, items: context() };
        const item = app.linkItems.find((i) => i.label === view.label);
        const rendered = [];
        const restored = [];
        for (const command of [view, item]) {
          command.click();
          await task;
          // Reader disables page scripts. Read it in the same isolated world as chat.
          rendered.push(
            await shell.displayed.executeJavaScriptInIsolatedWorld(1001, [
              { code: "document.body.innerText" },
            ]),
          );
          shell.paint();
          const label = view.label;
          view.click();
          await task;
          restored.push([label, shell.displayed === wc]);
        }
        shell.front.url = "https://other.example/";
        item.click();
        await task;
        shell.front.url = original;
        wc.getURL = getURL;
        shell.translate = translate;
        shell.runTranslation = originalRunner;
        shell.paint();
        return { local, page, calls, rendered, restored, label: view.label, loaded: wc.getURL() };
      }, theme);
      assert.equal(result.loaded, url);
      assert.equal(result.label, "Translate Page on This Mac");
      assert.ok(!result.local.enabled && !result.local.items.includes(result.label));
      assert.ok(result.page.enabled && result.page.items.includes(result.label));
      assert.deepEqual(
        result.calls,
        Array(2).fill(["Local reading list", "Another page", "Visible note"]),
      );
      assert.deepEqual(result.restored, Array(2).fill(["Show Original Page", true]));
      for (const text of result.rendered) assert.match(text, /Lecture <img>/);
      assert.equal(await visible(), false);
      console.log("PASS translation menus", theme, JSON.stringify(result));
    }
    const preview = await app.evaluate(async ({ app }) => {
      const shell = app.translateShell;
      const original = shell.page;
      const path = original.getURL();
      const show = async () => {
        shell.peekLink(shell.front, path);
        const wc = shell.page;
        await new Promise((resolve) => wc.once("did-finish-load", resolve));
        const state = { translated: true, ready: false };
        shell.readers.set(shell.front, state);
        shell.showReader(shell.front, wc, state, "<p>Lecture</p>");
        await shell.displayed.executeJavaScriptInIsolatedWorld(1001, [
          { code: "document.body.innerText" },
        ]);
        return wc;
      };
      await show();
      shell.displayed.emit(
        "before-input-event",
        { preventDefault() {} },
        { type: "keyDown", key: "Escape" },
      );
      if (shell.page !== original) return "still open";
      const wc = await show();
      shell.finishPeek("tab");
      const probe = shell.probe;
      let checked = false;
      shell.probe = async (tab) => {
        checked = tab === shell.front && shell.displayed === wc;
      };
      await shell.toggleReader(shell.front, wc);
      shell.probe = probe;
      return checked;
    });
    assert.equal(preview, true);
    await exit();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    process.exit(0);
  }
  if (process.env.BROWZER_PIP_SMOKE) {
    const toggle = () => menu("Shift+P", "Picture in Picture");
    const missing = page.getByText("No video to show in Picture in Picture.", { exact: true });
    await toggle();
    assert.equal(await page.locator("main h1").textContent(), "Browzer");
    assert.equal(await missing.count(), 0);

    await send("navigate", url);
    await page.getByTitle("Local library", { exact: true }).waitFor();
    const owner = await app.evaluateHandle(
      ({ webContents }, url) => webContents.getAllWebContents().find((wc) => wc.getURL() === url),
      url,
    );
    const run = (code) => owner.evaluate((wc, code) => wc.executeJavaScript(code), code);
    // A native always-on-top window can escape a hidden BrowserWindow. Stop at the request.
    const active = await run(`(async () => {
      window.requests = [];
      HTMLVideoElement.prototype.requestPictureInPicture = async function () {
        requests.push([this.id, navigator.userActivation.isActive]);
        throw new DOMException("Hidden smoke", "NotAllowedError");
      };
      const canvas = document.createElement("canvas");
      const stream = canvas.captureStream();
      const playing = ["small", "large"].map((id, i) => {
        const video = document.createElement("video");
        video.id = id;
        video.width = 160 * (i + 1);
        video.muted = true;
        video.srcObject = stream;
        document.body.append(video);
        return video.play();
      });
      canvas.getContext("2d").fillRect(0, 0, 100, 80);
      await Promise.race([Promise.all(playing), new Promise((_, reject) =>
        setTimeout(() => reject(Error("Canvas video did not start")), 5000))]);
      return navigator.userActivation.isActive;
    })()`);
    assert.equal(active, false);
    await toggle();
    await page.getByText("Couldn’t toggle Picture in Picture.", { exact: true }).waitFor();
    assert.deepEqual(await run("window.requests"), [["large", true]]);

    const notes = `${url}notes`;
    await owner.evaluate((wc, notes) => wc.loadURL(notes), notes);
    await toggle();
    await missing.waitFor();
    assert.equal(await run("location.href"), notes);
    assert.equal(await run("document.pictureInPictureElement"), null);
    assert.equal(await visible(), false);
    await exit();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    console.log("PASS internal page, no video, and Picture in Picture request with user gesture");
    process.exit(0);
  }
  const historyShots = process.env.BROWZER_HISTORY_CAPTURES;
  if (historyShots) {
    const db = new DatabaseSync(join(dir, "browser.sqlite"));
    db.exec(`WITH RECURSIVE t(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM t WHERE n<502)
      INSERT INTO history SELECT 'https://library.test/guide/'||n, 'Library guide '||n,
        1767225600000+n*60000 FROM t;
      INSERT INTO history VALUES('https://journal.test/', 'Journal', 1767300000000);`);
    db.close();
    await cmd("history");
    const older = page.getByRole("button", { name: "Show older", exact: true });
    const rows = page.locator("article .row");
    const search = page.getByLabel("Search history");
    const top = () => page.locator("main").evaluate((el) => el.scrollTop);
    const win = await app.browserWindow(page);
    const date = page.getByLabel("Filter history by date");
    await date.fill("2025-01-15");
    await page.getByText("No visits on this date.").waitFor();
    await search.fill("Library guide");
    await page.getByText("No matching pages on this date.").waitFor();
    const when = new Date(1767225600000 + 60000);
    const localDay = [when.getFullYear(), when.getMonth() + 1, when.getDate()]
      .map((part) => String(part).padStart(2, "0"))
      .join("-");
    await date.fill(localDay);
    await rows.first().waitFor();
    assert.ok(
      await rows.first().evaluate((row) => {
        const title = row.querySelector("strong");
        const time = row.querySelector("time").getBoundingClientRect();
        const remove = row.querySelector(".icon").getBoundingClientRect();
        return (
          title.title.includes(title.textContent) &&
          title.title.includes(row.querySelector(".link").title) &&
          time.right <= remove.left &&
          remove.left - time.right < 20 &&
          remove.width >= 30
        );
      }),
    );
    assert.equal(await search.inputValue(), "Library guide");
    await page.getByRole("button", { name: "Clear date filter" }).click();
    assert.equal(await date.inputValue(), "");
    assert.equal(await search.inputValue(), "Library guide");
    assert.ok(await date.evaluate((el) => document.activeElement === el));
    await search.fill("");
    await older.waitFor();
    for (const colorScheme of ["light", "dark"]) {
      if (colorScheme === "dark") await win.evaluate((w) => w.setContentSize(760, 850));
      await page.emulateMedia({ colorScheme });
      await older.scrollIntoViewIfNeeded();
      await delay(160);
      assert.equal(await visible(), false);
      const exposed = (element) => {
        const rect = element.getBoundingClientRect();
        return element.contains(
          document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
        );
      };
      assert.ok(await search.evaluate(exposed));
      assert.ok(await page.locator(".history-visits h2").last().evaluate(exposed));
      await page.screenshot({ path: join(historyShots, `${colorScheme}.png`) });
      await older.focus();
      const before = await top();
      for (let i = 0; i < 40 && (await top()) === before; i++) {
        await page.keyboard.press("Shift+Tab");
        assert.ok(
          await page.locator("[data-visit] button:focus").evaluate(exposed),
          "A sticky heading must not cover the focused History control",
        );
      }
      assert.ok((await top()) < before, "Reverse tabbing crossed the sticky heading");
    }
    await search.focus();
    await page.keyboard.press("Tab");
    const skip = page.getByRole("button", { name: "Skip to older visits" });
    assert.ok(await skip.evaluate((button) => button === document.activeElement));
    await page.keyboard.press("Enter");
    assert.ok(await older.evaluate((button) => button === document.activeElement));
    async function append(count) {
      await older.scrollIntoViewIfNeeded();
      assert.equal(await rows.count(), 500);
      const before = await top();
      assert.ok(before > 0);
      await older.click();
      await older.waitFor({ state: "detached" });
      assert.equal(await rows.count(), count);
      assert.equal(await rows.last().locator("strong").innerText(), "Library guide 1");
      assert.equal(await top(), before);
      assert.ok(
        await rows
          .nth(500)
          .locator(".link")
          .evaluate((el) => el === document.activeElement),
      );
    }
    await append(503);
    // Move focus before the asynchronous page reply can run, even on a fast machine.
    await search.fill("Library guide");
    await older.waitFor();
    await older.evaluate((button) => {
      button.focus();
      button.click();
      document.querySelector('input[aria-label="Search history"]').focus();
    });
    await rows.nth(501).waitFor();
    assert.ok(await search.evaluate((input) => document.activeElement === input));
    await search.fill("guide");
    await append(502);
    const removeLast = page.getByLabel("Remove visit to Library guide 1", { exact: true });
    await removeLast.press("Enter");
    await removeLast.waitFor({ state: "detached" });
    assert.equal(await rows.count(), 501);
    assert.equal(await older.count(), 0);
    assert.ok(
      await rows
        .last()
        .locator(".link")
        .evaluate((el) => el === document.activeElement),
    );
    assert.ok((await top()) > 0);
    await search.fill("journal");
    await rows.getByText("Journal", { exact: true }).waitFor();
    assert.equal(await rows.count(), 1);
    assert.equal(await older.count(), 0);
    // Leave one visit under a new date heading on the next page.
    const history = new DatabaseSync(join(dir, "browser.sqlite"));
    history.exec("UPDATE history SET time = time - 172800000 WHERE title = 'Library guide 2'");
    history.exec(`INSERT INTO bookmarks (url, title, folder) VALUES
      ('https://journal.test/review', 'Review', 'Reading'),
      ('https://library.test/review', 'Review', 'Reading')`);
    history.close();
    await search.fill("guide");
    await older.waitFor();
    await search.press("Tab");
    await skip.press("Enter");
    await older.press("Enter");
    const appended = rows.nth(500).locator(".link");
    await appended.waitFor();
    assert.ok(
      await appended.evaluate((link) => {
        const box = link.getBoundingClientRect();
        const viewport = link.closest("main").getBoundingClientRect();
        return (
          document.activeElement === link &&
          box.bottom <= viewport.bottom &&
          link.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
        );
      }),
    );
    await cmd("bookmarks");
    const bookmarks = page.locator("[data-bookmark]");
    const remove = page.getByRole("button", { name: "Remove Review", exact: true });
    await remove.nth(1).waitFor();
    const filter = page.getByLabel("Search bookmarks");
    await filter.fill("Review");
    const projects = page.getByRole("button", { name: "Projects", exact: true });
    await projects.press("Enter");
    await page.getByRole("heading", { name: "Projects", exact: true }).waitFor();
    await page.getByRole("button", { name: "Back to bookmarks" }).press("Enter");
    assert.ok(await projects.evaluate((el) => el === document.activeElement));
    await projects.press("Tab");
    assert.ok(await filter.evaluate((el) => el === document.activeElement));
    assert.equal(await filter.inputValue(), "Review");
    await filter.clear();
    for (const row of await bookmarks.all()) {
      const url = await row.getAttribute("data-bookmark");
      assert.equal(await row.locator(".folder-choices").getAttribute("aria-description"), url);
      assert.ok((await row.getByRole("combobox").getAttribute("aria-description")).startsWith(url));
    }
    const dialog = page.getByRole("dialog", { name: "Remove bookmark?" });
    await remove.first().press("Enter");
    await dialog.getByText("https://library.test/review", { exact: true }).waitFor();
    assert.ok(
      await dialog.getByText("Cancel").evaluate((button) => button === document.activeElement),
    );
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    assert.equal(await bookmarks.count(), 2);
    assert.ok(await remove.first().evaluate((button) => button === document.activeElement));
    await remove.first().click();
    await dialog.getByText("Remove bookmark", { exact: true }).click();
    await bookmarks.nth(1).waitFor({ state: "detached" });
    assert.equal(await bookmarks.getAttribute("data-bookmark"), "https://journal.test/review");
    assert.ok(
      await bookmarks
        .getByTitle("https://journal.test/review", { exact: true })
        .evaluate((link) => link === document.activeElement),
    );
    await remove.press("Enter");
    await dialog.getByText("Remove bookmark", { exact: true }).press("Enter");
    await bookmarks.waitFor({ state: "detached" });
    assert.ok(
      await page
        .getByLabel("Search bookmarks")
        .evaluate((field) => field === document.activeElement),
    );
    await exit();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    console.log("PASS history paging, search, focus, deletion and bookmark removal by URL");
    process.exit(0);
  }
  const timelineShots = process.env.BROWZER_TIMELINE_CAPTURES;
  if (timelineShots) {
    await app.evaluate(({ app }) => {
      const id = crypto.randomUUID();
      const agent = { id: crypto.randomUUID(), name: "Reading assistant" };
      const task = { id, agent, state: "completed", objective: "Check library hours" };
      const rows = [
        { type: "state", taskId: id, at: Date.now(), state: "running", message: "Checking hours" },
      ];
      const empty = async () => [];
      const replies = [null, rows, null, []];
      app.control.client = {
        status: async () => ({}),
        agents_list: async () => [agent],
        tasks_list: async () => [task],
        session_list: empty,
        approvals_list: empty,
        grants_list: empty,
        identity_list: empty,
        agent_usage: empty,
        close() {},
        events_list: async ({ from }) => {
          if (from !== undefined) return rows;
          const reply = replies.shift();
          if (!reply) throw Error("busy");
          return reply;
        },
      };
      app.control.refresh();
    });
    const card = page.locator(".agent-card[data-task]");
    const log = card.getByRole("list", { name: "Task activity" });
    for (const theme of ["light", "dark"]) {
      await cmd("settings");
      await page.getByLabel("Browser color mode").selectOption(theme);
      await page.locator(`[data-theme="${theme}"]`).waitFor();
      await cmd("agents");
      await card.getByText("Full activity log").click();
      const notice = card.getByRole("alert").filter({ hasText: "Couldn’t load the activity log." });
      await notice.waitFor();
      assert.equal(await log.count(), 0);
      await card.screenshot({ path: join(timelineShots, `${theme}.png`) });
      await notice.getByRole("button", { name: "Try again" }).click();
      await log.getByText(/Task ID/).waitFor();
      if (theme === "light") await log.getByText("Checking hours").waitFor();
      else assert.equal(await log.getByRole("listitem").count(), 1);
    }
    const [fullId, sitesId, emptyId] = await app.evaluate(async ({ app }) => {
      const client = app.control.client;
      const [agent] = await client.agents_list();
      const tasks = ["Save the invoice", "Check library hours", "Start research"].map(
        (objective) => ({
          id: crypto.randomUUID(),
          agent,
          objective,
          state: "completed",
        }),
      );
      const [full, sites] = tasks;
      full.result = "Saved the December invoice.";
      sites.state = "running";
      const visit = { operation: "action_run", kind: "goto", outcome: "completed" };
      const rows = [
        [
          { ...visit, host: "shop.example" },
          { ...visit, kind: "click", actionOrigin: "https://billing.example" },
          { operation: "approval_request", approvalId: "one" },
          { operation: "approval_denied", approvalId: "one", reviewDecision: "expired" },
          { operation: "approval_request", approvalId: "two" },
          { operation: "approval_approved", approvalId: "two", reviewDecision: "allowed" },
          { operation: "download_export", outcome: "completed", savedName: "December invoice.pdf" },
          { state: "completed", message: full.result },
        ],
        [
          { operation: "tab_create", tabId: crypto.randomUUID() },
          { ...visit, host: "catalog.example" },
          { ...visit, host: "library.example" },
          { ...visit, host: "catalog.example" },
        ],
        [{ state: "completed" }],
      ];
      app.summaryReads = [];
      client.tasks_list = async () => tasks;
      client.session_list = async () => [sites];
      client.events_list = async ({ taskId, from }) => {
        if (from === undefined) app.summaryReads.push(taskId);
        const start = Date.now() - (taskId === sites.id ? 30000 : 172800000);
        return rows[tasks.findIndex((task) => task.id === taskId)].map((event, index) => ({
          type: "state",
          taskId,
          state: "running",
          at: start + index * 3000,
          ...event,
        }));
      };
      app.control.refresh();
      return tasks.map((task) => task.id);
    });
    const task = (id) => page.locator(`[data-task="${id}"]`);
    const full = task(fullId);
    const sites = task(sitesId);
    const summary = (card) => card.locator('dl[aria-label="Task summary"]');
    await task(emptyId).waitFor();
    assert.equal(await summary(task(emptyId)).count(), 0);
    assert.deepEqual(await summary(full).locator("dd").allTextContents(), [
      "shop.example, billing.example",
      "2 reviews · 1 allowed · 1 expired",
      "December invoice.pdf",
      "Saved the December invoice.",
    ]);
    assert.deepEqual(await summary(sites).locator("dd").allTextContents(), [
      "catalog.example, library.example",
    ]);
    const reads = () => app.evaluate(({ app }) => app.summaryReads);
    assert.deepEqual(await reads(), []);
    await full.getByText("Full activity log").click();
    await full
      .getByRole("list", { name: "Task activity" })
      .getByText(/Task ID/)
      .waitFor();
    await full.getByText("Hide activity log").click();
    assert.equal(await full.getByRole("list", { name: "Task activity" }).count(), 0);
    assert.deepEqual(await reads(), [fullId]);
    const win = await app.browserWindow(page);
    for (const theme of ["light", "dark"]) {
      await cmd("settings");
      await page.getByLabel("Browser color mode").selectOption(theme);
      await page.locator(`[data-theme="${theme}"]`).waitFor();
      await cmd("agents");
      for (const width of [1250, 760]) {
        await win.evaluate((w, width) => w.setContentSize(width, 850), width);
        await page.waitForFunction((w) => innerWidth === w, width);
        for (const [name, card] of [
          ["all", full],
          ["sites", sites],
        ]) {
          await card.evaluate((node) => node.scrollIntoView({ block: "center" }));
          assert.ok(await card.evaluate((node) => node.scrollWidth <= node.clientWidth));
          assert.equal(await visible(), false);
          await card.screenshot({ path: join(timelineShots, `${name}-${width}-${theme}.png`) });
        }
      }
    }
    assert.deepEqual(await reads(), [fullId]);
    console.log("PASS retained, running and empty task summaries, one full log read");
    await exit();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    console.log("PASS activity log failure, retry, events and empty history");
    process.exit(0);
  }
  if (readerShots) {
    const enter = page.getByLabel("Reader", { exact: true });
    const leave = page.getByLabel("Exit Reader");
    const article = `${url}article`;
    const open = async () => {
      await enter.waitFor();
      const next = app.waitForEvent("window", {
        timeout: 5000,
        predicate: (p) => p.url().startsWith("article:"),
      });
      await menu("Shift+R", "Toggle Reader");
      await leave.waitFor();
      return next;
    };
    assert.equal(await enter.count(), 0);
    await page.keyboard.press("Escape");
    await send("navigate", article);
    await enter.waitFor();
    const source = app.windows().find((p) => p.url() === article);
    await source.evaluate(() => scrollTo(0, 140));
    const read = await open();
    await read.waitForLoadState();
    const unsafe = read.locator("script,form,input,iframe,[onload],[style],svg,math");
    assert.equal(await unsafe.count(), 0);
    assert.equal(await read.locator("a[href]").getAttribute("href"), `${url}notes`);
    assert.equal(await read.locator("img").getAttribute("src"), `${url}photo`);
    assert.deepEqual(photos.at(-1), [undefined, undefined]);
    assert.equal(
      await read.evaluate(() => window.browzer || document.body.id || document.body.dataset.script),
      undefined,
    );
    const attachment = () => app.evaluate(({ app }) => app.readPage());
    await source.evaluate(() => getSelection().selectAllChildren(document.querySelector("h2")));
    const whole = await attachment();
    assert.equal(whole.selection, "");
    assert.match(whole.text, /Before sunrise/);
    assert.match(whole.text, /From the/);
    await read.evaluate(() => {
      document.title = "Reader title";
      const node = document.querySelector("p").firstChild;
      getSelection().setBaseAndExtent(node, 7, node, 14);
    });
    assert.deepEqual(await attachment(), {
      url: article,
      title: "A morning on the estuary",
      selection: "sunrise",
      text: "",
    });
    // A selection containing only excluded content must never become a whole-page attachment.
    await read.evaluate(() => document.querySelector("p").setAttribute("role", "textbox"));
    await assert.rejects(attachment(), /Try again or turn off Reader/);
    await read.evaluate(() => {
      document.querySelector("p").removeAttribute("role");
      getSelection().removeAllRanges();
    });
    const win = await app.browserWindow(page);
    for (const width of [1250, 760]) {
      await win.evaluate((w, width) => w.setContentSize(width, 850), width);
      for (const colorScheme of ["light", "dark"]) {
        await read.emulateMedia({ colorScheme });
        await delay(160);
        await read.screenshot({ path: join(readerShots, `${width}-${colorScheme}.png`) });
      }
      if (width === 1250) await page.getByLabel("Serif type").click();
    }
    await page.getByLabel("Text size").selectOption("Large");
    await cmd("new");
    await cmd("close");
    await leave.click();
    await enter.waitFor();
    assert.equal(await source.evaluate(() => scrollY), 140);
    assert.equal((await attachment()).selection, "At low tide");
    const linked = await open();
    await linked.waitForLoadState();
    assert.deepEqual(photos.at(-1), [undefined, undefined]);
    await linked.getByText("Notes", { exact: true }).click({ timeout: 5000 });
    await source.waitForURL(`${url}notes`, { timeout: 5000 });
    await delay(200);
    assert.equal((await enter.count()) + (await leave.count()), 0);
    await send("navigate", article);
    await enter.waitFor();
    // Bypass extraction, then hold a second reply across a navigation.
    await app.evaluate(({ app, webContents }, url) => {
      const wc = webContents.getAllWebContents().find((w) => w.getURL() === url);
      wc.executeJavaScriptInIsolatedWorld = async () => {
        wc.executeJavaScriptInIsolatedWorld = () =>
          new Promise((resolve) => {
            app.release = resolve;
          });
        return "<title>Safe</title><script>document.title='Ran'</script>";
      };
    }, article);
    const raw = await open();
    assert.equal(await raw.title(), "Safe");
    assert.equal(await raw.locator("script").count(), 1);
    await source.reload();
    await enter.waitFor();
    assert.ok(raw.isClosed());
    await cmd("reader");
    await send("navigate", url);
    await source.waitForURL(url, { timeout: 5000 });
    await app.evaluate(({ app }) => app.release("<title>Stale</title>"));
    await delay(200);
    assert.ok(!app.windows().some((p) => p.url().startsWith("article:")));
    assert.equal(await visible(), false);
    await exit();
    const db = new DatabaseSync(join(dir, "browser.sqlite"));
    const prefs = db.prepare("SELECT value FROM kv WHERE key='prefs'").get();
    assert.deepEqual(JSON.parse(prefs.value).reader, { size: "Large", serif: false });
    db.close();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    console.log("PASS Reader isolation, navigation, stale reply, scroll and preferences");
    process.exit(0);
  }
  const recentShots = process.env.BROWZER_RECENT_CAPTURES;
  if (recentShots) {
    const shot = async (name) => {
      for (const colorScheme of ["light", "dark"]) {
        await page.emulateMedia({ colorScheme });
        await delay(200);
        assert.equal(await visible(), false);
        await page.screenshot({ path: join(recentShots, `${colorScheme}-${name}.png`) });
      }
    };
    const recent = () =>
      app.evaluate(({ Menu }) => {
        const item = Menu.getApplicationMenu().getMenuItemById("recent");
        if (!item.visible || item.label !== "Recently Closed") throw Error("Missing list");
        return [item.enabled, ...item.submenu.items.filter((i) => i.visible).map((i) => i.label)];
      });
    assert.deepEqual(await recent(), [false]);
    for (const suffix of ["", "notes", "reading"]) {
      if (suffix) await cmd("new");
      await send("navigate", url + suffix);
      await page.waitForFunction(
        async (u) => (await window.browzer.history("")).some((r) => r.url === u),
        url + suffix,
      );
    }
    for (const title of ["Reading list", "Field notes"]) {
      await page.getByTitle(title).waitFor();
      await cmd("close");
      await page.getByTitle(title).waitFor({ state: "detached" });
    }
    assert.deepEqual(await recent(), [true, "Field notes", "Reading list"]);
    await cmd("palette");
    const palette = page.locator(".palette");
    await palette.getByText("Recently Closed", { exact: true }).waitFor();
    await shot("recent");
    await page.keyboard.press("Escape");
    await menu("Shift+T", "Reopen Closed Tab");
    await page.getByTitle("Field notes").waitFor();
    assert.deepEqual(await recent(), [true, "Reading list"]);
    await cmd("palette");
    await palette.getByText("Reading list", { exact: true }).click();
    await page.getByTitle("Reading list").waitFor();
    assert.deepEqual(await recent(), [false]);
    console.log("PASS Go menu order, shortcut, palette reopen and disabled empty list");
    await page.waitForFunction(
      async () => (await window.browzer.history("reading list")).length === 2,
    );
    await cmd("history");
    const remove = page.getByRole("button", { name: "Remove visit to Reading list" });
    await remove.nth(1).waitFor();
    await shot("history");
    await page.getByLabel("Search history").fill("reading list");
    // The unfiltered list has the same button names. Wait for the new query's rows.
    const matches = page.locator("[data-visit]").filter({
      has: page.locator("strong mark").filter({ hasText: /^reading list$/i }),
    });
    await matches.nth(1).waitFor();
    const survivor = await matches.nth(1).getAttribute("data-visit");
    await remove.first().press("Enter");
    await remove.nth(1).waitFor({ state: "detached" });
    await remove.first().waitFor();
    assert.equal(await matches.first().getAttribute("data-visit"), survivor);
    assert.deepEqual(
      await page.evaluate(async () =>
        (await window.browzer.history("reading list")).map((visit) => String(visit.rowid)),
      ),
      [survivor],
    );
    console.log("PASS keyboard removal leaves the other visit in search and storage");
    await cmd("close");
    await page.getByLabel("Search history").waitFor({ state: "detached" });
    await app.evaluate(({ Menu }) =>
      Menu.getApplicationMenu().getMenuItemById("recent").submenu.items[0].click(),
    );
    await page.getByLabel("Search history").waitFor();
    console.log("PASS Recently Closed menu callback");
    await exit();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    process.exit(0);
  }
  const output = process.env.BROWZER_CAPTURE_DIR;
  if (output) {
    const status = (text) =>
      page.locator("header [role=status]").filter({ hasText: text }).waitFor();
    await cmd("settings");
    await page.getByRole("heading", { name: "Settings" }).waitFor();
    await cmd("savePDF");
    await status("Select a visible web page");
    await send("navigate", `${url}reading`);
    await page.getByTitle("Reading list").waitFor();
    await cmd("new");
    await page.locator("main h1").waitFor();
    await send("navigate", `${url}notes`);
    await page.getByTitle("Field notes").waitFor();
    await cmd("split");
    await page.getByRole("separator", { name: "Resize split view" }).waitFor();
    const site = app.windows().find((p) => p.url() === `${url}notes`);
    await site.evaluate(() => {
      const input = document.body.appendChild(document.createElement("input"));
      input.value = "Pier at low tide";
      input.focus();
      input.setSelectionRange(2, 6);
      const rows = document.querySelectorAll("p");
      for (let i = 0; i < 14; i++) document.body.append(rows[i % 2].cloneNode(true));
      scrollTo(0, 120);
    });
    await delay(250);
    const before = await site.evaluate(() => {
      // Chromium can notify at unchanged bounds. Check actual geometry at events and frames.
      const input = document.querySelector("input");
      const geometry = () => [innerWidth, innerHeight, scrollY, devicePixelRatio].join();
      const initial = geometry();
      window.events = [];
      function check(e) {
        if (
          geometry() !== initial ||
          document.activeElement !== input ||
          input.selectionStart !== 2 ||
          input.selectionEnd !== 6 ||
          ["focus", "blur"].includes(e?.type)
        )
          window.events.push([e?.type, geometry()]);
        if (!e?.type) requestAnimationFrame(check);
      }
      for (const e of ["focus", "blur", "resize", "scroll"]) addEventListener(e, check);
      check();
      return {
        w: innerWidth,
        h: innerHeight,
        full: document.documentElement.scrollHeight,
        y: scrollY,
      };
    });
    assert.equal(before.y, 120);
    await menu("Shift+E", "Screenshot Visible Page");
    await status(`Screenshot saved to ${basename(folder)}.`);
    await cmd("palette");
    await page.locator(".palette").getByText("Copy visible screenshot").click();
    await status("Screenshot copied");
    assert.ok(await app.evaluate(async ({ app }) => (await app.copied.getType("image/png")).size));
    await menu("Alt+Shift+E", "Screenshot Full Page");
    await status(`Screenshot saved to ${basename(folder)}.`);
    await menu("Alt+Shift+P", "Save Page as PDF…");
    await status("PDF saved");
    await delay(100);
    assert.deepEqual(await site.evaluate(() => window.events), []);
    assert.equal(readFileSync(join(output, "page.pdf")).subarray(0, 5).toString(), "%PDF-");
    await site.evaluate(() => document.body.style.setProperty("height", "13000px"));
    await cmd("fullScreenshot");
    await status("12,000");
    await cmd("agents");
    await page.locator(".tab[data-active=true]").filter({ hasText: "Agents" }).waitFor();
    await cmd("screenshot");
    await status("Select a visible web page");
    const db = new DatabaseSync(join(dir, "browser.sqlite"), { readOnly: true });
    const rows = db.prepare("SELECT * FROM downloads ORDER BY rowid").all();
    db.close();
    assert.equal(rows.length, 2);
    for (const [i, row] of rows.entries()) {
      assert.equal(row.state, "completed");
      assert.match(row.name, /^Field notes .*\.png$/);
      assert.equal(row.path, join(folder, row.name));
      const png = readFileSync(row.path);
      const scale = png.readUInt32BE(16) / before.w;
      assert.ok(
        scale >= 1 && Math.abs(png.readUInt32BE(20) - (i ? before.full : before.h) * scale) < 3,
      );
      writeFileSync(join(output, i ? "full.png" : "visible.png"), png);
    }
    console.log("PASS split PNGs, copy, PDF, downloads and undisturbed page", before);
    console.log("PASS Settings, Agents and oversized full page refused");
    await exit();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    process.exit(0);
  }
  const splitShots = process.env.BROWZER_SPLIT_CAPTURES || peekShots;
  if (splitShots) {
    const win = await app.browserWindow(page);
    const size = (width) => win.evaluate((w, width) => w.setContentSize(width, 850), width);
    const views = () =>
      app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]
          .contentView.children.filter(
            (v) => v.webContents?.getURL().startsWith("http:") && v.getVisible(),
          )
          .map((v) => ({ url: v.webContents.getURL(), ...v.getBounds() }))
          .sort((a, b) => a.x - b.x),
      );
    const aligned = async (p, urls, offset = 0) => {
      for (let i = 0; i < 100; i++) {
        const box = await p.locator("main").boundingBox();
        const actual = await views();
        const left = Math.round((box.width - 20) / 2) + offset;
        const expected = urls.map((url, i) =>
          urls.length === 1
            ? { url, ...box }
            : {
                url,
                x: box.x + (i ? left + 20 : 0),
                y: box.y + 3,
                width: i ? box.width - 20 - left : left,
                height: box.height - 3,
              },
        );
        if (isDeepStrictEqual(actual, expected)) return;
        if (i === 99) assert.deepEqual(actual, expected);
        await delay(30);
      }
    };
    // Native child surfaces aren't in a chrome screenshot. Composite their actual captures at their bounds.
    const shot = async (name, colorScheme = "light") => {
      await page.emulateMedia({ colorScheme });
      await delay(200);
      assert.equal(await visible(), false);
      const layers = await win.evaluate(async (w) =>
        Promise.all(
          w.contentView.children
            .filter((v) => v.webContents?.getURL().startsWith("http:") && v.getVisible())
            .map(async (v) => ({
              ...v.getBounds(),
              src: (await v.webContents.capturePage()).toDataURL(),
            })),
        ),
      );
      const chrome = await page.screenshot();
      layers.unshift({
        x: 0,
        y: 0,
        ...(await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))),
        src: `data:image/png;base64,${chrome.toString("base64")}`,
      });
      const png = await page.evaluate(async (layers) => {
        const canvas = document.createElement("canvas");
        canvas.width = innerWidth;
        canvas.height = innerHeight;
        const ctx = canvas.getContext("2d");
        for (const { src, x, y, width, height } of layers) {
          const img = new Image();
          img.src = src;
          await img.decode();
          ctx.drawImage(img, x, y, width, height);
        }
        return canvas.toDataURL().split(",")[1];
      }, layers);
      writeFileSync(join(splitShots, `${name}.png`), Buffer.from(png, "base64"));
    };
    const notes = `${url}notes`,
      reading = `${url}reading`;
    const grip = page.getByRole("separator", { name: "Resize split view" });
    const active = (address) =>
      page.waitForFunction((u) => document.querySelector(".address input")?.value === u, address);
    await size(1250);
    await send("navigate", notes);
    await page.getByTitle("Field notes").waitFor();
    await aligned(page, [notes]);
    if (peekShots) {
      await page.keyboard.press("Escape");
      const owner = app.windows().find((p) => p.url() === notes);
      owner.setDefaultTimeout(5000);
      const preview = page.getByRole("dialog", { name: "Link preview" });
      const peek = async (site = owner, chrome = page, shortcut = "Shift-click") => {
        await app.evaluate(({ app }) => {
          app.linkItems = null;
        });
        await site.getByText("Read more", { exact: true }).click({ button: "right" });
        const next = app.waitForEvent("window", {
          timeout: 5000,
          predicate: (p) => p.url() === reading,
        });
        const [labels, hint] = await app.evaluate(async ({ app }) => {
          for (let i = 0; !app.linkItems && i < 50; i++)
            await new Promise((r) => setTimeout(r, 20));
          const item = app.linkItems.find((i) => i.label === "Peek Link");
          item.click();
          return [app.linkItems.map((i) => i.label), item.sublabel];
        });
        const p = await next;
        assert.equal(hint, shortcut);
        assert.ok(labels.includes("Open Link in New Tab") && labels.includes("Copy Link"));
        p.setDefaultTimeout(5000);
        await p.waitForURL(reading);
        await chrome.getByRole("dialog", { name: "Link preview" }).waitFor();
        assert.equal(await chrome.getByLabel("Reader", { exact: true }).count(), 0);
        return p;
      };
      const destroyed = async (p) => {
        for (let i = 0; !p.isClosed() && i < 100; i++) await delay(25);
        assert.ok(p.isClosed(), "Peek WebContents survived");
      };
      const follow = async (p) => {
        await p.getByText("Next", { exact: true }).click();
        await p.waitForURL(`${url}next`);
      };
      const shift = { modifiers: ["Shift"] };
      const openedByShift = app.waitForEvent("window", {
        timeout: 5000,
        predicate: (p) => p.url() === reading,
      });
      await owner.getByText("Read more").click(shift);
      const first = await openedByShift;
      first.setDefaultTimeout(5000);
      await preview.waitFor();
      assert.equal(await page.locator(".tab").count(), 1);
      assert.equal((await app.evaluate(({ app }) => app.readPage())).url, notes);
      for (const width of [1250, 760]) {
        await size(width);
        for (const scheme of ["light", "dark"]) await shot(`peek-${width}-${scheme}`, scheme);
      }
      await size(1250);
      await cmd("find");
      await page.getByLabel("Find in page").fill("estuary");
      await page.getByText("1 of 1").waitFor();
      await page.getByLabel("Close find").click();
      await cmd("zoomIn");
      await page.getByText("110%", { exact: true }).waitFor();
      await cmd("zoomReset");
      await follow(first);
      await win.evaluate((w) => {
        const wc = w.contentView.children.at(-1).webContents;
        wc.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
      });
      await destroyed(first);
      await aligned(page, [notes]);
      const db = new DatabaseSync(join(dir, "browser.sqlite"), { readOnly: true });
      assert.equal(db.prepare("SELECT count(*) AS n FROM history WHERE url=?").get(reading).n, 1);
      assert.ok(
        !db.prepare("SELECT value FROM kv WHERE key='session'").get().value.includes("reading"),
      );
      db.close();
      const recent = await app.evaluate(
        ({ Menu }) => Menu.getApplicationMenu().getMenuItemById("recent").enabled,
      );
      assert.equal(recent, false);
      console.log(
        "PASS Shift-click peek, owner-only chat attachment, in-peek navigation, Escape, history without restore or recent",
      );
      await owner.getByText("Next", { exact: true }).click({ modifiers: ["ControlOrMeta"] });
      await page.getByTitle("Local library", { exact: true }).waitFor();
      await active(notes);
      assert.equal(await preview.count(), 0);
      assert.equal(await page.locator(".tab").last().getAttribute("data-active"), "false");
      await send("close", await page.locator(".tab").last().getAttribute("data-tab"));
      await follow(owner);
      await active(`${url}next`);
      await cmd("back");
      await owner.waitForURL(notes);
      await owner.evaluate(() => {
        document.body.insertAdjacentHTML(
          "beforeend",
          `<form method="post" action="/post" target="_blank">
            <input name="test" value="1"><button>Post</button></form>
            <a href="mailto:reader@example.test">Mail</a>
            <button id="script">Script</button>`,
        );
        document.querySelector("#script").onclick = () =>
          window.open("/two", "_blank", "width=400");
      });
      await owner.getByText("Post", { exact: true }).click(shift);
      await owner.evaluate(() => {
        // Run after the preload expires the previous click.
        setTimeout(() => window.open("/two", "_blank", "width=400"), 0);
      });
      const tray = page.getByRole("alert");
      await tray.waitFor();
      assert.match(await tray.innerText(), /popups/);
      await tray.getByLabel("Dismiss").click();
      await tray.waitFor({ state: "detached" });
      await owner.getByText("Mail", { exact: true }).click(shift);
      await tray.waitFor();
      assert.match(await tray.innerText(), /mailto:reader/);
      await tray.getByLabel("Dismiss").click();
      await tray.waitFor({ state: "detached" });
      assert.equal(await preview.count(), 0);
      assert.equal(await page.locator(".tab").count(), 1);
      await owner.locator("#script").click(shift);
      await active(`${url}two`);
      await cmd("close");
      await active(notes);
      console.log("PASS ordinary link, background tab, POST, popup, external link and button");
      const second = await peek();
      const third = await peek(second, page, "");
      await destroyed(second);
      await preview.getByLabel("Close preview").click();
      await destroyed(third);
      const fourth = await peek();
      await preview.getByLabel("Dismiss preview").click({ position: { x: 6, y: 6 } });
      await destroyed(fourth);
      const fifth = await peek();
      await owner.evaluate(() => {
        location.hash = "anchor";
      });
      await destroyed(fifth);
      const live = await peek();
      await follow(live);
      await live.evaluate(() => document.body.insertAdjacentHTML("beforeend", "<input>"));
      await live.locator("input").fill("field journal");
      await preview.getByText("Open in New Tab").click();
      await active(`${url}next`);
      assert.equal(await live.locator("input").inputValue(), "field journal");
      await cmd("back");
      await live.waitForURL(reading);
      console.log(
        "PASS replacement, close, backdrop, parent navigation, live promotion preserves form and history",
      );
      const switching = await peek(live);
      await cmd("previous");
      await destroyed(switching);
      await active(`${notes}#anchor`);
      const closing = await peek();
      await cmd("close");
      await destroyed(closing);
      await active(reading);
      const popup = await peek(live);
      await follow(popup);
      await popup.getByText("Another page").click();
      await destroyed(popup);
      await active(`${url}two`);
      await page.getByTitle("Local library", { exact: true }).waitFor();
      await cmd("close");
      await active(reading);
      const nested = await peek(live);
      // The click destroys this page before Playwright can release the modifier.
      await nested.keyboard.down("Shift");
      await nested.getByText("Next", { exact: true }).click();
      await destroyed(nested);
      await active(`${url}next`);
      await cmd("close");
      await active(reading);
      const paired = await peek(live);
      await preview.getByText("Open in Split View").click();
      await grip.waitFor();
      assert.ok(!paired.isClosed());
      const opened = app.waitForEvent("window", {
        timeout: 5000,
        predicate: (p) => p.url() === page.url(),
      });
      await cmd("private");
      const priv = await opened;
      priv.setDefaultTimeout(5000);
      await priv.getByText("Private window", { exact: true }).waitFor();
      await priv.evaluate((url) => window.browzer.send("navigate", url), notes);
      await priv.getByTitle("Field notes").waitFor();
      const source = app.windows().find((p) => p.url() === notes);
      await follow(await peek(source, priv));
      assert.deepEqual(await priv.evaluate(() => window.browzer.history("")), []);
      console.log("PASS tab switch, tab close, split promotion and no private visits");
      await exit();
      server.close();
      rmSync(dir, { recursive: true, force: true });
      process.exit(0);
    }
    await cmd("zoomIn");
    await page.getByText("110%", { exact: true }).waitFor();
    await cmd("zoomReset");
    await cmd("find");
    await page.getByLabel("Find in page").fill("sandbar");
    await page.getByText("1 of 1").waitFor();
    await shot("find-match");
    await page.getByLabel("Close find").click();
    await page.getByLabel("Find in page").waitFor({ state: "hidden" });
    await shot("find-dismissed");
    await cmd("new");
    await page.locator("main h1").waitFor();
    await page.getByLabel("Address or search").fill(reading);
    await page.keyboard.press("Enter");
    await page.getByTitle("Reading list").waitFor();
    await page.getByTitle("Field notes").click();
    await active(notes);
    await menu("K", "Command Palette…");
    await page.getByText("Open in split view · Reading list").click();
    await grip.waitFor();
    await aligned(page, [notes, reading]);
    assert.equal(await page.locator('.tab [aria-label="Split view"]').count(), 2);
    await shot("light");
    await shot("dark", "dark");
    await app.evaluate(({ app, webContents }) => {
      for (const wc of webContents.getAllWebContents()) wc.isBeingCaptured = () => false;
      app.sleepTabs(Date.now() + 3 * 3600000);
    });
    await aligned(page, [notes, reading]);
    await app
      .windows()
      .find((p) => p.url() === reading)
      .locator("h1")
      .click();
    await active(reading);
    await menu("Alt+P", "Focus Other Pane");
    await active(notes);
    console.log("PASS two awake owner views, click and shortcut retarget the toolbar");
    const box = await grip.boundingBox();
    await page.mouse.move(box.x + 10, box.y + 128);
    await page.mouse.down();
    await page.mouse.move(box.x + 90, box.y + 128, { steps: 4 });
    await aligned(page, [notes, reading], 80);
    await shot("drag");
    await page.mouse.up();
    await grip.dblclick();
    await aligned(page, [notes, reading]);
    await grip.press("ArrowRight");
    await aligned(page, [notes, reading], 16);
    await grip.press("Enter");
    await aligned(page, [notes, reading]);
    await size(800);
    await grip.waitFor({ state: "detached" });
    await aligned(page, [notes]);
    await size(1250);
    await grip.waitFor();
    await page.getByLabel("Close split view").click();
    await size(800);
    await menu("Alt+S", "Toggle Split View");
    const notice = page.getByRole("status").filter({ hasText: /Make the window wider/ });
    await notice.waitFor();
    assert.ok(
      await notice.evaluate((node) => {
        const rect = node.getBoundingClientRect();
        return (
          rect.top >= document.querySelector(".body header").getBoundingClientRect().bottom - 1 &&
          rect.bottom <= document.querySelector("main").getBoundingClientRect().top + 1
        );
      }),
    );
    await shot("narrow");
    await size(1250);
    await menu("Alt+S", "Toggle Split View");
    await grip.waitFor();
    await cmd("close");
    await aligned(page, [reading]);
    console.log("PASS drag, reset, collapse, return, narrow refusal and close to full width");
    await cmd("reopen");
    await page.getByTitle("Field notes").waitFor();
    await cmd("split");
    await aligned(page, [notes, reading]);
    await exit();
    const restored = await launch();
    await restored.getByTitle("Reading list").waitFor();
    await restored.getByTitle("Field notes").waitFor();
    await aligned(restored, [notes]);
    assert.equal(await restored.locator(".divider").count(), 0);
    console.log("PASS restart restores both pages as ordinary tabs");
    await exit();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    process.exit(0);
  }
  const chatShots = process.env.BROWZER_CHAT_CAPTURES;
  if (chatShots) {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const toolbar = page.getByRole("button", { name: "Chat with agents", exact: true });
    const dock = page.getByRole("complementary", { name: "Agent chat" });
    const button = (name) => dock.getByRole("button", { name, exact: true });
    const summary = button("Summarise this page");
    const explain = button("Explain the selected text");
    const projectPrompt = button("What does this project do?");
    const prompts = projectPrompt.or(summary).or(explain);
    const heading = dock.locator(".panel-heading");
    const shot = async (name) => {
      for (const colorScheme of ["light", "dark"]) {
        await page.emulateMedia({ colorScheme });
        await delay(220);
        assert.equal(await visible(), false);
        await page.screenshot({ path: join(chatShots, `${colorScheme}-${name}.png`) });
      }
    };
    await shot("closed");
    await send("navigate", url);
    await page.getByRole("button", { name: "Local library", exact: true }).waitFor();
    const native = () =>
      app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].contentView.children.at(-1).getBounds(),
      );
    const aligned = async () => {
      const main = await page.locator("main").boundingBox();
      for (let i = 0; i < 60; i++) {
        const bounds = await native();
        if (bounds.x === main.x && bounds.width === main.width) return bounds.width;
        await delay(25);
      }
      assert.fail(`Native view and page differ: ${JSON.stringify([await native(), main])}`);
    };
    const full = await aligned();
    await toolbar.click();
    await dock.getByText("Not installed", { exact: true }).waitFor();
    const open = await aligned();
    assert.equal(full - open, 384);
    const separator = dock.getByRole("separator");
    await separator.press("ArrowLeft");
    assert.equal(await aligned(), open - 16);
    await separator.press("Enter");
    assert.equal(await aligned(), open);
    await separator.press("ArrowRight");
    assert.equal(await aligned(), open + 16);
    await separator.dblclick();
    assert.equal(await aligned(), open);
    const grip = await separator.boundingBox();
    await page.mouse.move(grip.x + 3, grip.y + 24);
    await page.mouse.down();
    await page.mouse.move(grip.x - 45, grip.y + 24, { steps: 4 });
    await page.mouse.up();
    assert.equal(await aligned(), open - 48);
    await cmd("chat");
    await dock.waitFor({ state: "detached" });
    assert.equal(await aligned(), full);
    await cmd("new");
    await page.locator("main h1").waitFor();
    await toolbar.click();
    await dock.getByText("Not installed", { exact: true }).waitFor();
    assert.equal((await dock.boundingBox()).width, 432);
    const checkGuide = async (name, path) => {
      assert.equal(
        await button(name).getAttribute("title"),
        `Open https://developers.openai.com/codex/${path}/ in a background tab`,
      );
      assert.ok(await button(name).isEnabled());
      assert.ok(await dock.locator(".chat-compose").isHidden());
    };
    await checkGuide("Install guide", "cli");
    await shot("missing");
    for (const file of ["codex", "claude"]) {
      const bun = join(import.meta.dirname, "../../node_modules/.bin/bun");
      const fixture = readFileSync(join(import.meta.dirname, "chat/fixtures/sidebar.mjs"), "utf8");
      writeFileSync(join(bin, file), `#!${bun}\n${fixture}`, { mode: 0o700 });
    }
    for (const [fixture, label] of [
      ["old", "Unsupported version"],
      ["signedOut", "Signed out"],
      ["installed", "Choose a folder"],
    ]) {
      writeFileSync(join(bin, "state"), fixture);
      await button("Retry").click();
      await heading.getByText(label, { exact: true }).waitFor();
      if (fixture === "old") await checkGuide("Update guide", "cli");
      if (fixture === "signedOut") {
        await checkGuide("Sign-in help", "auth");
        assert.equal(await dock.locator("code").innerText(), "codex login");
      }
      if (fixture === "installed") {
        assert.equal(await dock.getByTitle(/in a background tab/).count(), 0);
        assert.ok(await dock.locator(".chat-compose").isVisible());
      }
      assert.equal(await prompts.count(), 0);
      await dock.getByText("Detected — chat support is not available yet").waitFor();
      await shot(fixture);
    }
    const project = join(dir, "Project");
    mkdirSync(project);
    await app.evaluate((_, path) => {
      process.env.BROWZER_CHAT_FOLDER = path;
    }, project);
    const input = dock.getByRole("textbox", { name: "Message Codex" });
    const model = dock.getByRole("combobox", { name: "Model", exact: true });
    const effort = dock.getByRole("combobox", { name: "Effort", exact: true });
    const options = (select) => select.locator("option").allTextContents();
    const choose = async (select, value) => {
      await select.selectOption(value);
      await page.waitForFunction(
        ([el, value]) => el.value === value,
        [await select.elementHandle(), value],
      );
    };
    assert.equal(await model.or(effort).count(), 0);
    assert.ok(await input.isDisabled());
    await button("Choose folder").click();
    await dock.getByText("2 browser tools connected").waitFor();
    const ready = heading.getByText("Ready", { exact: true });
    await ready.waitFor();
    const pid = Number(readFileSync(join(bin, "pid"), "utf8"));
    assert.ok(pid > 1);
    await model.waitFor();
    await dock.getByText(/Open a webpage to attach/).waitFor();
    await shot("ready");
    assert.ok(await input.evaluate((el) => el === document.activeElement));
    assert.deepEqual(await options(model), ["Codex default", "Fast <preview>", "Deep reasoning"]);
    assert.deepEqual(await options(effort), ["Codex default", "low"]);
    assert.equal(await model.inputValue(), "");
    assert.equal(await effort.inputValue(), "");
    await model.press("Tab");
    const focused = (el) =>
      el === document.activeElement && getComputedStyle(el).outlineStyle === "solid";
    assert.ok(await effort.evaluate(focused));
    await effort.press("Shift+Tab");
    assert.ok(await model.evaluate(focused));
    await choose(model, "large");
    assert.deepEqual(await options(effort), ["Codex default", "low", "high"]);
    await choose(effort, "high");
    await choose(model, "small");
    assert.equal(await effort.inputValue(), "");
    await choose(model, "large");
    assert.equal(await effort.inputValue(), "");
    await choose(effort, "high");
    const attach = button("Attach this page");
    const remove = button("Remove attached page");
    assert.ok(await attach.isDisabled());
    assert.equal(await summary.or(explain).count(), 0);
    const starterTop = (await projectPrompt.boundingBox()).y;
    const help = dock.locator(".chat-model-hint");
    await input.press("Shift+Tab");
    for (const selector of [model, effort]) {
      await selector.focus();
      const hint = await selector.getAttribute("aria-description");
      assert.match(hint, /next message/);
      assert.equal(await selector.getAttribute("title"), hint);
      assert.ok(await help.isVisible());
      assert.equal(await help.textContent(), hint);
      assert.equal((await projectPrompt.boundingBox()).y, starterTop);
    }
    await effort.blur();
    assert.ok(await help.isHidden());
    assert.equal((await projectPrompt.boundingBox()).y, starterTop);
    await effort.focus();
    await projectPrompt.click();
    assert.equal(await input.inputValue(), "What does this project do?");
    assert.ok(await input.evaluate((el) => el === document.activeElement));
    assert.equal(await remove.count(), 0);
    assert.equal(await prompts.count(), 0);
    const openingPrompt = "Check the project for local changes and list the open tabs.";
    await input.fill(openingPrompt);
    assert.equal(await prompts.count(), 0);
    await input.press("Enter");
    const allow = button("Allow");
    await allow.waitFor();
    assert.ok(await allow.isDisabled());
    assert.ok(await model.isDisabled());
    assert.ok(await effort.isDisabled());
    await dock
      .getByText("I’ll check the working tree before comparing it with the open page.")
      .waitFor();
    await page.waitForFunction(() => document.activeElement?.textContent === "Deny");
    await heading.getByText("Needs approval", { exact: true }).waitFor();
    await dock.locator("summary").getByText("Requested", { exact: true }).waitFor();
    assert.equal(await input.getAttribute("placeholder"), "Needs approval");
    await shot("permission");
    await allow.click();
    await dock.getByText("Allowed · git status --short").waitFor();
    assert.equal(await heading.getByText("Needs approval").count(), 0);
    const activity = dock.locator("summary").filter({ hasText: "tabs" });
    await activity.click();
    await dock.getByText("Server", { exact: true }).waitFor();
    await dock.getByText("browzer", { exact: true }).waitFor();
    await dock.getByText("The working tree is clean.", { exact: false }).first().waitFor();
    await ready.waitFor();
    assert.equal(await prompts.count(), 0);
    await shot("completed");
    await button("Dismiss notice").click();
    await choose(effort, "");
    await choose(model, "");
    await input.fill("Check again.");
    await input.press("Enter");
    await dock.getByText("Checking the latest changes…").waitFor();
    await button("Close chat").click();
    await toolbar.click();
    await activity.waitFor();
    assert.equal(await button("Dismiss notice").count(), 0);
    const opening = dock.locator(".chat-log .chat-user").first();
    const turnHeight = () => opening.evaluate((node) => node.getBoundingClientRect().height);
    const duringReply = await turnHeight();
    assert.equal(await opening.getByRole("button", { name: "Save as task" }).count(), 0);
    await button("Stop response").click();
    await dock.locator(".chat-log").getByText("Response stopped", { exact: true }).waitFor();
    await ready.waitFor();
    await opening.getByRole("button", { name: "Save as task" }).waitFor();
    assert.ok(
      Math.abs((await turnHeight()) - duringReply) < 1,
      "Saving keeps earlier turns stable",
    );
    assert.ok(await input.isEnabled());
    assert.ok(await attach.isDisabled());
    await send("navigate", `${url}books?private=1#fragment`);
    await page.locator(".tab[data-active=true]").getByText("Local library").waitFor();
    const owner = await app.evaluateHandle(
      ({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].contentView.children.at(-1).webContents,
    );
    await owner.evaluate(async (wc) => {
      const read = wc.executeJavaScriptInIsolatedWorld.bind(wc);
      wc.reads = 0;
      wc.executeJavaScriptInIsolatedWorld = (...args) => {
        if (++wc.reads === 1) throw Error("Read failed");
        return read(...args);
      };
      await wc.executeJavaScript(`document.body.insertAdjacentHTML("beforeend",
        '<input value="secret-text"><input type="password" value="secret-password"><textarea>secret-note</textarea><div contenteditable>secret-editor</div><span hidden>hidden</span>')`);
    });
    const win = await app.browserWindow(page);
    const widths = async (name) => {
      for (const width of [1250, 760]) {
        await win.evaluate((w, width) => w.setSize(width, 850), width);
        await page.waitForFunction((width) => innerWidth === width, width);
        await shot(`${name}-${width}`);
        const available = await page.locator(".page-split").evaluate((el) => el.clientWidth);
        const limit = Math.max(320, Math.floor(available / 2));
        const size = Math.min(432, limit);
        assert.equal(await separator.getAttribute("aria-valuemax"), String(limit));
        assert.equal(await separator.getAttribute("aria-valuenow"), String(size));
        assert.equal((await dock.boundingBox()).width, size);
        assert.equal(await aligned(), available - size);
        if (width === 760) {
          const topic = heading.locator("[data-conversation-title]");
          if (
            await dock.locator(".chat-log").evaluate((el) => el.scrollHeight <= el.clientHeight + 1)
          ) {
            assert.equal(await topic.count(), 0);
            const prompt = opening.getByText(openingPrompt, { exact: true });
            assert.ok(await prompt.isVisible());
            assert.ok(
              await prompt.evaluate((el) => {
                const transcript = el.closest(".chat-log").getBoundingClientRect();
                const rect = el.getBoundingClientRect();
                return (
                  rect.top >= transcript.top &&
                  rect.bottom <= transcript.bottom &&
                  el.scrollWidth <= el.clientWidth + 1
                );
              }),
              "The opening prompt is visible in full without a duplicate header",
            );
          } else {
            assert.ok(
              await topic.evaluate((el) => {
                const line = Number.parseFloat(getComputedStyle(el).lineHeight);
                const title = el.closest("[title]")?.title;
                return (
                  title === el.textContent &&
                  el.clientHeight <= 2 * line + 1 &&
                  el.scrollHeight <= el.clientHeight + 1 &&
                  el.scrollWidth <= el.clientWidth + 1
                );
              }),
              "The full conversation title fits in at most two lines in a tall narrow window",
            );
          }
        }
        if (name === "sent") {
          if (width === 760) {
            const picker = page.getByRole("combobox", { name: "All tabs" });
            const options = await picker.locator("option").allTextContents();
            assert.deepEqual(options, [
              `1. Local library · ${new URL(url).host}/`,
              `2. Local library · ${new URL(url).host}/books`,
            ]);
            assert.deepEqual(await page.locator(".tab-select .site-icon").allTextContents(), [
              "1",
              "2",
            ]);
            const labels = await page
              .locator(".tab-select")
              .evaluateAll((tabs) => tabs.map((t) => t.title));
            assert.deepEqual(
              labels,
              options.map((o, i) => `${o.slice(3)} · Tab ${i + 1}`),
            );
            const current = page.locator(".tab-context bdi");
            const first = page.locator(".tab-select").first();
            await first.focus();
            await first.hover();
            await input.hover();
            assert.ok(await first.evaluate((el) => el === document.activeElement));
            assert.equal(await current.innerText(), labels[0]);
            await input.focus();
            assert.equal(await current.innerText(), labels[1]);
          }
          const actions = dock.locator("[data-save-task]");
          assert.equal(await actions.count(), 3);
          for (const [index, button] of (await actions.all()).entries()) {
            const bounds = await button.evaluate((el) => {
              const message = el.previousElementSibling.getBoundingClientRect();
              const action = el.getBoundingClientRect();
              return {
                gap: action.top - message.bottom,
                offset: action.right - message.right,
                beside: action.left - message.right,
                center: action.y + action.height / 2 - (message.y + message.height / 2),
                icon: !!el.querySelector("svg")?.getClientRects().length,
                label: el.getAttribute("aria-label"),
                width: action.width,
                height: action.height,
                text: el.innerText.trim(),
              };
            });
            const latest = index === 2;
            const detail = JSON.stringify({ width, index, bounds });
            assert.equal(bounds.label, "Save as task");
            assert.equal(bounds.text, latest ? "Save as task" : "");
            assert.ok(bounds.icon && bounds.width >= 24 && bounds.height >= 24, detail);
            assert.ok(
              latest
                ? Math.abs(bounds.offset) < 1 && bounds.gap >= 0 && bounds.gap <= 4
                : Math.abs(bounds.center) < 1 && Math.abs(bounds.beside - 4) < 1,
              detail,
            );
          }
        }
      }
    };
    await input.fill("Summarize the reading list.");
    await attach.click();
    await remove.click();
    await attach.click();
    await button("Close chat").click();
    await dock.waitFor({ state: "detached" });
    await toolbar.click();
    await remove.waitFor();
    assert.equal(await input.inputValue(), "Summarize the reading list.");
    assert.ok(await input.evaluate((el) => el === document.activeElement));
    await owner.evaluate((wc) => wc.executeJavaScript('location.hash = "fragment2"'));
    await button("Dismiss page change").waitFor();
    assert.ok(await button("Send").isDisabled());
    assert.equal(
      await dock
        .locator(".chat-attachment")
        .getByRole("button", { name: "Attach this page" })
        .count(),
      1,
    );
    await attach.click();
    assert.ok(await input.evaluate((el) => el === document.activeElement));
    assert.equal(await input.inputValue(), "Summarize the reading list.");
    await cmd("previous");
    await button("Dismiss page change").waitFor();
    await cmd("next");
    await attach.click();
    await remove.waitFor();
    const preview = dock.getByText(`${new URL(url).host}/books`, { exact: true });
    await preview.waitFor();
    assert.equal(await preview.getAttribute("title"), `${new URL(url).host}/books`);
    await widths("attached");
    const reads = () => owner.evaluate((wc) => wc.reads);
    assert.equal(await reads(), 0);
    await button("Send").click();
    await dock.getByText(/Couldn’t read this page/).waitFor();
    assert.equal(await input.inputValue(), "Summarize the reading list.");
    assert.equal(await reads(), 1);
    await input.press("Enter");
    await dock.getByText("Page received.", { exact: true }).first().waitFor();
    await dock.getByText(`Page attached: Local library — ${new URL(url).host}`).waitFor();
    assert.equal(await preview.count(), 0);
    assert.equal(await remove.count(), 0);
    assert.equal(await input.inputValue(), "");
    assert.equal(await dock.getByText("Local reading list", { exact: false }).count(), 0);
    await widths("sent");
    // Check keyboard navigation while a draft is growing in a short window.
    await win.evaluate((w) => w.setSize(760, 660));
    await page.waitForFunction(() => {
      const log = document.querySelector(".chat-log");
      return log.scrollHeight > log.clientHeight;
    });
    const transcript = dock.locator(".chat-log");
    const jumpToStart = heading.getByRole("button", { name: /^Jump to start of conversation/ });
    await jumpToStart.waitFor();
    assert.ok(
      await jumpToStart
        .locator("[data-conversation-title]")
        .evaluate(
          (el) =>
            el.closest("[title]")?.title === el.textContent &&
            el.clientHeight <= Math.max(24, Number.parseFloat(getComputedStyle(el).lineHeight)) + 1,
        ),
      "The short window keeps its title and tooltip in one row",
    );
    await jumpToStart.press("Enter");
    const latest = button("Jump to latest");
    await latest.waitFor();
    // Resizing at scrollTop zero may not emit a scroll event.
    await win.evaluate((w) => w.setSize(760, 850));
    await page.waitForFunction(() => {
      const log = document.querySelector(".chat-log");
      return log.scrollHeight <= log.clientHeight + 1;
    });
    await latest.waitFor({ state: "hidden" });
    assert.equal(await heading.locator("[data-conversation-title]").count(), 0);
    await win.evaluate((w) => w.setSize(760, 660));
    await jumpToStart.waitFor();
    assert.ok(
      await transcript.evaluate(
        (node) => node.scrollHeight - node.scrollTop - node.clientHeight < 2,
      ),
    );
    await jumpToStart.press("Enter");
    await latest.waitFor();
    assert.ok(
      await transcript.evaluate((node) => node === document.activeElement && node.scrollTop === 0),
    );
    await input.fill("Compare these changes.\nKeep the answer brief.");
    assert.equal(await transcript.evaluate((node) => node.scrollTop), 0);
    await latest.press("Enter");
    await latest.waitFor({ state: "detached" });
    assert.ok(await input.evaluate((node) => node === document.activeElement));
    assert.ok(
      await input.evaluate((node) => {
        const box = node.getBoundingClientRect();
        const panel = node.closest(".chat-dock").getBoundingClientRect();
        return (
          box.top >= panel.top - 1 &&
          box.bottom <= panel.bottom + 1 &&
          document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === node
        );
      }),
    );
    assert.ok(
      await transcript.evaluate(
        (node) => node.scrollHeight - node.scrollTop - node.clientHeight < 2,
      ),
    );
    await input.fill("");
    await win.evaluate((w) => w.setSize(760, 850));
    assert.equal(await dock.getByText("Response stopped", { exact: true }).count(), 1);
    const saveMessage = button("Save as task");
    assert.equal(await saveMessage.count(), 3);
    const earlierSave = saveMessage.nth(1);
    await earlierSave.press("Enter");
    assert.equal(await dock.locator('[name="instructions"]').inputValue(), "Check again.");
    await button("Cancel").click();
    assert.ok(await earlierSave.evaluate((el) => el === document.activeElement));
    const lastSave = saveMessage.last();
    await lastSave.click();
    assert.equal(
      await dock.locator('[name="instructions"]').inputValue(),
      "Summarize the reading list.",
    );
    await button("Cancel").click();
    await lastSave.waitFor();
    assert.ok(await lastSave.evaluate((el) => el === document.activeElement));
    await attach.click();
    await owner.evaluate((wc) =>
      wc.executeJavaScript(`{
      const node = document.querySelector("p").firstChild;
      getSelection().setBaseAndExtent(node, 6, node, 13);
    }`),
    );
    await input.fill("Explain the selection.");
    await input.press("Enter");
    await dock.getByText("Selection received.", { exact: true }).first().waitFor();
    assert.equal(await reads(), 3);
    await ready.waitFor();
    assert.equal(await prompts.count(), 0);
    await win.evaluate((w) => w.setSize(1250, 850));
    await page.waitForFunction(() => innerWidth === 1250);
    await choose(model, "large");
    await choose(effort, "high");
    const db = new DatabaseSync(join(dir, "browser.sqlite"), { readOnly: true });
    const prefs = JSON.parse(db.prepare("SELECT value FROM kv WHERE key='prefs'").get().value);
    db.close();
    assert.equal(prefs.chatModel, "large");
    assert.equal(prefs.chatEffort, "high");
    await button("New conversation").click();
    await summary.waitFor();
    await model.waitFor();
    assert.equal(await model.inputValue(), "large");
    assert.equal(await effort.inputValue(), "high");
    await gone([pid]);
    const nextPid = Number(readFileSync(join(bin, "pid"), "utf8"));
    assert.ok(nextPid > 1);
    assert.equal(await prompts.count(), 3);
    for (const [width, steps] of [
      [384, 3],
      [320, 4],
    ]) {
      for (let i = 0; i < steps; i++) await separator.press("ArrowRight");
      assert.equal((await dock.boundingBox()).width, width);
      const draft = await input.boundingBox();
      assert.ok(draft.width >= width - 60, `Draft should span the ${width}px dock`);
      assert.ok(await attach.getByText("Attach page").isVisible());
      assert.equal(await attach.getAttribute("aria-description"), new URL(url).host);
      assert.equal(await attach.locator("bdi").innerText(), new URL(url).host);
      assert.ok((await attach.boundingBox()).y >= draft.y + draft.height);
      const lines = await dock.locator(".chat-models label > span").evaluateAll((labels) =>
        labels.map((label) => {
          const range = document.createRange();
          range.selectNodeContents(label);
          return range.getClientRects().length;
        }),
      );
      assert.deepEqual(lines, [1, 1], `Model and Effort must each fit on one line at ${width}px`);
      const m = await model.boundingBox();
      const e = await effort.boundingBox();
      assert.ok(m.x + m.width < e.x && e.x + e.width <= (await dock.boundingBox()).x + width);
      assert.ok(
        Math.max(m.y + m.height, e.y + e.height) <
          (await dock.locator(".chat-compose").boundingBox()).y,
      );
      await shot(`suggestions-${width}`);
      // Chrome screenshots omit native page content. Check the page itself at both dock widths.
      const pages = await win.evaluate((window) =>
        window.contentView.children
          .filter((view) => view.getVisible() && view.webContents?.getURL().startsWith("http:"))
          .map((view) => ({ id: view.webContents.id, bounds: view.getBounds() })),
      );
      const main = await page.locator("main").boundingBox();
      assert.deepEqual(pages, [{ id: await owner.evaluate((wc) => wc.id), bounds: main }]);
      assert.ok(main.x + main.width <= (await dock.boundingBox()).x);
    }
    // A native popup is outside the hidden page. Show the same options inline for this capture.
    const picker = dock.locator("select").first();
    await picker.evaluate((el) => el.setAttribute("size", String(el.options.length)));
    await shot("model-options-inline");
    await picker.evaluate((el) => el.removeAttribute("size"));
    await input.fill(" ");
    assert.equal(await prompts.count(), 0);
    await input.fill("");
    await dock.getByText(/Send includes the title, site and path/).waitFor();
    await explain.click();
    assert.equal(await input.inputValue(), "Explain the selected text");
    await remove.waitFor();
    await dock.getByText(/Includes the title, site and path/).waitFor();
    await input.fill("");
    assert.ok(await attach.isDisabled());
    assert.equal(await prompts.count(), 0);
    await remove.click();
    await projectPrompt.waitFor();
    await summary.press("Enter");
    await remove.waitFor();
    assert.equal(await input.inputValue(), "Summarise this page");
    assert.equal(await dock.getByText("Start a conversation", { exact: true }).count(), 0);
    assert.ok(
      await input.evaluate(
        (el) =>
          el === document.activeElement &&
          el.selectionStart === el.value.length &&
          el.selectionEnd === el.value.length,
      ),
    );
    assert.equal(await prompts.count(), 0);
    await shot("suggested-draft");
    assert.equal(await reads(), 3);
    assert.ok(await ready.isVisible());
    await owner.evaluate((wc) =>
      wc.executeJavaScript(
        'getSelection().removeAllRanges(); document.querySelector("p").textContent = "Updated reading list"',
      ),
    );
    await page.keyboard.insertText(" in one line.");
    await page.keyboard.press("Enter");
    await dock.getByText("Summary received.", { exact: true }).first().waitFor();
    await ready.waitFor();
    assert.equal(await reads(), 4);
    assert.equal(await prompts.count(), 0);
    writeFileSync(join(bin, "state"), "unavailable");
    await button("New conversation").click();
    await summary.waitFor();
    await gone([nextPid]);
    const lastPid = Number(readFileSync(join(bin, "pid"), "utf8"));
    assert.ok(lastPid > 1);
    await input.fill("Are you there?");
    await input.press("Enter");
    await dock.getByText("Still here.", { exact: true }).first().waitFor();
    await ready.waitFor();
    assert.equal(await model.or(effort).count(), 0);
    await dock.getByText(/Using Codex defaults/).waitFor();
    assert.ok(
      await opening.evaluate((el) => {
        const viewport = el.closest(".chat-viewport").getBoundingClientRect();
        const offset = el.getBoundingClientRect().top - viewport.top;
        return offset >= 0 && offset < 30;
      }),
      "Short exchanges start below the conversation heading",
    );
    await shot("unavailable");
    await button("Chat history").click();
    const copies = dock.locator("[data-chat]");
    await copies.nth(1).waitFor();
    const count = await copies.count();
    const neighbor = await copies.nth(1).getAttribute("data-chat");
    await copies.first().press("Enter");
    const copy = dock.getByRole("region", { name: "Saved conversation" });
    await copy.getByText("Are you there?", { exact: true }).waitFor();
    await copy.focus();
    await button("Delete saved chat").press("Enter");
    await button("Cancel").press("Escape");
    assert.ok(await button("Delete saved chat").evaluate((el) => el === document.activeElement));
    await button("Delete saved chat").click();
    await button("Delete").click();
    await copies.first().waitFor();
    assert.equal(await copies.count(), count - 1);
    assert.equal(await dock.locator("[data-chat]:focus").getAttribute("data-chat"), neighbor);
    await button("Back to chat").click();
    await button("Chat history").and(dock.locator(":focus")).waitFor();
    const reply = dock
      .getByText("Still here.", { exact: true })
      .and(dock.locator(":not(.sr-only)"));
    await reply.waitFor();
    console.log("PASS saved chat review, Escape, removal, neighboring focus and live transcript");
    await cmd("private");
    const privateChrome = () =>
      app.windows().find((p) => p !== page && p.url() === "browzer://chrome/");
    for (let i = 0; i < 100 && !privateChrome(); i++) await delay(50);
    const priv = privateChrome();
    assert.ok(priv);
    await priv.getByRole("button", { name: "Chat with agents", exact: true }).click();
    await priv
      .getByText("Chat with agents is unavailable in private windows.", { exact: true })
      .waitFor();
    assert.equal(
      await priv
        .getByRole("button", { name: /Summarise this page|Explain the selected text/ })
        .count(),
      0,
    );
    assert.equal(await visible(), false);
    await (await app.browserWindow(page)).evaluate((w) => w.close());
    await gone([lastPid]);
    await exit();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    console.log("PASS hidden agent dock, native bounds, discovery and private mode");
    process.exit(0);
  }
  const defaultShots = process.env.BROWZER_DEFAULT_CAPTURES;
  if (defaultShots) {
    const deliver = (link) =>
      app.evaluate(({ app }, link) => app.emit("open-url", { preventDefault() {} }, link), link);
    const requests = () => app.evaluate(({ app }) => app.defaultRequests);
    await send("makeDefault");
    await cmd("settings");
    const row = page.getByRole("region", { name: "Default browser" });
    await row.getByText("Unavailable in a development run", { exact: true }).waitFor();
    assert.ok(await row.getByRole("button", { name: "Make default" }).isDisabled());
    for (const theme of ["light", "dark"]) {
      await page.getByLabel("Browser color mode").selectOption(theme);
      await page.locator(`[data-theme="${theme}"]`).waitFor();
      assert.equal(await visible(), false);
      await page.screenshot({ path: join(defaultShots, `settings-${theme}.png`) });
    }
    assert.deepEqual(await requests(), []);
    await send("makeDefault");
    const another = async (kind) => {
      const opened = nextChromeWindow();
      await cmd(kind);
      const next = await opened;
      await next.locator("main h1").waitFor({ timeout: 5000 });
      return next;
    };
    const second = await another("window");
    assert.deepEqual(await requests(), ["makeDefault"]);
    // Simulate the focus event only. Never focus a native window in smoke.
    await (await app.browserWindow(page)).evaluate((w) => w.emit("focus"));
    const incognito = await another("private");
    await incognito.getByText("Private window", { exact: true }).waitFor({ timeout: 5000 });
    const count = () => app.evaluate(({ webContents }) => webContents.getAllWebContents().length);
    const before = await count();
    await deliver("browzer://settings/");
    assert.equal(await count(), before);
    await deliver(url);
    await page.locator(".tab[data-active=true]").getByText("Local library").waitFor();
    assert.equal(await page.locator(".tab").count(), 3);
    assert.equal(await second.locator(".tab").count(), 1);
    assert.equal(await incognito.locator(".tab").count(), 1);
    assert.ok(app.windows().some((p) => p.url() === url));
    assert.equal(await visible(), false);
    await exit();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    console.log("PASS default browser Settings, simulated request and regular-window link routing");
    process.exit(0);
  }
  if (blockingSmoke) {
    const fixture = `${url}blocking`;
    const both = "First party and tracker";
    const shots = process.env.BROWZER_BLOCKING_CAPTURES;
    const counted = "1 ad or tracker blocked on this page";
    const siteOff = "Ad and tracker blocking is off for this site";
    const off = "Ad and tracker blocking is off everywhere";
    const shield = (p, name) => p.getByRole("button", { name, exact: true });
    const panel = (p) => p.getByRole("region", { name: "Ad and tracker blocking" });
    const setting = (p) => p.getByRole("checkbox", { name: "Block ads and trackers", exact: true });
    async function capture(theme, name, target = page) {
      assert.equal(await visible(), false);
      if (filterShots)
        await target.screenshot({ path: join(filterShots, `${theme}-${name}.png`), scale: "css" });
      else if (shots) await target.screenshot({ path: join(shots, `${theme}-${name}.png`) });
    }
    async function observe(p) {
      p.setDefaultTimeout(7000);
      await p.evaluate(() => {
        window.browzer.subscribe((s) => {
          window.latest = s;
        });
      });
      await p.waitForFunction(() => window.latest?.blocking.available);
    }
    async function check(p, blocked, exempt) {
      await p.getByTitle(blocked ? "First party" : both, { exact: true }).waitFor();
      assert.deepEqual(await p.evaluate(() => window.latest.blocking), {
        available: true,
        blocked,
        exempt,
      });
    }
    const exempt = (p, value) =>
      p.evaluate((value) => {
        const { current, spaces } = window.latest;
        const id = spaces.find((s) => s.id === current).active;
        window.browzer.send("exemptSite", id, "127.0.0.1", value);
      }, value);
    await observe(page);
    await page.getByLabel("Address or search").blur();
    if (filterShots) {
      const rules =
        "||127.0.0.1^$script\n@@||analytics.localhost^$script\n||ads.example.org^$unknown";
      const region = page.getByRole("region", { name: "My filter rules" });
      const field = region.getByRole("textbox");
      const save = async (text, result) => {
        await field.evaluate((el, value) => {
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(
            el,
            value,
          );
          el.dispatchEvent(new Event("input", { bubbles: true }));
        }, text);
        await region.getByRole("button", { name: "Save" }).click();
        await region.getByText(result).waitFor();
      };
      await send("filterRules", rules);
      await send("navigate", fixture);
      await check(page, 1, false);
      for (const theme of ["light", "dark"]) {
        await cmd("settings");
        await page.getByLabel("Browser color mode").selectOption(theme);
        await page.locator(`[data-theme="${theme}"]`).waitFor();
        assert.equal(await field.inputValue(), "");
        await region.evaluate((el) => el.scrollIntoView({ block: "center" }));
        await capture(theme, "empty");
        await page
          .locator(".settings-links [aria-current]")
          .filter({ hasText: "Privacy & security" })
          .waitFor();
        const saveButton = region.getByRole("button", { name: "Save" });
        assert.ok(await saveButton.isDisabled());
        await save(rules, "2 rules saved, 1 line not understood");
        await region.getByText(/Check line 3\./).waitFor();
        assert.ok(await saveButton.isDisabled());
        await capture(theme, "saved");
        const locate = region.getByRole("button", { name: "Go to line 3" });
        assert.ok(await region.getByRole("status").locator("svg").isVisible());
        await locate.press("Enter");
        assert.equal(
          await field.evaluate(
            (el) =>
              el === document.activeElement && el.value.slice(el.selectionStart, el.selectionEnd),
          ),
          "||ads.example.org^$unknown",
        );
        await save("||ads.example.org^\n".repeat(15000), "Use 256 KB or less");
        assert.equal(await locate.count(), 0);
        assert.equal(await field.getAttribute("aria-invalid"), "true");
        assert.ok(
          await region.getByRole("status").evaluate((el) => {
            const style = getComputedStyle(el);
            return (
              style.color !== getComputedStyle(el.previousElementSibling).color &&
              style.backgroundColor !== "rgba(0, 0, 0, 0)" &&
              !!el.querySelector("svg")
            );
          }),
        );
        assert.match(await region.getByRole("status").innerText(), /Remove [\d,.\s]+ bytes/);
        await capture(theme, "limit");
        await region.getByRole("button", { name: "Revert" }).click();
        assert.equal(await field.getAttribute("aria-invalid"), null);
        assert.equal(await field.inputValue(), rules);
        assert.ok(await field.evaluate((el) => el === document.activeElement));
        assert.ok(await saveButton.isDisabled());
        await cmd("close");
        await region.waitFor({ state: "detached" });
        await cmd("reload");
        await page.getByTitle("Tracker only", { exact: true }).waitFor();
        await cmd("settings");
        assert.equal(await field.inputValue(), rules);
        if (theme === "light") await save("", "0 rules saved");
        await cmd("close");
        await region.waitFor({ state: "detached" });
        if (theme === "light") {
          await cmd("reload");
          await check(page, 1, false);
        }
      }
      const opened = app.waitForEvent("window", {
        timeout: 7000,
        predicate: (p) => p.url() === "browzer://chrome/",
      });
      await cmd("private");
      const p = await opened;
      await observe(p);
      await p.evaluate(() => window.browzer.send("command", "settings"));
      await setting(p).waitFor();
      assert.equal(await p.getByLabel("My filter rules").count(), 0);
      await p.evaluate(() => window.browzer.send("filterRules", ""));
      await p.evaluate((href) => window.browzer.send("navigate", href), fixture);
      await p.getByTitle("Tracker only", { exact: true }).waitFor();
      await exempt(p, true);
      await check(p, 0, true);
      await exit();
      const restored = await launch();
      await observe(restored);
      await restored.evaluate((href) => window.browzer.send("navigate", href), url);
      await restored.getByTitle("Local library", { exact: true }).waitFor();
      await restored.evaluate((href) => window.browzer.send("navigate", href), fixture);
      await restored.getByTitle("Tracker only", { exact: true }).waitFor();
      await exit();
      server.close();
      rmSync(dir, { recursive: true, force: true });
      console.log("PASS personal filters, size limit, private tabs, site shield and restart");
      process.exit(0);
    }
    await send("navigate", fixture);
    await check(page, 1, false);
    assert.equal(await shield(page, counted).textContent(), "1");
    assert.equal(trackerHits, 0);
    await send("navigate", url);
    await page.getByTitle("Local library", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.latest.blocking.blocked), 0);
    await shield(page, "Ad and tracker blocking is on. Nothing blocked on this page").waitFor();
    await send("navigate", fixture);
    await check(page, 1, false);
    await page.waitForFunction(() => window.latest.agents.status === "connected");
    const agent = await connect({ name: "Blocking checks", socketPath });
    try {
      const { id: sessionId } = await agent.session_create({
        engine: "hosted",
        localOrigins: [url, tracker],
      });
      const { id: tabId, ownership } = await agent.tab_create({ sessionId });
      const run = (action) => agent.action_run({ tabId, generation: ownership.generation, action });
      await run({ kind: "goto", url: fixture });
      assert.equal((await run({ kind: "text" })).trim(), both);
      await agent.session_close({ sessionId });
    } finally {
      await agent.close();
    }
    assert.equal(trackerHits, 1);
    const siteSwitch = panel(page).getByRole("checkbox", {
      name: "Block ads and trackers on this site",
    });
    for (const theme of ["light", "dark"]) {
      await cmd("settings");
      await page.getByLabel("Browser color mode").selectOption(theme);
      await page.locator(`[data-theme="${theme}"]`).waitFor();
      assert.equal(await page.locator("[popovertarget=blocking]").count(), 0);
      assert.ok(await setting(page).isChecked());
      await setting(page).evaluate((el) => el.scrollIntoView({ block: "center" }));
      await capture(theme, "settings");
      await cmd("close");
      await shield(page, counted).waitFor();
      await capture(theme, "count", page.locator("header"));
      await shield(page, counted).click();
      await panel(page).getByText("127.0.0.1").waitFor();
      await panel(page).getByText(counted).waitFor();
      await page.locator("main .palette-still").evaluate((img) => img.decode());
      const anchor = await shield(page, counted).boundingBox();
      const box = await panel(page).boundingBox();
      assert.ok(
        Math.abs(box.x + box.width - anchor.x - anchor.width) < 1,
        JSON.stringify({ anchor, box }),
      );
      assert.ok(box.y >= anchor.y + anchor.height && box.y < anchor.y + anchor.height + 12);
      assert.ok(await siteSwitch.isChecked());
      await capture(theme, "popover");
      await siteSwitch.click();
      await check(page, 0, true);
      await shield(page, siteOff).waitFor();
      await capture(theme, "exempt", page.locator("header"));
      await shield(page, siteOff).click();
      assert.equal(await siteSwitch.isChecked(), false);
      await siteSwitch.press("Escape");
      await panel(page).waitFor({ state: "hidden" });
      await page.locator("main .palette-still").waitFor({ state: "detached" });
      assert.equal(await visible(), false);
      if (theme === "light") {
        await shield(page, siteOff).click();
        await page.locator("main").click();
        await panel(page).waitFor({ state: "hidden" });
        await shield(page, siteOff).press("Enter");
        await siteSwitch.click();
        await check(page, 1, false);
      }
    }
    for (const first of [true, false]) {
      const opened = nextChromeWindow();
      await cmd("private");
      const p = await opened;
      await p.getByText("Private window", { exact: true }).waitFor({ timeout: 5000 });
      await observe(p);
      await p.evaluate((href) => window.browzer.send("navigate", href), fixture);
      await check(p, 1, false);
      if (first) {
        await exempt(p, true);
        await check(p, 0, true);
      }
      const closed = p.waitForEvent("close");
      await p.evaluate(() => window.browzer.send("command", "close"));
      await closed;
    }
    assert.equal(await visible(), false);
    await exit();
    const restored = await launch();
    await observe(restored);
    await check(restored, 0, true);
    await shield(restored, siteOff).click();
    await panel(restored).getByRole("checkbox").click();
    await check(restored, 1, false);
    const command = (name) => restored.evaluate((c) => window.browzer.send("command", c), name);
    await command("settings");
    await setting(restored).click();
    await restored.waitForFunction(() => !window.latest.prefs.blocking);
    await command("close");
    await shield(restored, off).waitFor();
    await command("reload");
    await check(restored, 0, false);
    await shield(restored, off).click();
    await panel(restored).getByText("Blocking is turned off in Settings").waitFor();
    assert.equal(await panel(restored).getByRole("checkbox").count(), 0);
    await panel(restored).getByRole("button", { name: "Settings" }).click();
    assert.equal(await setting(restored).isChecked(), false);
    assert.equal(await visible(), false);
    await exit();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    console.log("PASS owner blocking, count reset, restart, private isolation, off and hosted");
    process.exit(0);
  }
  const connections = process.env.BROWZER_CONNECTION_CAPTURES;
  if (connections) {
    await cmd("settings");
    const region = page.getByRole("region", { name: "Agent connections" });
    const button = (name) => region.getByRole("button", { name, exact: true });
    for (const name of ["Codex", "Claude Code", "Cursor"])
      await button(`Connect ${name}`).waitFor();
    await button("Connect Codex").click();
    await button("Remove Codex").waitFor();
    const config = join(dir, ".codex/config.toml");
    const fresh = readFileSync(config, "utf8");
    assert.match(fresh, /apps\/cli\/index.ts/);
    writeFileSync(config, fresh.replace("index.ts", "old.ts"));
    await button("Connect Claude Code").click();
    await button("Repair Codex").waitFor();
    await button("Remove Claude Code").waitFor();
    for (const theme of ["light", "dark"]) {
      await page.getByLabel("Browser color mode").selectOption(theme);
      await page.locator(`[data-theme="${theme}"]`).waitFor();
      await region.scrollIntoViewIfNeeded();
      assert.equal(await visible(), false);
      await page.screenshot({ path: join(connections, `settings-${theme}.png`) });
    }
    await button("Repair Codex").click();
    await button("Remove Codex").waitFor();
    assert.equal(readFileSync(config, "utf8"), fresh);
    await button("Connect Cursor").click();
    await button("Remove Cursor").waitFor();
    for (const name of ["Codex", "Claude Code", "Cursor"]) {
      await button(`Remove ${name}`).click();
      await button(`Connect ${name}`).waitFor();
    }
    await exit();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    console.log("PASS hidden Agent connections, Connect, Repair and Remove");
    process.exit(0);
  }
  if (httpsShots) {
    const plain = `${url.replace("127.0.0.1", "books.browzer.test")}read?q=paper#page`;
    const secure = origins[0].replace("127.0.0.1", "shop.browzer.test");
    const http = secure.replace("https:", "http:");
    const proceed = page.getByRole("button", { name: "Continue to the site" });
    const back = page.getByRole("button", { name: "Go back", exact: true });
    await send("navigate", url);
    await page.getByTitle("Local library", { exact: true }).waitFor();
    const site = app.windows().find((p) => p.url() === url);
    assert.ok(site);
    const loaded = (address) => site.waitForURL(address, { timeout: 5000 });
    await site.evaluate((action) => {
      document.body.innerHTML = '<form method="post"><input name="query" value="books"></form>';
      document.forms[0].action = action;
      document.forms[0].submit();
    }, new URL("/submit", plain).href);
    await site.getByText("POST query=books").waitFor({ timeout: 5000 });
    await site.evaluate((href) => location.assign(href), http);
    await loaded(secure);
    for (const path of ["downgrade", "timeout"]) {
      await send("navigate", http + path);
      await back.waitFor({ timeout: path === "timeout" ? 8500 : 4000 });
      await back.click();
      await back.waitFor({ state: "detached" });
      assert.equal(site.url(), secure);
    }
    for (const theme of ["light", "dark"]) {
      await cmd("settings");
      const setting = page.getByLabel("Always use secure connections");
      await setting.waitFor();
      assert.ok(await setting.isChecked());
      await page.getByLabel("Browser color mode").selectOption(theme);
      await page.locator(`[data-theme="${theme}"]`).waitFor();
      await setting.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(httpsShots, `settings-${theme}.png`) });
      await cmd("close");
      await send("navigate", plain);
      await proceed.waitFor();
      assert.equal(await visible(), false);
      await page.screenshot({ path: join(httpsShots, `warning-${theme}.png`) });
      if (theme === "light") {
        await back.click();
        await loaded(secure);
      }
    }
    await proceed.click();
    await loaded(plain);
    const next = new URL("/next", plain).href;
    await send("navigate", next);
    await loaded(next);
    await cmd("settings");
    await page.getByLabel("Always use secure connections").click();
    await page
      .getByRole("checkbox", { name: "Always use secure connections", checked: false })
      .waitFor();
    await cmd("close");
    const other = plain.replace("books", "other");
    await send("navigate", other);
    await loaded(other);
    for (const first of [true, false]) {
      const opened = nextChromeWindow();
      await cmd("private");
      const incognito = await opened;
      incognito.setDefaultTimeout(7000);
      await incognito.getByText("Private window", { exact: true }).waitFor();
      const visit = (url) => incognito.evaluate((url) => window.browzer.send("navigate", url), url);
      await visit(plain);
      const allow = incognito.getByText("Continue to the site");
      const library = incognito.getByTitle("Local library", { exact: true });
      await allow.or(library).waitFor();
      assert.ok(await allow.isVisible(), "New private windows must ask again");
      await allow.click();
      await library.waitFor();
      if (first) {
        const closed = incognito.waitForEvent("close");
        await incognito.evaluate(() => window.browzer.send("command", "close"));
        await closed;
      } else {
        await visit("http://missing.invalid/");
        await incognito.getByText("ERR_NAME_NOT_RESOLVED").waitFor();
        await incognito.getByRole("heading", { name: "Couldn’t find this site" }).waitFor();
        await incognito.getByRole("button", { name: "Edit address", exact: true }).waitFor();
        assert.equal(await allow.count(), 0);
      }
    }
    await exit();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    console.log(
      "PASS HTTPS upgrade, exempt IP, downgrade, timeout, back, HTTP choice and off switch",
    );
    process.exit(0);
  }
  async function checkUpdates() {
    await page.waitForFunction(() => {
      const section = document.querySelector('[data-setting="updates"]');
      const status = section?.querySelector('[role="status"]');
      if (!status || !section.contains(document.activeElement)) return false;
      const bounds = section.parentElement.getBoundingClientRect();
      const rect = status.getBoundingClientRect();
      return rect.top >= bounds.top && rect.bottom <= bounds.bottom;
    });
    assert.equal(await page.locator(".settings-links [aria-current]").innerText(), "Updates");
    await page
      .getByRole("region", { name: "Updates", exact: true })
      .getByText("Unavailable in a development run", { exact: true })
      .waitFor();
    assert.equal(await app.evaluate(({ app }) => app.updateRequests), 0);
    assert.equal(await visible(), false);
    console.log("PASS hidden Settings reports updates unavailable with zero requests");
  }
  const inboxShots = process.env.BROWZER_INBOX_CAPTURES;
  if (inboxShots) {
    const inbox = (p) => p.getByRole("region", { name: "Inbox" });
    const usage = (p) => p.getByRole("region", { name: "Usage" });
    const count = (p, n) => p.locator(".agent-link").getByText(`${n} unread`).waitFor();
    async function capture(p, state) {
      for (const theme of ["light", "dark"]) {
        await p.locator(".tab").getByText("Settings", { exact: true }).click();
        await p.getByLabel("Browser color mode").selectOption(theme);
        await p.locator(`[data-theme="${theme}"]`).waitFor();
        if (state === "unused") {
          await cmd("agents");
          await usage(p).getByText("No agent activity today.").waitFor();
          await usage(p).screenshot({ path: join(inboxShots, `${theme}-usage-empty.png`) });
          continue;
        }
        await p.locator(".agent-link").click();
        await p.getByLabel("Filter tasks").waitFor({ timeout: 12000 });
        if (state === "inbox") {
          const section = usage(p);
          if (theme === "dark") await section.getByRole("button", { name: "7 days" }).click();
          const row = section.getByRole("row", { name: /Reading assistant/ });
          await row.waitFor();
          assert.deepEqual((await row.getByRole("cell").allTextContents()).slice(0, 3), [
            "2",
            "0",
            "1",
          ]);
          await section.screenshot({ path: join(inboxShots, `${theme}-usage.png`) });
        }
        assert.equal(await visible(), false);
        await p.screenshot({ path: join(inboxShots, `${theme}-${state}.png`) });
      }
    }
    await cmd("agents");
    await page.getByText(/No agents connected/).waitFor({ timeout: 12000 });
    await cmd("settings");
    await page.getByLabel("Agent notifications").selectOption("off");
    await capture(page, "unused");
    await page.locator(".tab").getByText("Settings", { exact: true }).click();
    const agent = await connect({ name: "Reading assistant", socketPath });
    try {
      const { id } = await agent.session_create({ objective: "Check library hours" });
      await agent.task_complete({ taskId: id, result: "Checked" });
      await count(page, 1);
      const { id: sessionId } = await agent.session_create({ objective: "Renew my books" });
      const { id: tabId } = await agent.tab_create({ sessionId });
      await agent.handoff_request({ tabId, reason: "Please sign in" });
      await count(page, 2);
      await agent.task_complete({ taskId: sessionId, result: "Done" });
      await count(page, 3);
      await send("inbox", "clear");
      await page.locator(".agent-link").click();
      await inbox(page).waitFor();
      assert.equal(await inbox(page).getByText("Needs you to sign in").count(), 1);
      await inbox(page).getByText("Earlier request · Task done", { exact: true }).waitFor();
      await count(page, 3);
      await page.getByLabel("Filter tasks").selectOption("Working");
      await inbox(page).getByText("Check library hours").click();
      await page.locator(`[data-task="${id}"]`).waitFor();
      await count(page, 2);
      assert.deepEqual(
        await app.evaluate(({ app }) => {
          app.flushNotifications?.();
          return app.notifications;
        }),
        [],
      );
      console.log("PASS Inbox counts updates with alerts off and selection reveals the task");
    } finally {
      await agent.close();
    }
    await exit();
    const restored = await launch();
    await count(restored, 2);
    await capture(restored, "inbox");
    console.log("PASS Usage shows two tasks, no actions and one page after restart");
    const section = inbox(restored);
    assert.equal(await section.getByRole("listitem").count(), 3);
    const dismiss = section.getByLabel("Dismiss Check library hours");
    await dismiss.click();
    await dismiss.waitFor({ state: "detached" });
    await section.getByText("Mark all read").click();
    await restored
      .locator(".agent-link")
      .getByText(/unread/)
      .waitFor({ state: "detached" });
    await section.getByText("Clear").click();
    await section.getByText("No updates yet.").waitFor();
    await capture(restored, "empty");
    console.log("PASS Inbox survives restart, dismiss, Mark all read and Clear");
    await exit();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    process.exit(0);
  }
  if (process.env.BROWZER_NOTIFY_SMOKE) {
    await exerciseAgents(page, app, socketPath, menu);
    assert.equal(await visible(), false);
    await exit();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    process.exit(0);
  }
  if (process.env.BROWZER_UPDATE_SMOKE) {
    await app.evaluate(({ Menu }) =>
      Menu.getApplicationMenu().getMenuItemById("checkUpdates").click(),
    );
    await checkUpdates();
    await exit();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    process.exit(0);
  }
  if (captures) {
    await exerciseLogins(page, cmd);
    await exit();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    process.exit(0);
  }
  const passwordShots = process.env.BROWZER_NOTES_CAPTURES || process.env.BROWZER_PASSWORD_CAPTURES;
  if (passwordShots) {
    await exercisePasswords(page, passwordShots);
    await exit();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    console.log("PASS hidden Settings vault checks");
    process.exit(0);
  }
  if (process.env.BROWZER_IMPORT_CAPTURES) {
    const list = () => page.evaluate(() => window.browzer.browserImport({ op: "list" }));
    assert.ok((await list()).error);
    const firefox = join(dir, "Firefox", "Profiles", "fixture.default");
    mkdirSync(firefox, { recursive: true });
    const places = new DatabaseSync(join(firefox, "places.sqlite"));
    places.exec(`
      CREATE TABLE moz_places(id INTEGER PRIMARY KEY, url TEXT, title TEXT);
      CREATE TABLE moz_bookmarks(id INTEGER PRIMARY KEY, guid TEXT, type INTEGER, parent INTEGER, position INTEGER, title TEXT, fk INTEGER);
      CREATE TABLE moz_historyvisits(place_id INTEGER, visit_date INTEGER);
      INSERT INTO moz_places VALUES (1,'https://example.test/firefox','Firefox page');
      INSERT INTO moz_bookmarks VALUES (1,'toolbar_____',2,0,0,'Toolbar',NULL),(2,'test',1,1,0,'Firefox page',1);
      INSERT INTO moz_historyvisits VALUES (1,1700000000000000);`);
    places.close();
    if (process.platform === "darwin") {
      const { buildBinary } = await import("plist");
      const safari = join(dir, "Safari");
      mkdirSync(safari);
      writeFileSync(
        join(safari, "Bookmarks.plist"),
        buildBinary({
          Children: [
            {
              Title: "com.apple.ReadingList",
              Children: [
                {
                  URLString: "https://example.test/read",
                  URIDictionary: { title: "Reading list entry" },
                },
              ],
            },
          ],
        }),
      );
      const history = new DatabaseSync(join(safari, "History.db"));
      history.exec(`CREATE TABLE history_items(id INTEGER PRIMARY KEY,url TEXT);
        CREATE TABLE history_visits(history_item INTEGER,title TEXT,visit_time REAL);
        INSERT INTO history_items VALUES(1,'https://example.test/safari');
        INSERT INTO history_visits VALUES(1,'Safari page',721692800.123);`);
      history.close();
    }
    writeFileSync(
      join(dir, "Google", "Chrome", "Default", "Preferences"),
      JSON.stringify({ session: { startup_urls: ["https://example.test/start"] } }),
    );
    await cmd("settings");
    const section = await importSection(page);
    assert.deepEqual(
      (await list()).browsers,
      process.platform === "darwin" ? ["Chrome", "Firefox", "Safari"] : ["Chrome", "Firefox"],
    );
    const capture = async (name) => {
      await section.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await delay(150);
      assert.equal(await visible(), false);
      await page.screenshot({ path: join(process.env.BROWZER_IMPORT_CAPTURES, `${name}.png`) });
    };
    const button = (name) => section.getByRole("button", { name, exact: true });
    const browser = section.getByRole("combobox", { name: "Browser" });
    for (const source of process.platform === "darwin" ? ["Firefox", "Safari"] : ["Firefox"]) {
      await browser.selectOption(source);
      await section.getByRole("combobox", { name: "History range" }).waitFor();
      assert.equal(await section.getByRole("checkbox", { name: /Startup pages/ }).count(), 0);
      if (source === "Safari") await section.getByText("Includes Reading List").waitFor();
      await button("Review import").click();
      await section.getByText("1 found · 1 new").nth(1).waitFor();
      await button("Import").click();
      await section.getByText("2 imported · 0 skipped").waitFor();
      await button("Review import").click();
      await section.getByText("Nothing new to import.").waitFor();
      await button("Cancel").click();
      await button("Undo").click();
      await button("Undo").waitFor({ state: "detached" });
      assert.deepEqual((await list()).runs, []);
      console.log("PASS desktop profile import, deduplication and undo", source);
    }
    await importSection(page);
    writeFileSync(
      join(dir, "bookmarks.html"),
      `<DL><DT><H3>Reading List</H3><DL><DT><A HREF="https://example.org/one">One</A>
       <DT><A HREF="https://example.org/one">Duplicate</A><DT><A HREF="about:blank">Skip</A>
       <DT><A HREF="https://example.org/two">Two</A></DL></DL>`,
    );
    for (const theme of ["light", "dark"]) {
      await page.getByLabel("Browser color mode").selectOption(theme);
      await page.locator(`[data-theme="${theme}"]`).waitFor();
      await capture(`${theme}-file`);
      await button("Bookmarks (HTML)…").click();
      await section.getByText("2 bookmarks added, 1 already there, 1 skipped").waitFor();
      await capture(`${theme}-file-result`);
      await button("Undo").click();
      await button("Undo").waitFor({ state: "detached" });
    }
    writeFileSync(
      join(dir, "History.json"),
      JSON.stringify({ history: [{ url: "https://example.org/a", time_usec: 1700000000000000 }] }),
    );
    await button("History (JSON)…").click();
    await section.getByText(/1 visit added/).waitFor();
    await button("Undo").click();
    await button("Undo").waitFor({ state: "detached" });
    await button("Choose profile folder…").click();
    await section.getByRole("combobox", { name: "History range" }).selectOption("all");
    await section.getByRole("checkbox", { name: /Startup pages/ }).check();
    await button("Review import").click();
    await section.getByText(/2,448 found/).waitFor();
    await section.getByText("1 found · 1 new").waitFor();
    await button("Import").click();
    await section.getByText(/2,451 imported/).waitFor();
    await button("Undo").click();
    await button("Undo").waitFor({ state: "detached" });
    await importSection(page);
    await capture("settings");
    await button("Review import").click();
    await section.getByText(/2,448 found/).waitFor();
    await capture("preview");
    await button("Cancel").click();
    assert.deepEqual((await list()).runs, []);
    await button("Review import").click();
    await button("Import").click();
    await section.getByText(/2,450 imported/).waitFor();
    await capture("result");
    await page.getByLabel("Show bookmarks bar").check();
    await page.locator(".bar").getByText("Reading").waitFor();
    assert.equal(await page.locator(".bar button").count(), 1);
    await cmd("bookmarks");
    await page.getByLabel("Folder for Research").waitFor();
    await page.getByLabel("Folder for Reading").waitFor();
    const filter = page.getByRole("combobox", { name: "Filter bookmarks by folder" });
    assert.ok(
      await filter.evaluate((el) => {
        const style = getComputedStyle(el);
        return style.appearance !== "none" || style.backgroundImage !== "none";
      }),
      "The folder selector has a visible dropdown indicator",
    );
    const folderFields = page.locator(".bookmark-folder input");
    assert.ok((await folderFields.count()) >= 2);
    assert.ok(
      await folderFields.evaluateAll((fields) =>
        fields.every((field) => {
          const css = getComputedStyle(field);
          const width =
            field.offsetWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
          return (
            width >= 85 && (css.boxShadow !== "none" || css.backgroundColor !== "rgba(0, 0, 0, 0)")
          );
        }),
      ),
    );
    await cmd("close");
    await button("Undo").click();
    await button("Undo").waitFor({ state: "detached" });
    assert.deepEqual((await list()).runs, []);
    await cmd("private");
    for (
      let i = 0;
      i < 100 && !app.windows().some((p) => p !== page && p.url() === "browzer://chrome/");
      i++
    )
      await delay(50);
    const privatePage = app.windows().find((p) => p !== page && p.url() === "browzer://chrome/");
    await privatePage.getByText("Private window", { exact: true }).waitFor({ timeout: 5000 });
    await privatePage.evaluate(() => window.browzer.send("command", "settings"));
    await privatePage.getByRole("heading", { name: "Settings" }).waitFor();
    assert.ok(
      (await privatePage.evaluate(() => window.browzer.browserImport({ op: "list" }))).error,
    );
    await exit();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    console.log(
      "PASS hidden import preview, cancel, import, bar, library, Undo and private refusal",
    );
    process.exit(0);
  }
  {
    await cmd("private");
    const chrome = () => app.windows().find((p) => p !== page && p.url() === "browzer://chrome/");
    for (let i = 0; i < 100 && !chrome(); i++) await delay(50);
    const owner = chrome();
    assert.ok(owner);
    owner.setDefaultTimeout(5000);
    await owner.getByText("Private window", { exact: true }).waitFor({ timeout: 5000 });
    const act = (...args) => owner.evaluate((a) => window.browzer.send(...a), args);
    const win = await app.browserWindow(owner);
    const setting = join(dir, "leave-site");
    const questions = () => app.evaluate(({ app }) => app.leaveQuestions ?? 0);
    try {
      writeFileSync(setting, "Stay");
      await act("command", "new");
      await act("navigate", `${url}plain`);
      await owner.getByTitle("Local library", { exact: true }).waitFor();
      await act("command", "close");
      await owner.locator(".tab").nth(1).waitFor({ state: "detached" });
      assert.equal(await questions(), 0);

      await act("command", "new");
      await act("navigate", `${url}draft`);
      await owner.getByTitle("Local library", { exact: true }).waitFor();
      const draft = await win.evaluateHandle((w) => w.contentView.children.at(-1).webContents);
      // Electron's userGesture flag activates the hidden fixture without desktop input.
      assert.ok(
        await draft.evaluate((wc) =>
          wc.executeJavaScript(
            `
      document.body.innerHTML = "<textarea></textarea>";
      document.querySelector("textarea").value = "unfinished";
      window.onbeforeunload = e => { e.preventDefault(); e.returnValue = true };
      navigator.userActivation.hasBeenActive`,
            true,
          ),
        ),
      );
      async function stayed(count) {
        for (let i = 0; i < 100 && (await questions()) < count; i++) await delay(20);
        assert.equal(await questions(), count);
        assert.equal(
          await draft.evaluate((wc) =>
            wc.executeJavaScript('document.querySelector("textarea").value'),
          ),
          "unfinished",
        );
      }
      await act("command", "close");
      await stayed(1);
      await win.evaluate((w) => w.close());
      await stayed(2);
      await owner.locator(".tab").nth(1).waitFor({ state: "detached" });
      await draft.evaluate((wc) => wc.reload());
      await stayed(3);
      await draft.evaluate((wc) => wc.executeJavaScript('location.assign("/next")'));
      await stayed(4);
      if (process.env.BROWZER_LEAVE_SMOKE) {
        await app.evaluate(({ app }) => app.quit());
        await stayed(5);
      }
      writeFileSync(setting, "Leave");
      await Promise.all([owner.waitForEvent("close"), act("command", "close")]);
      assert.equal(await questions(), process.env.BROWZER_LEAVE_SMOKE ? 6 : 5);
    } finally {
      rmSync(setting, { force: true });
    }
    console.log(
      "PASS hidden draft survives tab, window, reload and navigation vetoes, Leave closes",
    );
    if (process.env.BROWZER_LEAVE_SMOKE) {
      await exit();
      server.close();
      rmSync(dir, { recursive: true, force: true });
      process.exit(0);
    }
  }
  const sleepShots = process.env.BROWZER_SLEEP_CAPTURES;
  await send("navigate", url);
  await page.getByTitle("Local library", { exact: true }).waitFor();
  const original = app.windows().find((p) => p.url() === url);
  assert.ok(original);
  await cmd("settings");
  const sleep = page.getByLabel("Sleep inactive tabs");
  await sleep.selectOption("15 minutes");
  // Playwright captures every attached target. Simulate ending capture on this fixture only.
  await app.evaluate(({ webContents }, url) => {
    webContents.getAllWebContents().find((wc) => wc.getURL() === url).isBeingCaptured = () => false;
  }, url);
  await Promise.all([
    original.waitForEvent("close", { timeout: 5000 }),
    app.evaluate(({ app }) => app.sleepTabs(Date.now() + 16 * 60_000)),
  ]);
  const sleeping = page.getByTitle("Local library · Asleep");
  await sleeping.waitFor();
  if (sleepShots) {
    for (const theme of ["light", "dark"]) {
      await page.getByLabel("Browser color mode").selectOption(theme);
      await page.locator(`[data-theme="${theme}"]`).waitFor();
      for (const layout of ["vertical", "compact", "horizontal"]) {
        if (layout === "compact") await cmd("sidebar");
        else await page.getByRole("combobox", { name: "Tabs", exact: true }).selectOption(layout);
        await page
          .locator(layout === "compact" ? '[data-compact="true"]' : `[data-layout="${layout}"]`)
          .waitFor();
        assert.equal(await visible(), false);
        await page.screenshot({ path: join(sleepShots, `${theme}-${layout}.png`) });
        if (layout === "compact") await cmd("sidebar");
      }
    }
  }
  await sleep.selectOption("2 hours");
  // Settings can finish attaching after its controls are already visible in chrome.
  const waking = app.waitForEvent("window", { timeout: 5000, predicate: (p) => p.url() === url });
  const sleepingBox = await sleeping.boundingBox();
  await sleeping.click({ position: { x: sleepingBox.width / 2, y: 2 } });
  const awake = await waking;
  await awake.getByText("Local reading list").waitFor({ timeout: 5000 });
  assert.equal(awake.url(), url);
  await cmd("back");
  await page.getByRole("heading", { name: "Browzer" }).waitFor();
  await page.getByLabel("Close Settings", { exact: true }).click();
  console.log("PASS background page released, selected at its address with history restored");
  if (sleepShots) {
    await exit();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    process.exit(0);
  }
  const hint = (name) => page.getByRole("button", { name, exact: true });
  const bring = "Import bookmarks and history",
    connectHint = "Manage agents";
  await hint(bring).click();
  const section = page.getByRole("region", { name: "Import from another browser" });
  await section.waitFor();
  assert.ok(
    await section.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= innerHeight;
    }),
  );
  await cmd("close");
  await hint(`Dismiss ${bring}`).press("Enter");
  await hint(bring).waitFor({ state: "detached" });
  assert.ok(await hint(connectHint).evaluate((el) => el === document.activeElement));
  await hint(connectHint).click();
  await hint("Open Agent connections in Settings").waitFor({ timeout: 12000 });
  await cmd("close");
  await hint(`Dismiss ${connectHint}`).press("Enter");
  await page.locator(".hints").waitFor({ state: "detached" });
  assert.ok(
    await page.locator(".start-page .searchbox").evaluate((el) => el === document.activeElement),
  );
  console.log("PASS first-run links, independent dismissal and setup instructions");
  await exerciseAgents(page, app, socketPath, menu);
  await menu("S", "Toggle Sidebar");
  await page.locator('[data-compact="true"]').waitFor();
  await cmd("sidebar");
  await page.locator('[data-compact="false"]').waitFor();
  const address = page.getByLabel("Address or search");
  await address.fill(url);
  await address.press("Enter");
  await page.getByRole("button", { name: "Local library", exact: true }).waitFor();
  const display = page.locator(".address-display");
  await address.blur();
  await display.waitFor();
  assert.equal(await display.textContent(), url);
  assert.equal(await display.locator(".subtle").innerText(), "/");
  assert.ok(
    await display.evaluate(
      (el) => getComputedStyle(el).color !== getComputedStyle(el.lastElementChild).color,
    ),
  );
  // The title can paint before the history insert, and suggestions fetch only once per focus.
  await page.waitForFunction(
    async (url) =>
      (await window.browzer.history(url)).some(
        (row) => row.url === url && row.title === "Local library",
      ),
    url,
  );
  await address.focus();
  await display.waitFor({ state: "detached" });
  assert.equal(await address.inputValue(), url);
  assert.equal(await page.locator(".address[data-editing=true] .current-page").count(), 1);
  assert.equal(await page.locator(".address .security").innerText(), "Not secure");
  const suggestion = page.locator(".results button").filter({ hasText: "Local library" }).first();
  await suggestion.locator(".site-icon").waitFor();
  await suggestion.getByText(new URL(url).host, { exact: true }).waitFor();
  assert.equal(await page.locator(".results .action-hint").count(), 0);
  assert.equal(await address.getAttribute("aria-activedescendant"), "suggestion-input");
  await address.press("ArrowDown");
  assert.equal(await address.getAttribute("aria-activedescendant"), "suggestion-0");
  assert.equal(await page.locator("#suggestion-0 kbd").innerText(), "↵");
  assert.ok(
    await address.evaluate((input) => {
      const box = input.closest(".address").getBoundingClientRect();
      const list = document.getElementById("address-results").getBoundingClientRect();
      return Math.abs(list.left - box.left) < 1.5 && Math.abs(list.right - box.right) < 1.5;
    }),
  );
  await address.press("ArrowUp");
  assert.equal(await address.getAttribute("aria-activedescendant"), "suggestion-input");
  assert.equal(await address.inputValue(), url);
  await address.blur();
  await page.locator(".results").waitFor({ state: "detached" });
  // Let the resize observer restore the page after the suggestions close.
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  assert.equal(await page.locator(".tab .site-icon").innerText(), "1");
  const missedEdges = await page.locator(".rail .tab").evaluate((row) => {
    const { top, left, bottom, width } = row.getBoundingClientRect();
    const button = row.querySelector(".tab-select");
    const misses = [];
    for (const y of [top + 2, bottom - 2]) {
      for (const x of [left + 4, left + width / 2]) {
        const hit = document.elementFromPoint(x, y);
        if (!button.contains(hit))
          misses.push({
            x,
            y,
            hit: hit?.className,
            bounds: button.getBoundingClientRect().toJSON(),
          });
      }
    }
    return misses;
  });
  assert.deepEqual(missedEdges, [], "Top, bottom and leading padding should select the tab");
  console.log("PASS letter tile, visible HTTP scheme, muted path and full address on focus");
  const info = await app.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const view = win.contentView.children.at(-1);
    const wc = view.webContents;
    return [
      wc.getURL(),
      await wc.executeJavaScript("[typeof window.browzer,typeof require,typeof process]"),
      view.getBounds(),
      wc.session.isPersistent(),
    ];
  });
  assert.deepEqual(info[1], ["undefined", "undefined", "undefined"]);
  assert.equal(info[0], url);
  assert.equal(info[3], true);
  assert.ok(info[2].x > 150 && info[2].y > 30);
  console.log("PASS navigation, view bounds and page isolation", info);
  const local = app.windows().find((p) => p.url() === url);
  assert.ok(local);
  const pageUserAgent = await local.evaluate(() => navigator.userAgent);
  assert.doesNotMatch(pageUserAgent, /Electron\//);
  assert.match(pageUserAgent, /Chrome\/\d+/);
  assert.equal(homepageUserAgent, pageUserAgent);
  const nativePage = () =>
    app.evaluate(({ BrowserWindow }) => {
      const view = BrowserWindow.getAllWindows()[0].contentView.children.at(-1);
      return [view.getVisible(), view.getBounds()];
    });
  await menu("K", "Command Palette…");
  const still = page.locator("main .palette-still");
  await still.waitFor();
  await still.evaluate((img) => img.decode());
  assert.deepEqual(await nativePage(), [false, info[2]]);
  await page.keyboard.press("Escape");
  await still.waitFor({ state: "detached" });
  const retained = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const stop = window.browzer.subscribe((state) => {
          stop();
          resolve("paletteStill" in state);
        });
      }),
  );
  assert.equal(retained, false);
  assert.deepEqual(await nativePage(), [true, info[2]]);
  console.log("PASS palette still, one-shot delivery and restoration of native view");
  const tray = page.getByRole("alert");
  const allow = tray.getByRole("button", { name: "Allow" });
  const openPopup = () =>
    local.evaluate(() => {
      window.open("/two");
    });
  const tabCount = (n) =>
    page.waitForFunction((n) => document.querySelectorAll(".tab").length === n, n);
  await page.evaluate(() => {
    const stop = window.browzer.subscribe(({ prompt }) => {
      if (!prompt) return;
      stop();
      window.browzer.send("answer", prompt.id, "allow");
    });
  });
  await page.keyboard.down("Enter");
  await openPopup();
  await tray.waitFor();
  assert.ok(await allow.isDisabled());
  assert.ok(await allow.evaluate((b) => b !== document.activeElement));
  const box = await allow.boundingBox();
  await page.mouse.click(box.x + 10, box.y + 10);
  await page.mouse.down();
  await tray.locator(".primary:enabled").waitFor();
  await page.mouse.up();
  await allow.focus();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  assert.deepEqual(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].contentView.children.at(-1).getBounds(),
    ),
    info[2],
  );
  assert.equal(await page.locator(".tab").count(), 1);
  assert.ok(await tray.isVisible());
  const grants = new DatabaseSync(join(dir, "browser.sqlite"), { readOnly: true });
  assert.equal(grants.prepare("SELECT count(*) AS n FROM grants").get().n, 0);
  grants.close();
  await allow.click();
  await tabCount(2);
  await cmd("close");
  await tabCount(1);
  await openPopup();
  await tabCount(2);
  await cmd("close");
  await tabCount(1);
  const other = url.replace("127.0.0.1", "localhost");
  await local.evaluate(
    (src) =>
      new Promise((resolve) => {
        const f = document.createElement("iframe");
        f.onload = () => resolve();
        f.src = src;
        document.body.append(f);
      }),
    other,
  );
  const child = local.frame({ url: other });
  assert.ok(child);
  const fixture = (dest) => {
    document.body.insertAdjacentHTML(
      "beforeend",
      `
      <a id="privateLink" target="_blank" rel="noopener noreferrer" href="${dest}private"><span>Private link</span></a>
      <a id="normal" href="${dest}normal">Normal</a>
      <form action="${dest}form" target="_blank"><button id="submit">Submit</button></form>
      <form method="post" action="${dest}post" target="_blank"><input name="test" value="1"><button id="post">Post</button></form>
      <button id="handler">Open</button><button id="timer">Later</button>`,
    );
    document.querySelector("#handler").onclick = () => window.open(`${dest}handler`);
    document.querySelector("#timer").onclick = () =>
      setTimeout(() => window.open(`${dest}timer`), 0);
  };
  await child.evaluate(fixture, url);
  await child.locator("#privateLink").click();
  await child.locator("#handler").click();
  const openChild = () =>
    child.evaluate(() => {
      window.open("/two");
    });
  await openChild();
  await delay(150);
  assert.equal(await page.locator(".tab").count(), 1);
  await send("revoke", new URL(url).origin, "popups");
  console.log(
    "PASS stable bounds, early, held and repeated input ignored, deliberate Allow remembered",
  );
  await openChild();
  await child.locator("#privateLink").click();
  await child.locator("#handler").click();
  await child.evaluate(() => {
    window.open("mailto:reader@example.com");
  });
  const mail = () => {
    const link = document.createElement("a");
    link.href = "mailto:reader@example.com";
    link.target = "_top";
    link.click();
  };
  await child.evaluate(mail);
  await local.evaluate(() => {
    window.open("/two", "_blank", "noreferrer");
  });
  const cancelled = app.evaluate(
    ({ BrowserWindow }) =>
      new Promise((resolve) => {
        BrowserWindow.getAllWindows()[0]
          .contentView.children.at(-1)
          .webContents.session.once("will-download", (e, item) =>
            resolve([e.defaultPrevented, item.getInitiatorOrigin()]),
          );
      }),
  );
  await child.evaluate(() => {
    const link = document.createElement("a");
    link.href = "/file";
    link.download = "child.txt";
    link.click();
  });
  assert.deepEqual(await Promise.race([cancelled, delay(3500)]), [true, new URL(other).origin]);
  assert.equal(await tray.count(), 0);
  assert.equal(await page.locator(".tab").count(), 1);
  await local.evaluate(() => document.querySelector("iframe").remove());
  await local.evaluate(mail);
  await tray.getByLabel("Dismiss").click();
  await local.evaluate(() => {
    window.open("mailto:reader@example.com");
  });
  await tray.getByLabel("Dismiss").click();
  console.log(
    "PASS cross-origin popup, external links and download refused, same-origin external links prompt",
  );
  // Reset the cancelled mailto navigation before driving more clicks.
  await local.reload({ timeout: 5000 });
  local.setDefaultTimeout(5000);
  await local.evaluate(fixture, other);
  const clickTab = async (selector, expected, options) => {
    await local.locator(selector).click(options);
    await tabCount(2);
    assert.equal(await tray.count(), 0);
    const tab = page.locator(".tab").last();
    assert.equal(await tab.getAttribute("data-active"), options ? "false" : "true");
    const { host, pathname } = new URL(expected);
    const name = `Local library · ${host}${pathname} · Tab 2`;
    const select = tab.getByRole("button", { name, exact: true });
    await select.getByText("Local library", { exact: true }).waitFor();
    assert.ok(app.windows().some((p) => p.url() === expected));
    await send("close", await tab.getAttribute("data-tab"));
    await tabCount(1);
  };
  await clickTab("#privateLink span", `${other}private`);
  await clickTab("#normal", `${other}normal`, { button: "middle" });
  await clickTab("#normal", `${other}normal`, { modifiers: ["ControlOrMeta"] });
  await clickTab("a[href='/two']", `${url}two`);
  await clickTab("#submit", `${other}form?`);
  await clickTab("#handler", `${other}handler`);
  await local.evaluate(() => document.querySelector("#handler").click());
  await tray.getByLabel("Dismiss").click();
  await tray.waitFor({ state: "detached" });
  await local.locator("#post").click();
  assert.equal(await tray.count(), 0);
  assert.equal(await page.locator(".tab").count(), 1);
  await local.locator("#timer").click();
  await tray.waitFor();
  assert.equal(await page.locator(".tab").count(), 1);
  assert.ok((await tray.textContent()).includes(new URL(url).origin));
  await tray.locator(".primary:enabled").waitFor();
  await send("answer", "00000000-0000-4000-8000-000000000001", "allow");
  assert.equal(await tray.count(), 1);
  await tray.getByRole("button", { name: "Block", exact: true }).press("Enter");
  await local.evaluate(() => {
    window.open("/three");
  });
  await delay(100);
  assert.equal(await tray.count(), 0);
  assert.equal(await page.locator(".tab").count(), 1);
  await clickTab("#privateLink span", `${other}private`);
  await clickTab("#handler", `${other}handler`);
  console.log(
    "PASS trusted link, modified clicks, GET and handler open tabs even with Block, timer prompts",
  );
  await send("navigate", "mailto:reader@example.com");
  await tray.waitFor();
  assert.ok(await tray.getByRole("button", { name: "Open" }).isDisabled());
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await send("navigate", "browzer://chrome/");
  await send("command", "unknown");
  await local.evaluate(() => {
    location.href = "browzer://chrome/";
  });
  await delay(150);
  assert.equal(local.url(), url);
  assert.equal(page.url(), "browzer://chrome/");
  console.log(
    "PASS blocked popup, stale response, remembered decision, external prompt and navigation policies",
  );
  for (const right of ["camera", "microphone", "location", "notifications"]) {
    const response = local.evaluate(async (right) => {
      if (right === "notifications") return Notification.requestPermission();
      if (right === "location")
        return new Promise((resolve) =>
          navigator.geolocation.getCurrentPosition(
            () => resolve("allowed"),
            (e) => resolve(e.code),
          ),
        );
      return navigator.mediaDevices
        .getUserMedia({ [right === "camera" ? "video" : "audio"]: true })
        .then(
          () => "allowed",
          (e) => e.name,
        );
    }, right);
    await tray
      .getByText(`Allow ${new URL(url).origin} to use ${right}`, { exact: false })
      .waitFor();
    await tray.getByText("Block", { exact: true }).click();
    assert.equal(
      await response,
      right === "location" ? 1 : right === "notifications" ? "denied" : "NotAllowedError",
    );
    await send("revoke", new URL(url).origin, right);
  }
  console.log("PASS camera, microphone, location and notification requests and denials");
  await local.evaluate(async () => {
    const ac = new AudioContext();
    window.audio = ac;
    const oscillator = ac.createOscillator(),
      gain = ac.createGain();
    gain.gain.value = 0.001;
    oscillator.connect(gain).connect(ac.destination);
    oscillator.start();
    await ac.resume();
  });
  const playing = page.locator('[aria-label="Playing audio"]');
  await playing.waitFor();
  await local.evaluate(() => window.audio.close());
  await playing.waitFor({ state: "detached" });
  console.log("PASS audio indicator starts and stops with hardware output disabled");
  await local.evaluate(() => {
    const link = document.createElement("a");
    link.href = "/file";
    link.download = "hello.txt";
    link.click();
  });
  await menu("Shift+J", "Downloads");
  const downloads = new DatabaseSync(join(dir, "browser.sqlite"), { readOnly: true });
  await page.getByRole("button", { name: "Show in Finder" }).waitFor();
  const file = downloads.prepare("SELECT id,path FROM downloads WHERE state='completed'").get();
  downloads.close();
  assert.equal(file.path, join(folder, "hello.txt"));
  await nativeAction("Show in Finder", ["download", file.id, "show"]);
  assert.equal(readFileSync(join(folder, "hello.txt"), "utf8"), "Local download");
  await local.evaluate(() => {
    const link = document.createElement("a");
    link.href = "/slow";
    link.download = "slow.txt";
    link.click();
  });
  for (const name of ["Pause", "Cancel"]) {
    const action = page.getByRole("button", { name, exact: true });
    assert.equal(await action.innerText(), name);
    assert.equal(await action.getAttribute("aria-description"), "slow.txt");
  }
  await page.getByLabel("Pause", { exact: true }).click();
  await page.getByLabel("Resume", { exact: true }).click();
  await page.getByLabel("Pause", { exact: true }).waitFor();
  await page.getByLabel("Cancel", { exact: true }).click();
  await page.getByText(/cancelled/i).waitFor();
  await cmd("close");
  console.log("PASS downloaded file, pause, resume and cancel");
  await page.waitForFunction(() =>
    document.querySelector(".address input")?.value.startsWith("http:"),
  );
  await menu("Plus", "Zoom In");
  await page.getByRole("button", { name: "110%" }).waitFor();
  await menu("0", "Actual Size");
  await cmd("back");
  await page.locator("main h1").waitFor();
  await cmd("forward");
  await local.getByText("Local reading list").waitFor({ timeout: 5000 });
  await page.getByRole("button", { name: "Local library", exact: true }).waitFor();
  console.log("PASS zoom and back/forward across internal pages");
  const matches = app.evaluate(
    ({ BrowserWindow }) =>
      new Promise((resolve) => {
        const wc = BrowserWindow.getAllWindows()[0].contentView.children.at(-1).webContents;
        wc.on("found-in-page", (_, result) => {
          if (result.finalUpdate) resolve(result.matches);
        });
      }),
  );
  const pageTop = () => page.locator("main").evaluate((el) => el.getBoundingClientRect().top);
  const beforeFind = await pageTop();
  await page.evaluate(() => {
    const observer = new MutationObserver(() => {
      const input = document.querySelector(".find-bar input");
      if (!input) return;
      observer.disconnect();
      input.dataset.focusedOnMount = String(document.activeElement === input);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  await cmd("find");
  const findInput = page.getByLabel("Find in page");
  await findInput.fill("reading");
  assert.equal(await findInput.getAttribute("data-focused-on-mount"), "true");
  assert.equal(await Promise.race([matches, delay(3500).then(() => -1)]), 1);
  await page.getByText("1 of 1", { exact: true }).waitFor();
  await findInput.evaluate((el) => el.setSelectionRange(1, 4));
  await cmd("find");
  await page.waitForFunction(() => {
    const el = document.querySelector(".find-bar input");
    return (
      el === document.activeElement &&
      el.selectionStart === 0 &&
      el.selectionEnd === el.value.length
    );
  });
  const toolbar = await page.locator("header").boundingBox();
  const finder = await page.getByRole("search", { name: "Page matches" }).boundingBox();
  if ((await page.locator("header").evaluate((el) => el.offsetWidth)) >= 1100) {
    assert.equal(await pageTop(), beforeFind);
    assert.ok(finder.y >= toolbar.y && finder.y + finder.height <= toolbar.y + toolbar.height);
    const menu = await page.getByRole("button", { name: "Browser menu" }).boundingBox();
    assert.ok(menu.x + menu.width <= finder.x);
  } else {
    assert.ok(finder.y >= toolbar.y + toolbar.height);
    assert.ok(finder.y + finder.height <= (await pageTop()));
  }
  const matchColour = await page
    .locator("#find-count")
    .evaluate((el) => getComputedStyle(el).color);
  await page.getByLabel("Find in page").fill("no-match-6825");
  await page.getByText("No matches", { exact: true }).waitFor();
  const previousMatch = page.getByRole("button", { name: "Previous match", exact: true });
  const nextMatch = page.getByRole("button", { name: "Next match", exact: true });
  assert.ok(await previousMatch.isDisabled());
  assert.ok(await nextMatch.isDisabled());
  assert.notEqual(
    await page.locator("#find-count").evaluate((el) => getComputedStyle(el).color),
    matchColour,
  );
  await page.getByLabel("Find in page").clear();
  const findStatus = page.getByRole("search", { name: "Page matches" }).getByRole("status");
  assert.equal(await findStatus.textContent(), "");
  assert.ok(await previousMatch.isDisabled());
  assert.ok(await nextMatch.isDisabled());
  await local.evaluate(() => document.body.append(" Bayside Bayside"));
  await findInput.fill("Bayside");
  await page.getByText("1 of 2", { exact: true }).waitFor();
  assert.ok(await previousMatch.isEnabled());
  assert.ok(await nextMatch.isEnabled());
  await findInput.press("Enter");
  await page.getByText("2 of 2", { exact: true }).waitFor();
  await findInput.press("Shift+Enter");
  await page.getByText("1 of 2", { exact: true }).waitFor();
  await page.getByLabel("Close find").click();
  await cmd("source");
  await page.waitForFunction(() =>
    document.querySelector(".tab[data-active=true]")?.textContent.includes("view-source:"),
  );
  const source = await app.evaluate(async ({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0].contentView.children.at(-1).webContents;
    const deadline = Date.now() + 5000;
    while (!wc.getURL().startsWith("view-source:") && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 50));
    return [wc.getURL(), await wc.executeJavaScript("document.body.innerText.slice(0,250)")];
  });
  assert.equal(source[0], `view-source:${url}`);
  assert.match(source[1], /<title>Local library<\/title>/);
  await cmd("close");
  console.log("PASS find in page and source tab");
  await menu("P", "Print…");
  await menu("Alt+I", "Developer Tools");
  // Native dialogs and detached windows stay disabled in smoke mode.
  await app.evaluate(async ({ BrowserWindow, WebContentsView }) => {
    const wc = BrowserWindow.getAllWindows()[0].contentView.children.at(-1).webContents;
    const pdf = await wc.printToPDF({});
    if (pdf.subarray(0, 5).toString() !== "%PDF-") throw Error("Expected PDF");
    const tools = new WebContentsView();
    wc.setDevToolsWebContents(tools.webContents);
    const opened = new Promise((resolve) => wc.once("devtools-opened", resolve));
    wc.toggleDevTools();
    try {
      await Promise.race([
        opened,
        new Promise((_, reject) => setTimeout(() => reject(Error("DevTools timeout")), 8000)),
      ]);
      if (wc.devToolsWebContents !== tools.webContents) throw Error("Unexpected DevTools view");
    } finally {
      wc.closeDevTools();
      tools.webContents.close();
    }
  });
  assert.equal(await visible(), false);
  console.log("PASS in-memory PDF and DevTools in an unattached view");
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]
      .contentView.children.at(-1)
      .webContents.forcefullyCrashRenderer(),
  );
  await page.getByText("This tab stopped responding").waitFor();
  await page.locator(".tab .lucide-triangle-alert").waitFor();
  await page.locator("main").getByText("Reload").click();
  await page.locator("main h1").waitFor({ state: "detached" });
  await page.locator(".tab :is(.site-icon, .lucide-earth)").waitFor();
  assert.equal(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]
        .contentView.children.at(-1)
        .webContents.executeJavaScript("document.title"),
    ),
    "Local library",
  );
  console.log("PASS crashed renderer, indicator and reload");
  await menu("D", "Bookmark This Page");
  await page.getByLabel("Bookmarks bar").waitFor();
  await cmd("bookmarks");
  const destination = page.getByLabel("Folder for Local library", { exact: true });
  await destination.fill("Discard");
  await page.getByRole("option", { name: "Create Discard", exact: true }).waitFor();
  await destination.press("Escape");
  assert.equal(await destination.inputValue(), "");
  assert.ok(await destination.evaluate((el) => el === document.activeElement));
  const moveTo = async (folder, label) => {
    await destination.fill(folder);
    await destination.press("Enter");
    await page
      .locator("article [role=status]")
      .filter({ hasText: `Moved Local library to ${label}.` })
      .waitFor();
    assert.equal(await destination.inputValue(), folder.trim());
    assert.ok(
      await destination.evaluate(
        (el) =>
          el.closest("[data-bookmark]").querySelector(":scope > .link") === document.activeElement,
      ),
    );
  };
  await moveTo("  Research  ", "Research");
  const folderMenu = page.getByRole("listbox", { name: "Bookmark folders" });
  await destination.fill("Res");
  await folderMenu.getByRole("option", { name: "Create Res", exact: true }).waitFor();
  await folderMenu.getByRole("option", { name: "Research", exact: true }).waitFor();
  await destination.press("ArrowDown");
  await destination.press("Enter");
  assert.equal(await destination.inputValue(), "Research");
  await destination.fill("Rese");
  await destination.fill("Research");
  await folderMenu.waitFor();
  assert.equal(await folderMenu.getByRole("option", { name: "Create Research" }).count(), 0);
  await destination.press("Escape");
  const chooseFolder = page.getByRole("button", {
    name: "Choose destination for Local library",
    exact: true,
  });
  await chooseFolder.click();
  await folderMenu.getByRole("option", { name: "Bookmarks bar", exact: true }).click();
  await folderMenu.waitFor({ state: "detached" });
  await page
    .locator("article [role=status]")
    .filter({ hasText: "Moved Local library to Bookmarks bar." })
    .waitFor();
  assert.equal(await destination.inputValue(), "");
  await moveTo("Bookmarks bar", "Bookmarks bar (folder)");
  await destination.press("ArrowDown");
  await folderMenu.getByRole("option", { name: "Bookmarks bar (folder)" }).waitFor();
  await destination.press("Escape");
  await folderMenu.waitFor({ state: "detached" });
  assert.equal(await destination.inputValue(), "Bookmarks bar");
  await moveTo("", "Bookmarks bar");
  await cmd("close");
  await tabCount(1);
  console.log("PASS bookmark folder cancellation, move confirmation and return to bar");
  await menu("T", "New Tab");
  await tabCount(2);
  // New Tab focuses the address bar on the next frame and can intercept an earlier key press.
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  assert.ok(await address.evaluate((input) => input === document.activeElement));
  const tabs = page.locator(".tab");
  const last = await tabs.last().getAttribute("data-tab");
  await tabs.evaluateAll(([first, second]) => {
    const dataTransfer = new DataTransfer();
    for (const [node, type] of [
      [second, "dragstart"],
      [first, "dragover"],
      [first, "drop"],
    ])
      node.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }));
  });
  await page.locator(`.tab:first-child[data-tab="${last}"]`).waitFor();
  await tabs.first().locator("button").first().press("Alt+ArrowDown");
  await page.locator(`.tab:last-child[data-tab="${last}"]`).waitFor();
  await menu("1", "Tab 1");
  await page.locator(".tab:first-child[data-active=true]").waitFor();
  await menu("9", "Last Tab");
  await page.locator(".tab:last-child[data-active=true]").waitFor();
  await menu("W", "Close Tab");
  await tabCount(1);
  console.log("PASS menu accelerators, tab drag events and keyboard reorder");
  await cmd("pin");
  await cmd("mute");
  await page.locator('[aria-label="Pinned"]').waitFor();
  await page.locator('[aria-label="Muted"]').waitFor();
  const pinned = page.locator('.rail .tab[data-pinned="true"]');
  assert.ok(await pinned.locator(".tab-select .truncate").isVisible());
  const mute = await pinned.locator(".tab-audio").boundingBox();
  assert.ok(mute && mute.width >= 24 && mute.height >= 24);
  await cmd("duplicate");
  await tabCount(2);
  await cmd("close");
  await tabCount(1);
  await cmd("reopen");
  await tabCount(2);
  const switcher = page.getByLabel("Workspace", { exact: true });
  const manage = async () => {
    await switcher.selectOption("manage");
    await page.locator(".workspace-dialog:modal").waitFor();
    assert.ok(await page.getByRole("dialog", { name: "Workspaces" }).isVisible());
  };
  const workspaceButton = (name) => page.getByRole("button", { name, exact: true });
  const workspaceName = page.getByLabel("Workspace name");
  const workspaceColour = page.getByLabel("Workspace colour");
  const backAtSwitcher = async () => {
    await page.locator(".workspace-dialog").waitFor({ state: "detached" });
    await page.waitForFunction(() => document.activeElement.matches(".workspaces select"));
  };
  await manage();
  assert.ok(await workspaceButton("Delete Personal").isDisabled());
  assert.ok(await workspaceButton("Delete Personal").getAttribute("aria-description"));
  await page.keyboard.press("Escape");
  await backAtSwitcher();
  await send("create", "Reading", "Blue");
  await page.locator('.workspaces[title="Reading"]').waitFor();
  await manage();
  await workspaceButton("Rename Reading").press("Enter");
  assert.ok(await workspaceName.evaluate((el) => document.activeElement === el));
  await workspaceName.fill("   ");
  assert.ok(await workspaceButton("Save").isDisabled());
  await workspaceName.fill("Discard");
  await workspaceName.press("Escape");
  await backAtSwitcher();
  await manage();
  await workspaceButton("Rename Reading").click();
  await workspaceName.fill(" Study ");
  await workspaceName.press("Enter");
  await page.locator('.workspaces[title="Study"]').waitFor();
  await manage();
  await workspaceButton("Change colour Study").click();
  await workspaceColour.selectOption("Iris");
  await workspaceButton("Save").click();
  await page.locator('.shell[data-colour="Iris"]').waitFor();
  await switcher.selectOption({ label: "Personal" });
  await tabCount(2);
  await send("create", "Scratch", "Gold");
  await page.locator('.workspaces[title="Scratch"]').waitFor();
  const scratch = await page.locator(".tab").getAttribute("data-tab");
  for (const answer of ["Cancel", "Escape", "Delete"]) {
    await manage();
    await workspaceButton("Delete Scratch").click();
    await page.getByText("All tabs will move to “Personal”.").waitFor();
    if (answer === "Escape") await page.keyboard.press("Escape");
    else await workspaceButton(answer).click();
    await backAtSwitcher();
  }
  await page.locator('.workspaces[title="Personal"]').waitFor();
  await tabCount(3);
  await page.locator(`.tab:last-child[data-tab="${scratch}"][data-active=true]`).waitFor();
  console.log("PASS workspace rename, colour, cancel, Escape and moving tabs on delete");
  console.log("PASS bookmark, duplicate, close, reopen, switch workspaces");
  await menu("Y", "History");
  await page.locator("article .link").first().waitFor();
  await page.getByLabel("Search history").fill("libr");
  assert.ok(
    await page
      .getByLabel("Search history")
      .evaluate(
        (input) =>
          getComputedStyle(input).outlineStyle === "none" &&
          getComputedStyle(input.parentElement).outlineStyle === "solid",
      ),
  );
  await page.waitForFunction(() =>
    document.querySelector("article .link")?.textContent.includes("Local library"),
  );
  await page
    .locator("article .link mark")
    .filter({ hasText: /^libr$/i })
    .first()
    .waitFor();
  await menu(",", "Settings…");
  await page.getByText(folder, { exact: true }).waitFor();
  const settingsSearch = page.getByRole("searchbox", { name: "Search settings" });
  await settingsSearch.fill("privacy");
  await settingsSearch.blur();
  await cmd("find");
  await page.waitForFunction(() => {
    const el = document.activeElement;
    return (
      el?.getAttribute("aria-label") === "Search settings" &&
      el.value === "privacy" &&
      el.selectionStart === 0 &&
      el.selectionEnd === el.value.length
    );
  });
  assert.equal(await page.locator(".find-bar").count(), 0);
  for (const [term, category] of [
    ["agent", "Agents"],
    ["agent icon", "Appearance"],
  ]) {
    await settingsSearch.fill(term);
    const first = page.locator(".settings-links button").first();
    assert.equal(await settingsSearch.getAttribute("aria-description"), `Enter opens ${category}`);
    assert.ok(await first.locator("kbd").isVisible());
    assert.equal(await page.locator(".settings-links [aria-current]").count(), 0);
    await settingsSearch.press("Enter");
    assert.equal(await page.locator(".settings-links [aria-current]").innerText(), category);
  }
  for (const term of ["Color mode", "Browser color mode"]) {
    await settingsSearch.fill(term);
    await settingsSearch.press("Enter");
    const color = page.getByRole("combobox", { name: "Browser color mode", exact: true });
    assert.ok(await color.evaluate((el) => el === document.activeElement), term);
  }
  for (const term of ["adblock", "Ad blocker", "ad blocking"]) {
    await settingsSearch.fill(term);
    await settingsSearch.press("Enter");
    const blocking = page.getByRole("checkbox", { name: "Block ads and trackers" });
    assert.ok(await blocking.evaluate((el) => el === document.activeElement), term);
  }
  for (const term of ["startup", "restore", "Restore windows and tabs", "Open a new tab"]) {
    await settingsSearch.fill(term);
    await settingsSearch.press("Enter");
    const startup = page.getByRole("combobox", { name: "On startup", exact: true });
    assert.ok(await startup.evaluate((el) => el === document.activeElement), term);
  }
  for (const term of ["On startup", "Search engine", "Tabs", "Agent notifications"]) {
    await settingsSearch.fill(term);
    await settingsSearch.press("Enter");
    const match = page.getByRole("combobox", { name: term, exact: true });
    assert.ok(await match.evaluate((el) => el === document.activeElement), term);
  }
  for (const [term, name] of [
    ["Downloads folder", "Change…"],
    ["Clear browsing data", "Clear browsing data…"],
    ["Choose profile folder", "Choose profile folder…"],
    ["Workspace", "Workspace ·"],
    ["Browser defaults", "Browser defaults"],
  ]) {
    await settingsSearch.fill(term);
    await settingsSearch.press("Enter");
    const focused = page.locator(".settings-content button:focus");
    assert.ok((await focused.innerText()).startsWith(name), term);
    if (term === "Workspace" || term === "Browser defaults")
      assert.equal(await focused.getAttribute("aria-pressed"), "true");
  }
  for (const term of ["Community gallery", "Sync between devices"]) {
    await settingsSearch.fill(term);
    await settingsSearch.press("Enter");
    const heading = page.getByRole("heading", { name: term, exact: true });
    assert.ok(await heading.evaluate((el) => el === document.activeElement), term);
    await heading.press("Tab");
    assert.ok(
      await heading.evaluate((el) => {
        const next = document.activeElement;
        return (
          el.closest("details").contains(next) &&
          !!(el.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING)
        );
      }),
      term,
    );
  }
  for (const term of ["Pinned toolbar buttons", "Sidebar shortcuts", "Sidebar sections"]) {
    await settingsSearch.fill(term);
    await settingsSearch.press("Enter");
    const order = page
      .locator(".look-order[open]")
      .filter({ has: page.getByText(term, { exact: true }) });
    const first = order.getByRole("checkbox").first();
    assert.ok(await first.evaluate((el) => el === document.activeElement), term);
  }
  await settingsSearch.fill("reduce motion");
  await settingsSearch.press("Enter");
  const reduceMotion = page.getByRole("checkbox", { name: "Reduce motion" });
  assert.ok(await reduceMotion.evaluate((el) => document.activeElement === el));
  assert.equal(await page.locator(".settings-links [aria-current]").innerText(), "Appearance");
  await settingsSearch.fill("browsing");
  await settingsSearch.press("Enter");
  assert.equal(await page.locator(".settings-links [aria-current]").innerText(), "Browsing");
  await cmd("checkUpdates");
  await checkUpdates();
  await importSection(page);
  await nativeAction("Change…", ["command", "directory"]);
  console.log("PASS custom download path and native folder and Finder requests");
  const permissions = page.locator('[data-setting="permissions"]');
  const resetPermission = permissions.getByRole("button", { name: "Reset", exact: true });
  await resetPermission.scrollIntoViewIfNeeded();
  await resetPermission.press("Enter");
  await permissions.getByText("No saved permissions.", { exact: false }).waitFor();
  assert.ok(
    await permissions.evaluate((section) => {
      const title = section.querySelector("h2");
      const box = title.getBoundingClientRect();
      return (
        document.activeElement === section &&
        section.matches(":focus-visible") &&
        parseFloat(getComputedStyle(title).borderInlineStartWidth) >= 2 &&
        title.contains(document.elementFromPoint(box.left + 10, box.top + box.height / 2))
      );
    }),
    "The last reset leaves a visible focus marker at Site permissions",
  );
  await page.getByRole("button", { name: "Reset", exact: true }).waitFor({ state: "detached" });
  await page.getByRole("combobox", { name: "Tabs", exact: true }).selectOption("horizontal");
  await page.locator(".horizontal").waitFor();
  const allTabs = page.getByRole("combobox", { name: "All tabs", exact: true });
  const settingsId = await allTabs.inputValue();
  const stripTabs = page.locator(".horizontal .tab");
  assert.equal(await allTabs.locator("option").count(), await stripTabs.count());
  assert.match(await allTabs.locator("option").first().innerText(), /Pinned/);
  await allTabs.selectOption({ index: 0 });
  await page.locator('.horizontal .tab[data-pinned="true"][data-active="true"]').first().waitFor();
  const pin = page.locator('.horizontal .tab[data-pinned="true"] .tab-select').first();
  const pinPadding = () => pin.evaluate((el) => getComputedStyle(el).paddingRight);
  const restingPadding = await pinPadding();
  await pin.focus();
  assert.equal(await pinPadding(), restingPadding, "Pinned tabs never need room for Close");
  await allTabs.selectOption(settingsId);
  await page.locator(`.horizontal .tab[data-tab="${settingsId}"][data-active="true"]`).waitFor();
  await page.waitForFunction(() => {
    const strip = document.querySelector(".horizontal .tabs");
    const bounds = strip.getBoundingClientRect();
    const active = strip.querySelector('[data-active="true"]').getBoundingClientRect();
    return active.left >= bounds.left && active.right <= bounds.right;
  });
  await page
    .getByRole("combobox", { name: "Browser color mode", exact: true })
    .selectOption("dark");
  await page.locator('[data-theme="dark"]').waitFor();
  await menu("K", "Command Palette…");
  const palette = page.locator(".palette");
  await palette.getByText("Tabs", { exact: true }).waitFor();
  await palette.getByText("Commands", { exact: true }).waitFor();
  await palette.getByText("⌘T", { exact: true }).waitFor();
  await palette.getByText("Switch to tab", { exact: true }).waitFor();
  assert.equal(await palette.locator(".action-hint").count(), 1);
  await address.fill("cobalt sunflower 9871");
  const fallback = palette.getByRole("option", { selected: true });
  await fallback.getByText(/Search with/).waitFor();
  assert.equal(
    await address.getAttribute("aria-activedescendant"),
    await fallback.getAttribute("id"),
  );
  await address.fill("https://unlisted.example/path");
  await fallback.getByText("Open address").waitFor();
  await address.clear();
  await palette.getByText("Commands", { exact: true }).waitFor();
  await address.press("PageDown");
  await address.press("PageDown");
  const results = palette.locator("#address-results");
  assert.ok(
    await results.evaluate((list) => {
      const row = list.querySelector('[aria-selected="true"]').getBoundingClientRect();
      const box = list.getBoundingClientRect();
      return list.scrollTop > 0 && row.top >= box.top && row.bottom <= box.bottom + 1;
    }),
  );
  await address.fill("new workspace");
  assert.equal(await results.evaluate((list) => list.scrollTop), 0);
  await palette.getByText("Run", { exact: true }).waitFor();
  await palette.getByText("New workspace", { exact: true }).waitFor();
  await address.press("Enter");
  await page.getByLabel("Workspace name").waitFor();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  console.log("PASS history, settings, horizontal strip and command palette");
  const existing = new Set(app.windows());
  await cmd("private");
  for (
    let i = 0;
    i < 100 && app.windows().filter((p) => p.url() === "browzer://chrome/").length < 2;
    i++
  )
    await delay(50);
  const privateChrome = app.windows().find((p) => p.url() === "browzer://chrome/" && p !== page);
  assert.ok(privateChrome);
  await privateChrome.getByText("Private window", { exact: true }).waitFor({ timeout: 5000 });
  const privateWindow = await app.browserWindow(privateChrome);
  const originalSize = await privateWindow.evaluate((w) => w.getContentSize());
  await privateWindow.evaluate((w) => w.setContentSize(760, 490));
  await privateChrome.evaluate(() => {
    window.browzer.send("adjustLayout", null, { tabs: "Right" });
    window.browzer.send("display", { appearance: { scale: 135 } });
  });
  await privateChrome.waitForFunction(() => {
    const shell = document.querySelector('.shell[data-side="Right"]');
    return (
      innerWidth === 760 &&
      shell?.style.getPropertyValue("--ui-scale") === "1.35" &&
      shell.querySelector('header[data-stacked="true"]')
    );
  });
  assert.ok(
    await privateChrome.locator("header").evaluate((header) => {
      const box = header.getBoundingClientRect();
      const field = header.querySelector(".address").getBoundingClientRect();
      const buttons = [...header.querySelectorAll(":scope > button")];
      const first = buttons[0].getBoundingClientRect();
      return (
        first.left >= 75 &&
        buttons.every((b) => Math.abs(b.getBoundingClientRect().top - first.top) < 2) &&
        field.bottom <= box.bottom &&
        Math.abs(field.left - box.left - (box.right - field.right)) < 2 &&
        document.querySelector(".rail").getBoundingClientRect().width <= innerWidth * 0.36 + 1
      );
    }),
    "Private navigation clears the window controls and keeps its address inside the toolbar",
  );
  await privateChrome.evaluate(() => {
    window.browzer.send("display", { appearance: { scale: 100 } });
    window.browzer.send("adjustLayout", null, { tabs: "Left" });
  });
  await privateWindow.evaluate((w, size) => w.setContentSize(...size), originalSize);
  const newTab = () => app.windows().find((p) => !existing.has(p) && p.url() === "browzer://new/");
  for (let i = 0; i < 100 && !newTab(); i++) await delay(50);
  assert.ok(newTab());
  assert.equal(await newTab().evaluate(() => navigator.userAgent), pageUserAgent);
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 2);
  assert.ok(
    await app.evaluate(({ webContents }) =>
      webContents
        .getAllWebContents()
        .some((w) => w.getURL() === "browzer://new/" && !w.session.isPersistent()),
    ),
  );
  assert.equal(await visible(), false);
  const privateTabs = privateChrome.locator(".tab");
  assert.equal(await privateTabs.count(), 1);
  assert.equal(
    await privateChrome
      .locator(".rail .sections")
      .getByRole("button", { name: "History", exact: true })
      .count(),
    0,
  );
  await privateChrome.locator(".start-links").getByRole("button", { name: "Settings" }).click();
  await privateChrome.getByRole("heading", { name: "Settings", exact: true }).waitFor();
  assert.equal(await privateTabs.count(), 1);
  for (const id of ["passwords", "memory", "import", "connections"]) {
    assert.equal(await privateChrome.locator(`[data-setting="${id}"]`).count(), 0, id);
  }
  assert.equal(await privateChrome.getByLabel("My filter rules").count(), 0);
  for (const term of ["On startup", "startup", "restore"]) {
    await privateChrome.getByRole("searchbox", { name: "Search settings" }).fill(term);
    await privateChrome.getByText("No matching settings.", { exact: true }).waitFor();
  }
  assert.equal(
    await privateChrome.getByRole("combobox", { name: "On startup", exact: true }).count(),
    0,
  );
  console.log("PASS private session and multiple hidden windows");
  const db = new DatabaseSync(join(dir, "browser.sqlite"), { readOnly: true });
  const saved = JSON.parse(db.prepare("SELECT value FROM kv WHERE key='session'").get().value);
  db.close();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].spaces.length, 2);
  assert.equal(saved[0].spaces[0].tabs[0].pinned, true);
  assert.equal(saved[0].spaces[0].tabs[0].muted, true);
  assert.ok(
    saved[0].spaces[0].tabs.some(
      (t) => t.id === saved[0].spaces[0].active && t.url === "browzer://settings/",
    ),
  );
  console.log("PASS session checkpoint excludes private windows");
  await page.evaluate((url) => {
    location.href = url;
  }, url);
  await delay(150);
  assert.equal(page.url(), "browzer://chrome/");

  await exit();
  // Age two inactive tabs in the isolated checkpoint, with a pinned tab just as old.
  const checkpoint = new DatabaseSync(join(dir, "browser.sqlite"));
  const before = saved[0].spaces[0].tabs;
  const aged = before.filter((t) => !t.pinned && t.id !== saved[0].spaces[0].active).slice(0, 2);
  assert.equal(aged.length, 2);
  for (const tab of [before[0], ...aged]) tab.lastSelected = Date.now() - 13 * 60 * 60 * 1000;
  checkpoint.prepare("UPDATE kv SET value=? WHERE key='session'").run(JSON.stringify(saved));
  checkpoint.close();
  const restored = await launch();
  await restored.getByRole("heading", { name: "Settings" }).waitFor();
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 1);
  const stale = restored.locator(".tidy ~ .tab");
  const ids = (tabs) => tabs.evaluateAll((rows) => rows.map((t) => t.dataset.tab));
  assert.deepEqual(
    await ids(stale),
    aged.map((t) => t.id),
  );
  await restored.locator(".tidy").getByText("Idle for 12h+").waitFor();
  await restored.getByRole("button", { name: "Close 2 older tabs", exact: true }).click();
  await restored.getByText("Closed 2 tabs ·").waitFor();
  assert.deepEqual(
    await ids(restored.locator(".tab")),
    before.filter((t) => !aged.includes(t)).map((t) => t.id),
  );
  await restored.locator(".tidy").getByText("Undo").click();
  await restored.locator(".tidy").waitFor({ state: "detached" });
  console.log("PASS only stale tabs sink and close, Undo restores order");
  assert.deepEqual(
    await restored.locator(".tab").evaluateAll((tabs) => tabs.map((t) => t.dataset.tab)),
    saved[0].spaces[0].tabs.map((t) => t.id),
  );
  assert.ok(await restored.locator('.tab:first-child [aria-label="Muted"]').isVisible());
  assert.ok(await restored.locator('.tab:first-child [aria-label="Pinned"]').isVisible());
  console.log("PASS clean quit restores regular tabs, order, pin, mute and active page");
  await restored.getByLabel("Workspace", { exact: true }).selectOption({ label: "Study" });
  await restored.locator(`[data-tab="${saved[0].spaces[1].active}"]`).waitFor();
  await restored.locator('.shell[data-colour="Iris"]').waitFor();
  await menu("T", "New Tab");
  await restored.locator(".tab:nth-child(2)[data-active=true]").waitFor();
  assert.equal(await restored.locator(".hints").count(), 0);
  const added = await restored.locator(".tab:last-child").getAttribute("data-tab");
  await exit(true);
  const recovered = await external(socketPath, launch);
  await recovered.evaluate(() => window.browzer.send("command", "close"));
  await recovered.locator(`[data-tab="${added}"][data-active=true]`).waitFor();
  assert.equal(
    await recovered.getByLabel("Workspace", { exact: true }).inputValue(),
    saved[0].spaces[1].id,
  );
  console.log("PASS SIGKILL restores newly added tab and active workspace");
} finally {
  try {
    await exit();
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
