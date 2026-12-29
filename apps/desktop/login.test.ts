import { expect, test } from "bun:test";

const rules = () => import("./login");
const origin = "https://shop.example";
const pageUrl = "https://SHOP.example:443/account/sign-in?next=cart";
const owner = {
  privateMode: false,
  kind: "owner",
  isMainFrame: true,
  pageUrl,
  frameOrigin: origin,
} as const;

test("only a regular owner's top-level tab can use logins", async () => {
  const { loginOrigin } = await rules();
  expect(loginOrigin(owner)).toBe(origin);
  expect(loginOrigin({ ...owner, privateMode: true })).toBeUndefined();
  expect(loginOrigin({ ...owner, kind: "agent" })).toBeUndefined();
  expect(loginOrigin({ ...owner, kind: "takeover" })).toBeUndefined();
  expect(loginOrigin({ ...owner, isMainFrame: false })).toBeUndefined();
});

test("page and frame must share an exact, non-opaque HTTPS origin", async () => {
  const { loginOrigin } = await rules();
  const port = "https://shop.example:8443";
  expect(loginOrigin({ ...owner, pageUrl: `${port}/login`, frameOrigin: port })).toBe(port);
  for (const frameOrigin of ["null", "https://id.shop.example", port, "http://shop.example"]) {
    expect(loginOrigin({ ...owner, frameOrigin })).toBeUndefined();
  }
  for (const pageUrl of ["about:blank", "data:text/html,login", "https://ada@shop.example/"]) {
    expect(loginOrigin({ ...owner, pageUrl })).toBeUndefined();
  }
  const http = "http://shop.example";
  expect(loginOrigin({ ...owner, pageUrl: `${http}/login`, frameOrigin: http })).toBeUndefined();
});

test("relative and absolute destinations resolve to the same origin or are refused", async () => {
  const { loginOrigin } = await rules();
  for (const destination of ["../session", "/login", "https://SHOP.example:443/session"]) {
    expect(loginOrigin({ ...owner, destination })).toBe(origin);
  }
  for (const destination of [
    "//id.shop.example/session",
    "https://shop.example:8443/session",
    "http://shop.example/login",
    "data:text/plain,login",
    "https://[",
  ]) {
    expect(loginOrigin({ ...owner, destination })).toBeUndefined();
  }
});

test("URL parsing accepts padded same-origin destinations but never credentials or other hosts", async () => {
  const { loginOrigin } = await rules();
  const check = (destination: string) => loginOrigin({ ...owner, destination });
  for (const padding of ["", "  ", "\t\r\n"]) {
    expect(check(`${padding}${origin}/login${padding}`)).toBe(origin);
    expect(check(`${padding}https://user:pw@shop.example/login${padding}`)).toBeUndefined();
    expect(check(`${padding}https://id.shop.example/login${padding}`)).toBeUndefined();
  }
});

const email = { type: "email", autocomplete: "", visible: true, editable: true, ownerEdited: true };
const text = { ...email, type: "text" };
const password = { ...email, type: "password", autocomplete: "current-password" };
const form = { method: "post", target: "", action: "/session", fields: [email, password] };
const pair = { username: 0, password: 1 };

test("capture identifies email, explicit username and single preceding text by field index", async () => {
  const { loginFields } = await rules();
  expect(loginFields(pageUrl, form, "capture")).toStrictEqual(pair);
  const username = { ...text, autocomplete: "username" };
  const fields = [{ ...text, type: "hidden", visible: false }, username, password];
  expect(loginFields(pageUrl, { ...form, fields }, "capture")).toStrictEqual({
    username: 1,
    password: 2,
  });
  const plain = [text, { ...password, autocomplete: "" }];
  expect(loginFields(pageUrl, { ...form, fields: plain }, "capture")).toStrictEqual(pair);
});

