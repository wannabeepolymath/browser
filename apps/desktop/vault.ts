import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { SafeStorage } from "electron";
import { vaultOrigin } from "./login-fields";
import { type Setup, totp } from "./totp";

export { vaultOrigin };

export type Login = { origin: string; username: string; password: string };

export type VaultCrypto = Pick<
  SafeStorage,
  "isAsyncEncryptionAvailable" | "encryptStringAsync" | "decryptStringAsync"
>;

export type VaultEntry = Omit<Login, "password"> & {
  id: string;
  createdAt: number;
  modifiedAt: number;
};

export type NoteTitle = { id: string; title: string; modifiedAt: number };
export type Vault = {
  notes(): Promise<NoteTitle[]>;
  openNote(id: string): Promise<{ title: string; body: string } | undefined>;
  saveNote(
    title: string,
    body: string,
    id?: string,
  ): Promise<"note_limit" | "note_missing" | undefined>;
  deleteNote(id: string): Promise<boolean>;
  has(page: string): boolean;
  save(login: Login): Promise<{ status: "saved" | "exists"; id: string }>;
  list(page?: string, onUnreadable?: () => void): Promise<VaultEntry[]>;
  password(id: string): Promise<string | undefined>;
  update(id: string, password: string, expectedPassword?: string): Promise<void>;
  hasCode(id: string): boolean;
  setCode(id: string, setup: Setup | null): Promise<void>;
  code(id: string): Promise<ReturnType<typeof totp> | undefined>;
  remove(id: string, approved?: boolean): Promise<void>;
  neverSave(origin: string): Promise<boolean>;
  neverSaved(): Promise<string[]>;
  setNeverSave(origin: string, enabled: boolean): Promise<void>;
};

function failure(code: string) {
  return Object.assign(new Error(code), { code });
}

async function protect<T>(operation: () => Promise<T>, code = "unavailable") {
  try {
    return await operation();
  } catch {
    // Provider errors can include the original secret.
    throw failure(code);
  }
}

type EntryRow = Omit<VaultEntry, "username"> & { username: Uint8Array };

