import { afterEach, expect, test } from "bun:test";
import { DatabaseSync } from "node:sqlite";
import { answerLogin, offerLogin, type PendingLogin, pendingLogins } from "./login";
import { importPasswords, parsePasswordCsv } from "./password-csv";
import { openVault, type VaultCrypto } from "./vault";

const login = { origin: "https://shop.example", username: "Emi-user", password: "fake-horse" };
const other = { origin: "https://mail.example", username: "sam", password: 'fake, "moon"\n2' };
const flip = (value: string | Buffer) => Buffer.from(Buffer.from(value).map((b) => b ^ 0xa5));
const sensitive = new Error(`${login.username} ${login.password}`);
let db: DatabaseSync | undefined;
afterEach(() => {
  db?.close();
  db = undefined;
});

async function fixture(options: { canAuth?: () => boolean } = {}) {
  const { passwordsHandler } = await import("./passwords");
  const calls: string[] = [];
  const reasons: string[] = [];
  const files: string[] = [];
  const state = {
    fillTouchID: false,
    auth: true as boolean | "throw",
    picked: undefined as string | undefined,
    save: true as boolean | "throw",
    available: true,
    broken: undefined as string | undefined,
    unreadable: new Set<string>(),
  };
  const encryption: VaultCrypto = {
    isAsyncEncryptionAvailable: async () => state.available,
    async encryptStringAsync(text) {
      if (text === state.broken) throw sensitive;
      return flip(text);
    },
    async decryptStringAsync(bytes) {
      calls.push("decrypt");
      const result = flip(bytes).toString();
      if (state.unreadable.has(result)) throw sensitive;
      return { result, shouldReEncrypt: false };
    },
  };
  db = new DatabaseSync(":memory:");
  const vault = openVault(db, encryption, () => 1000);
  const { id } = await vault.save(login);
  const handle = passwordsHandler({
    ...options,
    store: state,
    vault: {
      ...vault,
      list(...args: Parameters<typeof vault.list>) {
        calls.push("list");
        return vault.list(...args);
      },
      password(key: string) {
        calls.push("password");
        return vault.password(key);
      },
      update(key: string, password: string) {
        calls.push("update");
        return vault.update(key, password);
      },
    },
    async auth(reason: string) {
      calls.push("auth");
      reasons.push(reason);
      if (state.auth === "throw") throw sensitive;
      await Promise.resolve();
      if (state.auth) calls.push("approved");
      return state.auth;
    },
    async pickCsv() {
      calls.push("pick");
      return state.picked;
    },
    async saveCsv(text: string) {
      calls.push("save");
      files.push(text);
      if (state.save === "throw") throw sensitive;
      return state.save;
    },
  });
  function checked() {
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatch(/\S/);
    expect(calls.slice(0, 2)).toEqual(["auth", "approved"]);
  }
  return { vault, handle, state, calls, reasons, files, id, checked, encryption };
}

test("invalid requests are refused without prompting, opening files or changing logins", async () => {
  const { handle, calls, vault, id } = await fixture();
  for (const request of [
    null,
    { op: "extra", ...login },
    { op: "list-notes", body: "no" },
    { op: "save-note", title: "Test", body: 42 },
    { op: "open-note", id: "invalid" },
    { op: "delete-note", id: "invalid" },
    { op: "list", q: 42 },
    { op: "reveal" },
    { op: "update", id, password: 123 },
    { op: "remove", id, password: login.password },
    { op: "import", path: login.username },
    { op: "export", path: login.password },
  ]) {
    expect(await handle(request)).toStrictEqual({ error: "invalid_request" });
  }
  expect(calls).toEqual([]);
  expect(await vault.password(id)).toBe(login.password);
});