test("a username needs one visible editable email or text candidate before the password", async () => {
  const { loginFields } = await rules();
  const capture = (fields: typeof form.fields) =>
    loginFields(pageUrl, { ...form, fields }, "capture");
  expect(capture([{ ...text, visible: false }, email, password])).toStrictEqual({
    username: 1,
    password: 2,
  });
  expect(capture([password])).toBeUndefined();
  expect(capture([password, text])).toBeUndefined();
  expect(capture([{ ...email, editable: false }, password])).toBeUndefined();
  expect(capture([text, { ...text }, password])).toBeUndefined();
  expect(capture([email, { ...email }, password])).toBeUndefined();
  expect(capture([text, email, password])).toBeUndefined();
});

test("registration and password changes are excluded even with a hidden second password", async () => {
  const { loginFields } = await rules();
  const next = { ...password, autocomplete: "new-password" };
  for (const mode of ["capture", "fill"] as const) {
    expect(loginFields(pageUrl, form, mode)).toStrictEqual(pair);
    for (const fields of [
      [email, next],
      [email, password, { ...password }],
      [email, password, { ...password, visible: false }],
    ]) {
      expect(loginFields(pageUrl, { ...form, fields }, mode)).toBeUndefined();
    }
  }
});

test("both capture and fill require a visible editable password", async () => {
  const { loginFields } = await rules();
  // The preload reports disabled and read-only controls as editable: false.
  for (const mode of ["capture", "fill"] as const) {
    expect(loginFields(pageUrl, form, mode)).toStrictEqual(pair);
    for (const field of [
      { ...password, visible: false },
      { ...password, editable: false },
    ]) {
      expect(loginFields(pageUrl, { ...form, fields: [email, field] }, mode)).toBeUndefined();
    }
  }
});

test("capture requires a genuine password edit while fill can start with untouched fields", async () => {
  const { loginFields } = await rules();
  const untouched = { ...password, ownerEdited: false };
  expect(loginFields(pageUrl, form, "capture")).toStrictEqual(pair);
  const savedEmail = { ...form, fields: [{ ...email, ownerEdited: false }, password] };
  expect(loginFields(pageUrl, savedEmail, "capture")).toStrictEqual(pair);
  const editedEmail = { ...form, fields: [email, untouched] };
  expect(loginFields(pageUrl, editedEmail, "capture")).toBeUndefined();
  const blank = { ...form, fields: [{ ...email, ownerEdited: false }, untouched] };
  expect(loginFields(pageUrl, blank, "fill")).toStrictEqual(pair);
});

test("only same-tab POST forms with same-origin actions and submitter overrides qualify", async () => {
  const { loginFields } = await rules();
  const valid = { ...form, target: "_self", formAction: "../session/confirm" };
  for (const mode of ["capture", "fill", "generate"] as const) {
    const fields =
      mode === "generate" ? [email, { ...password, autocomplete: "new-password" }] : form.fields;
    expect(loginFields(pageUrl, { ...valid, fields }, mode)).toEqual(pair);
    for (const change of [
      { method: "get" },
      { target: "_blank" },
      { target: "results" },
      { action: "https://id.shop.example/session" },
      { formAction: "//id.shop.example/session" },
    ]) {
      expect(loginFields(pageUrl, { ...form, fields, ...change }, mode)).toBeUndefined();
    }
  }
});

test("only text and email fields can supply the username and a password must be present", async () => {
  const { loginFields } = await rules();
  const identify = (type: string) =>
    loginFields(pageUrl, { ...form, fields: [{ ...email, type }, password] }, "capture");
  expect(identify("email")).toStrictEqual(pair);
  expect(identify("text")).toStrictEqual(pair);
  for (const type of ["number", "search", "tel", "url"]) {
    expect(identify(type)).toBeUndefined();
  }
  expect(loginFields(pageUrl, { ...form, fields: [email] }, "capture")).toBeUndefined();
});

test("the same relative login action requires an HTTPS page for capture and fill", async () => {
  const { loginFields } = await rules();
  for (const mode of ["capture", "fill"] as const) {
    expect(loginFields("https://shop.example/login", form, mode)).toStrictEqual(pair);
    expect(loginFields("http://shop.example/login", form, mode)).toBeUndefined();
  }
});