export function openVault(db: DatabaseSync, provider: VaultCrypto, now: () => number): Vault {
  function transaction<T>(run: () => T) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  transaction(() =>
    db.exec(`
    CREATE TABLE IF NOT EXISTS passwords(
      id TEXT PRIMARY KEY, origin TEXT NOT NULL, username BLOB NOT NULL, password BLOB NOT NULL,
      createdAt INTEGER NOT NULL, modifiedAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS secure_notes(
      id TEXT PRIMARY KEY, title BLOB NOT NULL, body BLOB NOT NULL,
      createdAt INTEGER NOT NULL, modifiedAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS password_totp(id TEXT PRIMARY KEY, setup BLOB NOT NULL);
    DELETE FROM password_totp WHERE id NOT IN (SELECT id FROM passwords);
    CREATE INDEX IF NOT EXISTS passwords_origin ON passwords(origin);
    CREATE TABLE IF NOT EXISTS never_save(origin TEXT PRIMARY KEY);
  `),
  );

  const hasCode = (id: string) => !!db.prepare("SELECT 1 FROM password_totp WHERE id=?").get(id);
  const clearCode = (id: string) => db.prepare("DELETE FROM password_totp WHERE id=?").run(id);
  const exists = db.prepare("SELECT 1 FROM passwords WHERE origin=? LIMIT 1");
  async function available() {
    if (!(await protect(() => provider.isAsyncEncryptionAvailable()))) throw failure("unavailable");
  }
  const encrypt = (text: string) => protect(() => provider.encryptStringAsync(text));
  const decrypt = (bytes: Uint8Array) =>
    protect(
      async () => (await provider.decryptStringAsync(Buffer.from(bytes))).result,
      "undecryptable",
    );

  async function entries(page?: string, onUnreadable?: () => void) {
    await available();
    const columns = "SELECT id, origin, username, createdAt, modifiedAt FROM passwords";
    const rows =
      page === undefined
        ? db.prepare(columns).all()
        : db.prepare(`${columns} WHERE origin=?`).all(vaultOrigin(page) ?? null);
    const entries: VaultEntry[] = [];
    for (const row of rows as EntryRow[]) {
      const username = await decrypt(row.username).catch(() => undefined);
      if (username !== undefined) entries.push({ ...row, username });
      else onUnreadable?.();
    }
    return entries;
  }

  async function change(id: string, action: boolean | { password: string }, expected?: string) {
    await available();
    const row = db.prepare("SELECT username, password FROM passwords WHERE id=?").get(id);
    if (!row) {
      if (expected !== undefined) throw failure("conflict");
      return;
    }
    const { username, password } = row as { username: Uint8Array; password: Uint8Array };
    await decrypt(username);
    const current = await decrypt(password);
    if (expected !== undefined && expected !== current) throw failure("conflict");
    // Only change the exact ciphertext that we verified was readable.
    const where = "WHERE id=? AND username=? AND password=?";
    const result =
      typeof action === "boolean"
        ? transaction(() => {
            if (!action && hasCode(id)) throw failure("conflict");
            const deleted = db
              .prepare(`DELETE FROM passwords ${where}`)
              .run(id, username, password);
            if (deleted.changes) clearCode(id);
            return deleted;
          })
        : db
            .prepare(`UPDATE passwords SET password=?, modifiedAt=? ${where}`)
            .run(await encrypt(action.password), now(), id, username, password);
    if (!result.changes) throw failure("conflict");
  }

  return {
    async notes() {
      await available();
      const rows = db
        .prepare("SELECT id, title, modifiedAt FROM secure_notes ORDER BY modifiedAt DESC")
        .all();
      const notes: NoteTitle[] = [];
      for (const { id, title, modifiedAt } of rows)
        notes.push({
          id: String(id),
          title: await decrypt(title as Uint8Array),
          modifiedAt: Number(modifiedAt),
        });
      return notes;
    },
    async openNote(id) {
      await available();
      const row = db.prepare("SELECT title, body FROM secure_notes WHERE id=?").get(id);
      if (row)
        return {
          title: await decrypt(row.title as Uint8Array),
          body: await decrypt(row.body as Uint8Array),
        };
    },
    async saveNote(title, body, id) {
      await available();
      const name = await encrypt(title);
      const text = await encrypt(body);
      const time = now();
      if (id) {
        const update = db.prepare(
          "UPDATE secure_notes SET title=?, body=?, modifiedAt=? WHERE id=?",
        );
        if (!update.run(name, text, time, id).changes) return "note_missing";
      } else {
        const insert = db.prepare(
          "INSERT INTO secure_notes SELECT ?,?,?,?,? WHERE (SELECT count(*) FROM secure_notes) < 500",
        );
        if (!insert.run(crypto.randomUUID(), name, text, time, time).changes) return "note_limit";
      }
    },
    async deleteNote(id) {
      await available();
      return !!db.prepare("DELETE FROM secure_notes WHERE id=?").run(id).changes;
    },
    async save({ origin: page, username, password }) {
      const origin = vaultOrigin(page);
      if (!origin) throw failure("invalid_origin");
      await available();
      const candidates = db.prepare(
        "SELECT id, username FROM passwords WHERE origin=? ORDER BY id",
      );
      // Crypto is async. Recheck the snapshot under the write lock instead of holding
      // a transaction open on the shared Store connection across awaits.
      for (;;) {
        const rows = candidates.all(origin);
        let unreadable = false;
        for (const row of rows) {
          const name = await decrypt(row.username as Uint8Array).catch(() => undefined);
          if (name === undefined) unreadable = true;
          else if (name === username) return { status: "exists", id: String(row.id) };
        }
        // An unreadable username could be this account. Don't insert a duplicate.
        if (unreadable) throw failure("undecryptable");
        const userBytes = await encrypt(username);
        const passwordBytes = await encrypt(password);
        const id = crypto.randomUUID();
        const inserted = transaction(() => {
          if (!isDeepStrictEqual(rows, candidates.all(origin))) return false;
          const time = now();
          const insert = db.prepare("INSERT INTO passwords VALUES(?,?,?,?,?,?)");
          insert.run(id, origin, userBytes, passwordBytes, time, time);
          return true;
        });
        if (inserted) return { status: "saved", id };
      }
    },
    has: (page) => !!exists.get(vaultOrigin(page) ?? null),
    list: entries,
    async password(id) {
      await available();
      const row = db.prepare("SELECT password FROM passwords WHERE id=?").get(id);
      return row ? decrypt(row.password as Uint8Array) : undefined;
    },
    update: (id, password, expectedPassword) => change(id, { password }, expectedPassword),
    remove: (id, approved = false) => change(id, approved),
    hasCode,
    async setCode(id, setup) {
      await available();
      if (!setup) return void clearCode(id);
      const bytes = await encrypt(JSON.stringify(setup));
      const insert = "INSERT OR REPLACE INTO password_totp SELECT id, ? FROM passwords WHERE id=?";
      if (!db.prepare(insert).run(bytes, id).changes) throw failure("conflict");
    },
    async code(id) {
      await available();
      const read = db.prepare("SELECT setup FROM password_totp WHERE id=?");
      const row = read.get(id);
      if (!row) return;
      const setup = JSON.parse(await decrypt(row.setup as Uint8Array));
      if (isDeepStrictEqual(row, read.get(id))) return totp(setup, now());
    },
    async neverSave(page) {
      return !!db.prepare("SELECT 1 FROM never_save WHERE origin=?").get(vaultOrigin(page) ?? null);
    },
    async neverSaved() {
      return db
        .prepare("SELECT origin FROM never_save ORDER BY origin")
        .all()
        .map((row) => String(row.origin));
    },
    async setNeverSave(page, enabled) {
      const origin = vaultOrigin(page);
      if (!origin) throw failure("invalid_origin");
      await available();
      if (enabled) db.prepare("INSERT OR IGNORE INTO never_save VALUES(?)").run(origin);
      else db.prepare("DELETE FROM never_save WHERE origin=?").run(origin);
    },
  };
}