for (const op of ["reveal", "update", "export"]) {
  test(`${op} refuses failed or throwing owner checks before accessing secrets`, async () => {
    const { handle, id, state, calls, reasons, vault } = await fixture();
    const request = op === "export" ? { op } : { op, id };
    for (const refusal of [false, "throw"] as const) {
      state.auth = refusal;
      const input = op === "update" ? { op, id, password: other.password } : request;
      expect(await handle(input)).toStrictEqual({ error: "auth_required" });
      expect(calls.splice(0)).toEqual(["auth"]);
      expect(reasons.shift()).toMatch(/\S/);
    }
    expect(await vault.password(id)).toBe(login.password);
  });
}

test("reveal returns the exact saved password after one owner check", async () => {
  const { handle, id, checked } = await fixture();
  expect(await handle({ op: "reveal", id })).toStrictEqual({ password: login.password });
  checked();
});

for (const op of ["reveal", "update", "export"]) {
  test(`${op} reports an unavailable owner check without prompting or accessing passwords`, async () => {
    const { handle, id, calls, state, vault } = await fixture({ canAuth: () => false });
    state.auth = false;
    const input =
      op === "export"
        ? { op }
        : op === "update"
          ? { op, id, password: other.password }
          : { op, id };
    const reply = await handle(input);
    expect({ reply, calls }).toStrictEqual({ reply: { error: "auth_unavailable" }, calls: [] });
    expect(await vault.password(id)).toBe(login.password);
  });
}

test("an available owner check allows Reveal only after approval", async () => {
  const { handle, id, checked } = await fixture({ canAuth: () => true });
  expect(await handle({ op: "reveal", id })).toStrictEqual({ password: login.password });
  checked();
});

test("a declined available prompt still reports auth_required", async () => {
  const { handle, id, calls, state } = await fixture({ canAuth: () => true });
  state.auth = false;
  expect(await handle({ op: "reveal", id })).toStrictEqual({ error: "auth_required" });
  expect(calls).toEqual(["auth"]);
});

test("Settings lists never-save sites without decrypting or prompting and still protects Reveal", async () => {
  const { handle, vault, id, calls, reasons } = await fixture();
  await vault.setNeverSave(login.origin, true);
  await vault.setNeverSave(other.origin, true);
  const sites = await handle({ op: "never-saved" });
  expect(sites).toStrictEqual({ origins: [other.origin, login.origin] });
  expect(JSON.stringify(sites)).not.toMatch(/Emi-user|fake-horse/);
  expect(calls).toEqual([]);
  expect(await handle({ op: "list" })).toStrictEqual({
    entries: [{ id, origin: login.origin, username: login.username, modifiedAt: 1000 }],
  });
  expect(reasons).toEqual([]);
  expect(await handle({ op: "reveal", id })).toStrictEqual({ password: login.password });
  expect(reasons).toHaveLength(1);
});

test("allow-saving reverses Never for one site and restores Save offers without changing logins", async () => {
  const { handle, vault, id, reasons } = await fixture();
  const { origin } = login;
  const binding = { windowId: 7, tabId: crypto.randomUUID(), origin, generation: 3 };
  const pending = pendingLogins<PendingLogin>(() => 1000);
  const deps = { vault, pending, auth: async () => false };
  const submit = () =>
    offerLogin(deps, binding, { username: other.username, password: other.password });
  const initial = await submit();
  if (!initial) throw new Error("Missing initial Save offer");
  expect(await answerLogin(deps, initial.id, binding, "never")).toStrictEqual({ ok: true });
  await vault.setNeverSave(other.origin, true);
  expect(await submit()).toBeUndefined();

  expect(await handle({ op: "allow-saving", origin })).toStrictEqual({ ok: true });
  expect(await handle({ op: "never-saved" })).toStrictEqual({ origins: [other.origin] });
  expect(await submit()).toStrictEqual({
    id: expect.any(String),
    origin,
    username: other.username,
    op: "save",
  });
  expect(reasons).toEqual([]);
  expect(await vault.list()).toHaveLength(1);
  expect(await vault.password(id)).toBe(login.password);
});