test("method and target ignore case and autocomplete uses case-insensitive whitespace tokens", async () => {
  const { loginFields } = await rules();
  const upper = { ...form, method: "POST", target: "_SELF" };
  const identify = (autocomplete: string) =>
    loginFields(pageUrl, { ...upper, fields: [email, { ...password, autocomplete }] }, "capture");
  expect(identify("  section-a Current-Password  ")).toStrictEqual(pair);
  for (const token of [
    "New-Password",
    " new-password ",
    "section-a new-password",
    "\tNEW-PASSWORD\n",
  ]) {
    expect(identify(token)).toBeUndefined();
  }
  expect(loginFields(pageUrl, { ...upper, method: "GET" }, "capture")).toBeUndefined();
  expect(loginFields(pageUrl, { ...upper, target: "_BLANK" }, "capture")).toBeUndefined();
});

const binding = {
  windowId: 7,
  tabId: "ba6e502c-f980-4021-b450-7a382d95e9b9",
  origin,
  generation: 3,
};
const otherTab = { ...binding, tabId: "a4fefb30-4850-4356-96b5-72cdad89d1c1" };
const login = { origin, username: "ada@example.test", password: "fake-moon" };
const start = 1_800_000_000_000;

test("a matching binding releases the pending item exactly once", async () => {
  const { pendingLogins } = await rules();
  const store = pendingLogins(() => start);
  const id = store.put(binding, login);
  expect(store.take(id, { ...binding })).toStrictEqual(login);
  expect(store.take(id, binding)).toBeUndefined();
});

test("foreign bindings and invented ids return nothing and leave the real offer usable", async () => {
  const { pendingLogins } = await rules();
  const store = pendingLogins(() => start);
  const id = store.put(binding, login);
  expect(store.take(crypto.randomUUID(), binding)).toBeUndefined();
  for (const wrong of [
    otherTab,
    { ...binding, windowId: 8 },
    { ...binding, origin: "https://id.shop.example" },
    { ...binding, generation: 4 },
  ]) {
    expect(store.take(id, wrong)).toBeUndefined();
  }
  expect(store.take(id, binding)).toStrictEqual(login);
});

test("pending items expire at 30 seconds and failed takes do not extend the deadline", async () => {
  const { pendingLogins } = await rules();
  let now = start;
  const store = pendingLogins(() => now);
  const first = store.put(binding, login);
  const second = store.put(otherTab, login);
  const thirdTab = { ...binding, tabId: crypto.randomUUID() };
  const third = store.put(thirdTab, login);
  now += 29_999;
  expect(store.take(first, binding)).toStrictEqual(login);
  expect(store.take(second, binding)).toBeUndefined();
  now += 1;
  expect(store.take(third, thirdTab)).toBeUndefined();
  expect(store.take(second, otherTab)).toBeUndefined();
});

test("same-tab replacement drops the old id even across generations", async () => {
  const { pendingLogins } = await rules();
  const store = pendingLogins(() => start);
  const old = store.put(binding, login);
  const newer = { ...binding, generation: 4 };
  const updated = { ...login, password: "fake-sun" };
  const id = store.put(newer, updated);
  expect(store.take(old, binding)).toBeUndefined();
  expect(store.take(id, newer)).toStrictEqual(updated);
});

test("discard clears only that window and tab, independent of navigation generation", async () => {
  const { pendingLogins } = await rules();
  const store = pendingLogins(() => start);
  const otherWindow = { ...binding, windowId: 8 };
  const id = store.put(binding, login);
  const next = store.put(otherTab, login);
  const aside = store.put(otherWindow, login);
  store.discard({ windowId: binding.windowId, tabId: binding.tabId });
  expect(store.take(id, binding)).toBeUndefined();
  expect(store.take(next, otherTab)).toStrictEqual(login);
  expect(store.take(aside, otherWindow)).toStrictEqual(login);
});

