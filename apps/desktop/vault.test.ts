import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { importPasswords, parsePasswordCsv } from "./password-csv";
import { Store } from "./store";
import { openVault, type VaultCrypto } from "./vault";

let dir: string;
let store: Store;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "browzer-vault-"));
});
afterEach(() => store.db.close());
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const origin = "https://shop.example";
const page = "https://SHOP.example:443/login?next=cart#top";
const login = { origin, username: "emi-user", password: "correct-horse" };
const other = { ...login, username: "sam-user", password: "blue-moon" };
const unavailable = { code: "unavailable" };
const invalid = { code: "invalid_origin" };
const refused = [
  "http://shop.example",
  "ftp://shop.example",
  "https://a:b@shop.example",
  "bad url",
];

// Reversible test bytes, deliberately different from the input.
const flip = (value: string | Buffer) => Buffer.from(Buffer.from(value).map((b) => b ^ 0xa5));

function fixture() {
  const path = join(dir, crypto.randomUUID());
  store = new Store(path);
  const state = { available: true, now: 1000, broken: new Set<string>() };
  function check(text: string) {
    if (state.broken.has(text))
      throw Object.assign(new Error(login.password), { username: login.username });
  }
  const encryption: VaultCrypto = {
    isAsyncEncryptionAvailable: async () => state.available,
    async encryptStringAsync(text) {
      check(text);
      return flip(text);
    },
    async decryptStringAsync(bytes) {
      const result = flip(bytes).toString();
      check(result);
      return { result, shouldReEncrypt: false };
    },
  };
  const open = () => openVault(store.db, encryption, () => state.now);
  const rows = () => store.db.prepare("SELECT * FROM passwords ORDER BY id").all();
  return { vault: open(), open, path, state, rows, encryption };
}

test("vault persists metadata and reads a password only by id", async () => {
  const { vault, path, open } = fixture();
  const { id, status } = await vault.save(login);
  expect(status).toBe("saved");
  expect(id).toBeTruthy();
  store.db.close();
  store = new Store(path);
  const reopened = open();
  expect(await reopened.list()).toEqual([
    { id, origin, username: login.username, createdAt: 1000, modifiedAt: 1000 },
  ]);
  expect(await reopened.password(id)).toBe(login.password);
});

test("vault canonicalizes HTTPS URLs and matches only the exact page origin", async () => {
  const { vault } = fixture();
  const { id } = await vault.save({ ...login, origin: page });
  const port = await vault.save({ ...login, origin: `${origin}:8443/account` });
  expect(port.id).not.toBe(id);
  expect(await vault.list(page)).toEqual([expect.objectContaining({ id, origin })]);
  expect(await vault.list(`${origin}:8443`)).toEqual([
    expect.objectContaining({ id: port.id, origin: `${origin}:8443` }),
  ]);
  for (const url of [
    "http://shop.example",
    "https://other.example",
    "https://id.shop.example",
    "https://example",
    `${origin}:8444`,
  ])
    expect(await vault.list(url)).toEqual([]);
});

test("vault refuses insecure, credentialed and invalid addresses", async () => {
  const { vault } = fixture();
  for (const origin of refused)
    await expect(vault.save({ ...login, origin })).rejects.toMatchObject(invalid);
  expect(await vault.list()).toEqual([]);
});

test("vault writes only the encrypted username and password bytes to SQLite", async () => {
  const { vault, path, rows } = fixture();
  await vault.save(login);
  const [row] = rows();
  for (const key of ["username", "password"] as const) {
    expect(row?.[key]).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(row?.[key] as Uint8Array)).toEqual(flip(login[key]));
    expect(readFileSync(path).includes(login[key])).toBe(false);
  }
});