test("allow-saving for an unlisted origin succeeds without changing a different port", async () => {
  const { handle, vault, calls } = await fixture();
  const port = `${login.origin}:8443`;
  await vault.setNeverSave(port, true);
  expect(await handle({ op: "allow-saving", origin: login.origin })).toStrictEqual({ ok: true });
  expect(await handle({ op: "never-saved" })).toStrictEqual({ origins: [port] });
  expect(await handle({ op: "allow-saving", origin: port })).toStrictEqual({ ok: true });
  expect(await handle({ op: "never-saved" })).toStrictEqual({ origins: [] });
  expect(calls).toEqual([]);
});

test("allow-saving requires a canonical HTTPS origin and refuses malformed requests unchanged", async () => {
  const { handle, vault, calls } = await fixture();
  await vault.setNeverSave(login.origin, true);
  const op = "allow-saving";
  for (const origin of [
    "http://shop.example",
    "https://Emi-user:fake-horse@shop.example",
    "https://SHOP.example",
    "https://shop.example:443",
    "https://shop.example/",
    "https://shop.example/login",
    "https://shop.example?account=Emi-user",
    "https://shop.example#account",
    "not a site",
    123,
  ]) {
    expect(await handle({ op, origin })).toStrictEqual({ error: "invalid_request" });
    expect(await vault.neverSave(login.origin)).toBeTrue();
  }
  expect(await handle({ op, origin: login.origin })).toStrictEqual({ ok: true });
  expect(await vault.neverSave(login.origin)).toBeFalse();
  expect(calls).toEqual([]);
});

test("reveal reports an unavailable vault after approval", async () => {
  const { handle, id, state, checked } = await fixture();
  state.available = false;
  expect(await handle({ op: "reveal", id })).toStrictEqual({ error: "unavailable" });
  checked();
});

test("update replaces the saved password after one owner check", async () => {
  const { handle, id, vault, checked, calls } = await fixture();
  expect(await handle({ op: "update", id, password: other.password })).toStrictEqual({ ok: true });
  checked();
  expect(calls).toContain("update");
  expect(await vault.password(id)).toBe(other.password);
});

test("remove deletes only the chosen login without an owner check", async () => {
  const { handle, id, vault, reasons } = await fixture();
  const keep = await vault.save(other);
  expect(await handle({ op: "remove", id })).toStrictEqual({ ok: true });
  expect(reasons).toEqual([]);
  expect(await vault.password(id)).toBeUndefined();
  expect(await vault.password(keep.id)).toBe(other.password);
});

test("reveal, update and remove report a missing login", async () => {
  const { handle, vault, reasons } = await fixture();
  const id = crypto.randomUUID();
  for (const request of [
    { op: "reveal", id },
    { op: "update", id, password: login.password },
    { op: "remove", id },
  ]) {
    expect(await handle(request)).toStrictEqual({ error: "not_found" });
  }
  expect(reasons).toHaveLength(2);
  expect(await vault.list()).toHaveLength(1);
});

test("import reports counts and list filters only safe metadata without prompting", async () => {
  const { handle, state, vault, id, calls, reasons } = await fixture();
  state.picked = [
    "url,username,password",
    `${login.origin},${login.username},ignored`,
    `${other.origin},sam,fake-sun`,
    "http://mail.example,pat,skipped",
  ].join("\n");
  expect(await handle({ op: "import" })).toStrictEqual({ imported: 1, duplicates: 1, skipped: 1 });
  expect(calls[0]).toBe("pick");
  const [added] = await vault.list(other.origin);
  if (!added) throw new Error("Missing imported login");
  expect(await vault.password(added.id)).toBe("fake-sun");
  const shop = { id, origin: login.origin, username: login.username, modifiedAt: 1000 };
  const mail = { id: added.id, origin: other.origin, username: "sam", modifiedAt: 1000 };
  const all = await handle({ op: "list" });
  if (!("entries" in all) || !all.entries) throw new Error("Missing list");
  expect(all).toStrictEqual({ entries: all.entries[0]?.id === id ? [shop, mail] : [mail, shop] });
  expect(await handle({ op: "list", q: "HoP." })).toStrictEqual({ entries: [shop] });
  expect(await handle({ op: "list", q: "MI-u" })).toStrictEqual({ entries: [shop] });
  expect(await handle({ op: "list", q: "fake-sun" })).toStrictEqual({ entries: [] });
  expect(reasons).toEqual([]);
  expect(calls).not.toContain("password");
});