test("identical tab and time still give fresh opaque ids for single-use fill tokens", async () => {
  const { pendingLogins } = await rules();
  const store = pendingLogins(() => start);
  const token = "fake-form-token";
  const old = store.put(binding, token);
  const id = store.put(binding, token);
  const independent = pendingLogins(() => start).put(binding, token);
  expect(new Set([old, id, independent]).size).toBe(3);
  for (const value of [old, id, independent]) {
    expect(value).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i);
    expect(value).not.toContain(binding.tabId);
    expect(value).not.toContain(String(start));
  }
  expect(store.take(old, binding)).toBeUndefined();
  expect(store.take(id, binding)).toBe(token);
  expect(store.take(id, binding)).toBeUndefined();
});

test("generation targets only a new password or pair, skipping current passwords and codes", async () => {
  const { loginFields } = await rules();
  const next = { ...password, autocomplete: "section-signup NEW-password" };
  const blank = { ...password, autocomplete: "" };
  const code = { ...password, autocomplete: "one-time-code" };
  const generate = (...fields: typeof form.fields) =>
    loginFields(pageUrl, { ...form, fields }, "generate");
  expect(generate(email, next)).toEqual({ username: 0, password: 1 });
  expect(generate(email, blank, blank)).toEqual({ username: 0, password: 1, confirm: 2 });
  const change = generate(text, email, password, next, next);
  expect(change).toEqual({ username: 1, password: 3, confirm: 4 });
  expect(generate(blank, next)?.password).toBe(1);
  for (const fields of [
    [email, password],
    [email, blank],
    [text, code],
    [blank, code],
    [{ ...text, type: "search" }],
    [next, next, next],
    [{ ...next, visible: false }],
    [next, { ...blank, editable: false }],
  ])
    expect(generate(...fields)).toBeUndefined();
});

test("generation draws uniformly over 64 characters, retries missing classes and honors limits", async () => {
  const { character, strongPassword, limit } = await import("./strong-password");
  const all = Array.from({ length: 256 }, (_, i) => character(i));
  expect(new Set(all).size).toBe(64);
  for (const c of new Set(all)) expect(all.filter((x) => x === c)).toHaveLength(4);
  const bound = (maxLength = -1, pattern = "", rules = "") =>
    limit({ maxLength, pattern, getAttribute: () => rules });
  expect([bound(), bound(16), bound(-1, "^.{8,14}$"), bound(18, "", "maxlength: 12;")]).toEqual([
    20, 16, 14, 12,
  ]);
  for (const n of [3, 11, 21, 12.5]) expect(strongPassword(n)).toBeUndefined();
  for (const n of [12, 16, 20]) {
    const value = strongPassword(n);
    expect(value).toHaveLength(n);
    for (const pattern of [/[A-Z]/, /[a-z]/, /[0-9]/, /[!@]/]) expect(value).toMatch(pattern);
  }
});

test("only one explicit usable code field on an eligible form, never a login credential", async () => {
  const { loginFields } = await rules();
  const otp = { ...password, autocomplete: "section-login ONE-TIME-CODE" };
  const match = (...fields: typeof form.fields) =>
    loginFields(pageUrl, { ...form, fields }, "code");
  expect(match(text, otp)).toEqual({ password: 1 });
  for (const field of [
    password,
    { ...text, type: "number" },
    { ...otp, type: "email" },
    { ...otp, visible: false },
    { ...otp, editable: false },
  ])
    expect(match(field)).toBeUndefined();
  expect(match(otp, otp)).toBeUndefined();
  expect(
    loginFields(pageUrl, { ...form, fields: [otp], action: "https://other.test" }, "code"),
  ).toBeUndefined();
  for (const mode of ["fill", "capture"] as const)
    expect(loginFields(pageUrl, { ...form, fields: [email, otp] }, mode)).toBeUndefined();
});