test("vault refuses secret reads and all writes while encryption is unavailable", async () => {
  const { vault, state, rows } = fixture();
  const { id } = await vault.save(login);
  const blocked = "https://bank.example";
  await vault.setNeverSave(blocked, true);
  const before = rows();
  state.available = false;
  await expect(vault.list()).rejects.toMatchObject(unavailable);
  await expect(vault.list(origin)).rejects.toMatchObject(unavailable);
  await expect(vault.password(id)).rejects.toMatchObject(unavailable);
  await expect(vault.save(other)).rejects.toMatchObject(unavailable);
  await expect(vault.update(id, other.password)).rejects.toMatchObject(unavailable);
  await expect(vault.remove(id)).rejects.toMatchObject(unavailable);
  await expect(vault.setNeverSave(origin, true)).rejects.toMatchObject(unavailable);
  await expect(vault.setNeverSave(blocked, false)).rejects.toMatchObject(unavailable);
  expect(rows()).toEqual(before);
  state.available = true;
  expect(await vault.neverSave(origin)).toBe(false);
  expect(await vault.neverSave(blocked)).toBe(true);
  expect(await vault.password(id)).toBe(login.password);
});

test("vault preserves an undecryptable row and keeps other logins usable", async () => {
  const { vault, state, rows } = fixture();
  const bad = await vault.save(login);
  const good = await vault.save(other);
  const before = rows();
  state.broken.add(login.password).add(login.username);
  await expect(vault.password(bad.id)).rejects.toMatchObject({ code: "undecryptable" });
  expect(await vault.list()).toContainEqual(
    expect.objectContaining({ id: good.id, username: other.username }),
  );
  expect(await vault.password(good.id)).toBe(other.password);
  expect(rows()).toEqual(before);
  state.broken.clear();
  expect(await vault.password(bad.id)).toBe(login.password);
});

test("vault preserves duplicates until explicit update and deletes only the selected id", async () => {
  const { vault, state } = fixture();
  const { id } = await vault.save(login);
  const second = await vault.save(other);
  state.now = 2000;
  expect(await vault.save({ ...login, origin: page, password: "new-pass" })).toEqual({
    id,
    status: "exists",
  });
  expect(await vault.password(id)).toBe(login.password);
  state.now = 3000;
  await vault.update(id, "new-pass");
  expect(await vault.password(id)).toBe("new-pass");
  await vault.remove(second.id);
  expect(await vault.password(second.id)).toBeUndefined();
  expect(await vault.list()).toEqual([
    { id, origin, username: login.username, createdAt: 1000, modifiedAt: 3000 },
  ]);
});

test("never-save uses the same canonical origins and can be cleared", async () => {
  const { vault } = fixture();
  for (const url of refused)
    await expect(vault.setNeverSave(url, true)).rejects.toMatchObject(invalid);
  await vault.setNeverSave(page, true);
  expect(await vault.neverSave(origin)).toBe(true);
  expect(await vault.neverSave(`${origin}:8443`)).toBe(false);
  await vault.setNeverSave(origin, false);
  expect(await vault.neverSave(page)).toBe(false);
});

test("never-save lists distinct canonical origins in order without decrypting logins", async () => {
  const { vault, encryption } = fixture();
  const sites = (): Promise<string[]> => vault.neverSaved();
  expect(await sites()).toStrictEqual([]);
  await vault.save(login);
  const decrypt = spyOn(encryption, "decryptStringAsync");
  for (const url of refused)
    await expect(vault.setNeverSave(url, true)).rejects.toMatchObject(invalid);
  expect(await sites()).toStrictEqual([]);

  const mail = "https://mail.example:8443";
  await vault.setNeverSave(origin, true);
  await vault.setNeverSave(page, true);
  await vault.setNeverSave(mail, true);
  expect(await sites()).toStrictEqual([mail, origin]);
  await vault.setNeverSave(origin, false);
  expect(await sites()).toStrictEqual([mail]);
  expect(decrypt).not.toHaveBeenCalled();
});

test("vault errors omit secrets even when the provider echoes them", async () => {
  const { vault, state, rows } = fixture();
  const { id } = await vault.save(login);
  const before = rows();
  state.broken.add(login.password);
  for (const attempt of [
    () => vault.save({ ...login, origin: "https://emi-user:correct-horse@shop.example" }),
    () => vault.save({ ...login, origin: "https://book.example" }),
    () => vault.update(id, login.password),
    () => vault.password(id),
  ]) {
    const error = await attempt().catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    const details = inspect(error, { depth: null, showHidden: true, customInspect: false });
    expect(details).not.toContain(login.username);
    expect(details).not.toContain(login.password);
  }
  expect(rows()).toEqual(before);
});