test("cancelled import leaves the vault alone", async () => {
  const { handle, calls, vault } = await fixture();
  expect(await handle({ op: "import" })).toStrictEqual({ cancelled: true });
  expect(calls).toEqual(["pick"]);
  expect(await vault.list()).toHaveLength(1);
});

test("malformed CSV returns a fixed error without exposing rows", async () => {
  const { handle, state, calls } = await fixture();
  state.picked = `url,username,password\n${login.origin},${login.username},"${login.password}`;
  expect(await handle({ op: "import" })).toStrictEqual({ error: "invalid_csv" });
  expect(calls).toEqual(["pick"]);
});

test("interrupted import reports only committed additions", async () => {
  const { handle, state, reasons, vault } = await fixture();
  state.picked = `url,username,password\n${other.origin},sam,fake-sun\n${login.origin},pat,broken`;
  state.broken = "broken";
  expect(await handle({ op: "import" })).toStrictEqual({
    code: "unavailable",
    stopped: true,
    imported: 1,
  });
  expect(reasons).toEqual([]);
  expect(await vault.list()).toHaveLength(2);
});

for (const [scenario, expected, saved] of [
  ["clean", { imported: 5, duplicates: 0, skipped: 0 }, ["ada", "bea", "cam", "dan", "eve"]],
  ["unreadable username", { imported: 4, duplicates: 0, skipped: 1 }, ["ada", "bea", "dan", "eve"]],
  ["encryption unavailable", { code: "unavailable", imported: 2, stopped: true }, ["ada", "bea"]],
] as const) {
  test(`five-row import reports what was saved with row three ${scenario}`, async () => {
    const { handle, state, vault, id } = await fixture();
    state.picked = [
      "url,username,password",
      "https://books.example,ada,fake-books",
      "https://mail.example,bea,fake-mail",
      `${login.origin},cam,fake-shop`,
      "https://news.example,dan,fake-news",
      "https://music.example,eve,fake-music",
    ].join("\n");
    // Only the third row shares an origin with the pre-existing login.
    if (scenario === "unreadable username") state.unreadable.add(login.username);
    if (scenario === "encryption unavailable") state.broken = "fake-shop";
    const reply = await handle({ op: "import" });
    state.unreadable.clear();
    const names = (await vault.list()).map((entry) => entry.username).sort();
    expect(await vault.password(id)).toBe(login.password);
    expect({ reply, names }).toStrictEqual({
      reply: expected,
      names: [login.username, ...saved].sort(),
    });
  });
}

for (const omitted of [0, 1, 2]) {
  test(`export writes only readable logins and reports the correct omission count (${omitted})`, async () => {
    const { handle, state, files, vault, checked, calls } = await fixture();
    const third = { origin: "https://books.example", username: "ada", password: "fake-books" };
    await vault.save(other);
    await vault.save(third);
    if (omitted >= 1) state.unreadable.add(other.username);
    if (omitted === 2) state.unreadable.add(login.username);
    const reply = await handle({ op: "export" });
    checked();
    expect(files).toHaveLength(1);
    const exported = parsePasswordCsv(files[0] ?? "").map(({ row, ...entry }) => entry);
    const expected = [other, login, third].slice(omitted);
    expect(exported).toHaveLength(expected.length);
    for (const entry of expected) expect(exported).toContainEqual(entry);
    // Count omissions without decrypting any login twice.
    expect(calls.filter((call) => call === "decrypt")).toHaveLength(3 + expected.length);
    if (omitted) expect(reply).toStrictEqual({ ok: true, omitted });
    else expect(reply).toStrictEqual({ ok: true });
  });
}

test("approved export saves every login once and re-imports exactly", async () => {
  const { handle, vault, checked, files, encryption } = await fixture();
  await vault.save(other);
  expect(await handle({ op: "export" })).toStrictEqual({ ok: true });
  checked();
  expect(files).toHaveLength(1);
  const copy = new DatabaseSync(":memory:");
  try {
    const restored = openVault(copy, encryption, () => 2000);
    expect(await importPasswords(restored, parsePasswordCsv(files[0] ?? ""))).toEqual({
      imported: 2,
      duplicates: 0,
      skipped: 0,
    });
    for (const expected of [login, other]) {
      const [entry] = await restored.list(expected.origin);
      expect(entry?.username).toBe(expected.username);
      expect(await restored.password(entry?.id ?? "")).toBe(expected.password);
    }
  } finally {
    copy.close();
  }
});

test("export distinguishes cancellation from a save error without exposing file contents", async () => {
  const { handle, state, reasons, files } = await fixture();
  state.save = false;
  expect(await handle({ op: "export" })).toStrictEqual({ cancelled: true });
  state.save = "throw";
  expect(await handle({ op: "export" })).toStrictEqual({ error: "file_error" });
  expect(reasons).toHaveLength(2);
  expect(files).toHaveLength(2);
});

test("setup, replacement, reveal, removal and protected deletion require owner approval", async () => {
  const { id, handle, state, vault, files } = await fixture();
  const setup = { op: "setup", id, key: "JBSWY3DPEHPK3PXP" };
  const replace = { ...setup, key: "MZXW6YTBOI" };
  const clear = { ...setup, key: null };
  for (const action of [setup, replace, { op: "code", id }, clear, setup, { op: "remove", id }]) {
    state.auth = false;
    expect(await handle(action)).toEqual({ error: "auth_required" });
    state.auth = true;
    const result = await handle(action);
    if (action.op === "code") expect(result).toHaveProperty("remaining");
    else expect(result).toEqual({ ok: true });
    if ("key" in action) expect(vault.hasCode(id)).toBe(!!action.key);
    if (action === setup) {
      await handle({ op: "export" });
      expect(files.join("")).not.toContain(setup.key);
    }
  }
  expect(vault.hasCode(id)).toBe(false);
  expect(await vault.password(id)).toBeUndefined();
});

test("enabling fill protection is prompt-free and disabling requires one owner approval", async () => {
  let available = false;
  const { handle, calls, state } = await fixture({ canAuth: () => available });
  const set = (enabled: boolean) => handle({ op: "fill-touch-id", enabled });
  expect(await set(true)).toEqual({ error: "auth_unavailable" });
  expect(state.fillTouchID).toBeFalse();
  available = true;
  expect(await set(true)).toEqual({ ok: true });
  expect(state.fillTouchID).toBeTrue();
  expect(calls).toEqual([]);
  for (const refusal of [false, "throw"] as const) {
    state.auth = refusal;
    expect(await set(false)).toEqual({ error: "auth_required" });
    expect(state.fillTouchID).toBeTrue();
    expect(calls.splice(0)).toEqual(["auth"]);
  }
  state.auth = true;
  expect(await set(false)).toEqual({ ok: true });
  expect(state.fillTouchID).toBeFalse();
  expect(calls).toEqual(["auth", "approved"]);
});

const note = { title: "Travel details", body: "Synthetic reservation\nfor two" };
const createNote = { op: "save-note", ...note };