const csv = `url,username,password
${page},emi-user,changed
${origin},sam-user,blue-moon
${origin},no-password,
http://shop.example,skipped,plain-http`;

test("import uses vault save, counts every outcome and leaves existing passwords alone", async () => {
  const { vault } = fixture();
  const { id } = await vault.save(login);
  const save = spyOn(vault, "save");
  expect(await importPasswords(vault, parsePasswordCsv(csv))).toEqual({
    imported: 1,
    duplicates: 1,
    skipped: 2,
  });
  expect(save).toHaveBeenCalledTimes(2);
  expect(await vault.password(id)).toBe(login.password);
  const added = (await vault.list()).find((e) => e.username === other.username);
  if (!added) throw Error("Missing imported login");
  expect(await vault.password(added.id)).toBe(other.password);
});

test("import refuses to write any row without encryption", async () => {
  const { vault, rows, state } = fixture();
  state.available = false;
  await expect(importPasswords(vault, parsePasswordCsv(csv))).rejects.toMatchObject(unavailable);
  expect(rows()).toEqual([]);
});

test("racing saves for the same account keep the winning password and return one id", async () => {
  const { vault, open, rows } = fixture();
  const second = open();
  const [a, b] = await Promise.all([
    vault.save(login),
    second.save({ ...login, origin: page, password: other.password }),
  ]);
  expect([a.status, b.status].sort()).toEqual(["exists", "saved"]);
  expect(a.id).toBe(b.id);
  expect(rows()).toHaveLength(1);
  expect(await vault.password(a.id)).toBe(a.status === "saved" ? login.password : other.password);
});

for (const attempt of ["update", "remove"]) {
  for (const winner of ["update", "remove"]) {
    test(`a stale ${attempt} reports conflict when another ${winner} wins during decryption`, async () => {
      const { vault, encryption, open } = fixture();
      const { id } = await vault.save(login);
      const second = open();
      const decrypt = encryption.decryptStringAsync;
      // The first operation has read the old row. Finish the competing edit before it resumes.
      encryption.decryptStringAsync = async (bytes) => {
        encryption.decryptStringAsync = decrypt;
        if (winner === "update") await second.update(id, "winning-password");
        else await second.remove(id);
        return decrypt(bytes);
      };
      const pending = attempt === "update" ? vault.update(id, "stale-password") : vault.remove(id);
      await expect(pending).rejects.toMatchObject({ code: "conflict" });
      expect(await vault.password(id)).toBe(winner === "update" ? "winning-password" : undefined);
    });
  }
}

test("an unreadable username blocks a new save only at its own origin", async () => {
  const { vault, state, rows } = fixture();
  const { id } = await vault.save(login);
  const before = rows();
  state.broken.add(login.username);
  await expect(vault.save({ ...other, origin: page })).rejects.toMatchObject({
    code: "undecryptable",
  });
  expect(rows()).toEqual(before);
  const saved = await vault.save({ ...other, origin: "https://books.example" });
  expect(saved.status).toBe("saved");
  expect(await vault.password(saved.id)).toBe(other.password);
  state.broken.clear();
  expect(await vault.password(id)).toBe(login.password);
});

test("importPasswords skips an undecryptable account without losing other row counts", async () => {
  const { vault, state } = fixture();
  const { id } = await vault.save(login);
  state.broken.add(login.username);
  const input = parsePasswordCsv(
    [
      "url,username,password",
      "https://mail.example,ada,fake-mail",
      `${origin},sam,fake-shop`,
      "https://mail.example,ada,fake-duplicate",
      "http://news.example,pat,fake-http",
      "https://books.example,jo,fake-books",
    ].join("\n"),
  );
  expect(await importPasswords(vault, input)).toStrictEqual({
    imported: 2,
    duplicates: 1,
    skipped: 2,
  });
  state.broken.clear();
  expect(await vault.password(id)).toBe(login.password);
  expect((await vault.list()).map((entry) => entry.username).sort()).toEqual([
    "ada",
    login.username,
    "jo",
  ]);
});