test("only authenticated Open returns a body and exports omit notes", async () => {
  const { handle, calls, files, vault } = await fixture();
  expect(await handle({ ...createNote, title: "  Travel details " })).toEqual({ ok: true });
  const id = (await vault.notes())[0]?.id ?? "";
  expect(id).toBeTruthy();
  calls.length = 0;
  expect(await handle({ op: "list-notes" })).toStrictEqual({
    notes: [{ id, title: note.title, modifiedAt: 1000 }],
  });
  expect(calls.splice(0)).toEqual(["decrypt"]);
  const open = { op: "open-note", id };
  expect(await handle(open)).toStrictEqual({ note });
  expect(calls.splice(0)).toEqual(["auth", "approved", "decrypt", "decrypt"]);
  expect(await handle({ op: "export" })).toEqual({ ok: true });
  expect(files[0]).toContain(login.password);
  for (const text of Object.values(note)) expect(files[0]).not.toContain(text);
  const updated = { title: "New title", body: "" };
  calls.length = 0;
  expect(await handle({ op: "save-note", id, ...updated })).toEqual({ ok: true });
  expect(calls.splice(0)).toEqual(["auth", "approved"]);
  expect(await handle(open)).toEqual({ note: updated });
  calls.length = 0;
  expect(await handle({ op: "delete-note", id })).toEqual({ ok: true });
  expect(calls).toEqual(["auth", "approved"]);
  for (const input of [open, { ...createNote, id }, { op: "delete-note", id }])
    expect(await handle(input)).toEqual({ error: "note_missing" });
  expect(await vault.notes()).toEqual([]);
});

test("denied or cancelled Open, Save and Delete never read or change the note", async () => {
  let available = true;
  const { handle, calls, vault, state } = await fixture({ canAuth: () => available });
  await handle(createNote);
  expect(calls).toEqual([]);
  const id = (await vault.notes())[0]?.id;
  for (const action of [
    { op: "open-note", id },
    { ...createNote, id, body: "edited" },
    { op: "delete-note", id },
  ]) {
    for (const refusal of [false, "throw", "unavailable"] as const) {
      available = refusal !== "unavailable";
      state.auth = refusal === "throw" ? "throw" : false;
      calls.length = 0;
      expect(await handle(action)).toStrictEqual({
        error: available ? "auth_required" : "auth_unavailable",
      });
      expect(calls).toEqual(available ? ["auth"] : []);
    }
  }
  expect(await vault.openNote(id ?? "")).toEqual(note);
});

test("trimmed note titles and UTF-8 bodies have exact limits without truncation", async () => {
  const { handle, vault } = await fixture();
  const title = "📘".repeat(120);
  const body = "é".repeat(32768);
  for (const bad of ["  ", `${title}x`])
    expect(await handle({ ...createNote, title: bad })).toEqual({ error: "note_title" });
  expect(await handle({ ...createNote, body: `${body}a` })).toEqual({ error: "note_body" });
  expect(await handle({ ...createNote, title: ` ${title}`, body })).toEqual({ ok: true });
  const id = (await vault.notes())[0]?.id ?? "";
  expect(await vault.openNote(id)).toEqual({ title, body });
  expect(await handle({ ...createNote, id, title: "A" })).toEqual({ ok: true });
  expect(await handle({ ...createNote, id, body: `${body}a` })).toEqual({ error: "note_body" });
  expect(await vault.openNote(id)).toEqual({ title: "A", body: note.body });
});

test("concurrent creates stop at 500 notes without blocking edits", async () => {
  const { handle, vault } = await fixture();
  for (let i = 0; i < 499; i++) await handle(createNote);
  const results = await Promise.all([handle(createNote), handle(createNote)]);
  expect(results).toContainEqual({ ok: true });
  expect(results).toContainEqual({ error: "note_limit" });
  const notes = await vault.notes();
  expect(notes).toHaveLength(500);
  expect(await handle({ ...createNote, id: notes[0]?.id })).toEqual({ ok: true });
});