test("a stopped import reports only committed additions and does not expose secrets", async () => {
  const { vault, state } = fixture();
  await vault.save(login);
  // The existing fixture has one duplicate, one new account and two skipped rows.
  const input = parsePasswordCsv(
    `${csv}\n${origin},pat-user,bad-pass\n${origin},jo-user,last-pass`,
  );
  state.broken.add("bad-pass");
  const result = await importPasswords(vault, input).catch((error) => error);
  expect((await vault.list()).map((entry) => entry.username).sort()).toEqual([
    login.username,
    other.username,
  ]);
  const details = inspect(result, { depth: null, showHidden: true, customInspect: false });
  expect(details).not.toMatch(
    /emi-user|correct-horse|changed|sam-user|blue-moon|plain-http|pat-user|bad-pass|jo-user|last-pass/,
  );
  expect(result).toMatchObject({ code: "unavailable", stopped: true, imported: 1 });
});

test("old logins survive, setup stays encrypted, and downgrade deletion leaves no orphan on reopen", async () => {
  const { vault, path, open } = fixture();
  const { id } = await vault.save(login);
  store.db.exec("DROP TABLE password_totp");
  const upgraded = open();
  expect(await upgraded.password(id)).toBe(login.password);
  const key = "Zm9vYmFy";
  await upgraded.setCode(id, { key, algorithm: "SHA1", period: 30, digits: 6 });
  await expect(upgraded.remove(id)).rejects.toMatchObject({ code: "conflict" });
  store.db.close();
  store = new Store(path);
  const code = await open().code(id);
  expect(code).toBeDefined();
  for (const value of [key, code?.code ?? ""])
    expect(readFileSync(path).includes(value)).toBe(false);
  store.db.exec("DELETE FROM passwords");
  expect(open().hasCode(id)).toBe(false);
});

test("encrypted notes survive login deletion and code orphan cleanup", async () => {
  const { vault, open, path, state } = fixture();
  const title = "Private itinerary";
  const body = "Meet at the synthetic station";
  const saved = await vault.save(login);
  await vault.saveNote(title, body);
  const row = store.db.prepare("SELECT * FROM secure_notes").get();
  for (const text of [title, body]) expect(readFileSync(path).includes(text)).toBeFalse();
  expect(row).toMatchObject({ createdAt: 1000, modifiedAt: 1000 });
  await vault.remove(saved.id);
  store.db.close();
  store = new Store(path);
  const reopened = open();
  const id = String(row?.id);
  expect(await reopened.openNote(id)).toEqual({ title, body });
  state.now++;
  await reopened.saveNote(body, title, id);
  expect(await reopened.notes()).toEqual([{ id, title: body, modifiedAt: 1001 }]);
  for (const text of [title, body]) expect(readFileSync(path).includes(text)).toBeFalse();
});

test("note provider failures hide secrets and preserve the original", async () => {
  const { vault, state } = fixture();
  const { username: title, password: body } = login;
  await vault.saveNote(title, body);
  const id = (await vault.notes())[0]?.id ?? "";
  state.broken.add(body);
  for (const operation of [vault.openNote(id), vault.saveNote("changed", body, id)]) {
    const error = await operation.catch((error) => inspect(error));
    expect(error).toMatch(/undecryptable|unavailable/);
    expect(error).not.toContain(title);
    expect(error).not.toContain(body);
  }
  state.broken.clear();
  state.available = false;
  await expect(vault.notes()).rejects.toMatchObject(unavailable);
  await expect(vault.openNote(id)).rejects.toMatchObject(unavailable);
  await expect(vault.saveNote(body, title, id)).rejects.toMatchObject(unavailable);
  await expect(vault.deleteNote(id)).rejects.toMatchObject(unavailable);
  state.available = true;
  expect(await vault.openNote(id)).toEqual({ title, body });
});
