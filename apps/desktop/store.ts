import { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldTurn } from "node:timers/promises";
import type {
  Bookmark,
  Decision,
  Entry,
  Grant,
  HistoryPage,
  HistoryQuery,
  Right,
  StoredVisit,
  Transfer,
  Visit,
} from "./contract";
import type { ImportRows, ImportRun } from "./import";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { type Preferences, web } from "./model.ts";

export class Store {
  db: DatabaseSync;
  historyRevision = 0;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
 CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY,value TEXT);
 CREATE VIRTUAL TABLE IF NOT EXISTS history USING fts5(url,title,time UNINDEXED,tokenize='unicode61 remove_diacritics 2');
 CREATE TABLE IF NOT EXISTS bookmarks(url TEXT PRIMARY KEY,title TEXT,folder TEXT);
 CREATE TABLE IF NOT EXISTS grants(origin TEXT,right TEXT,decision TEXT,PRIMARY KEY(origin,right));
 CREATE TABLE IF NOT EXISTS downloads(id TEXT PRIMARY KEY,name TEXT,path TEXT,state TEXT,received INTEGER,total INTEGER);
 UPDATE downloads SET state='interrupted' WHERE state IN ('progressing','paused');
 `);
  }
  get(key: string): unknown {
    const row = this.db.prepare("SELECT value FROM kv WHERE key=?").get(key);
    return row ? JSON.parse(String(row.value)) : undefined;
  }
  set(key: string, value: unknown) {
    this.db.prepare("INSERT OR REPLACE INTO kv VALUES(?,?)").run(key, JSON.stringify(value));
  }
  get fillTouchID() {
    return this.get("fillTouchID") === true;
  }
  set fillTouchID(enabled: boolean) {
    this.set("fillTouchID", enabled);
  }
  updateHints(prefs: Preferences, connected: boolean) {
    if (prefs.hints?.length === 0) return;
    // Earlier profiles didn't retain import provenance.
    const hints: NonNullable<Preferences["hints"]> =
      prefs.hints ??
      (this.db.prepare("SELECT 1 FROM bookmarks UNION ALL SELECT 1 FROM history LIMIT 1").get()
        ? []
        : ["import", "agents"]);
    const remaining = hints.filter((h) =>
      h === "agents" ? !connected : !this.runs.some((r) => r.imported),
    );
    if (remaining.length === prefs.hints?.length) return;
    prefs.hints = remaining;
    this.set("prefs", prefs);
  }
  visit({ url, title }: Entry) {
    if (!web(url)) return;
    this.db.prepare("INSERT INTO history VALUES(?,?,?)").run(url, title, Date.now());
    this.historyRevision++;
  }
  runs: (ImportRun & {
    bookmarkUrls: string[];
    historyRowIds: number[];
  })[] = [];
  private transaction(write: () => void) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      write();
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }
  undo(id: string) {
    const run = this.runs.find((r) => r.id === id);
    if (!run) return;
    this.transaction(() => {
      const remove = this.db.prepare("DELETE FROM bookmarks WHERE url=?");
      for (const url of run.bookmarkUrls) remove.run(url);
      const visit = this.db.prepare("DELETE FROM history WHERE rowid=?");
      for (const row of run.historyRowIds) visit.run(row);
    });
    if (run.historyRowIds.length) this.historyRevision++;
    this.runs.splice(this.runs.indexOf(run), 1);
  }
  async importData(
    bookmarks: ImportRows<Bookmark>,
    history: ImportRows<Visit>,
    progress = (_percent: number) => {},
    preview = false,
    label = "",
  ) {
    // Keep writes in short 1,000-visit transactions. Never hold a write transaction
    // across a yield: unrelated tabs can write to this same connection.
    const batch = 1000;
    const urls = new Set(this.bookmarks.map((b) => b.url));
    const fresh = bookmarks.rows.filter((b) => web(b.url) && !urls.has(b.url) && urls.add(b.url));
    const keys = new Map<string, Visit>();
    let scanned = 0;
    for (const row of history.rows) {
      if (++scanned % batch === 0) await yieldTurn().then(() => progress(0));
      const key = `${row.time}:${row.url}`;
      if (web(row.url) && !keys.has(key)) keys.set(key, row);
    }
    if (keys.size)
      for (const row of this.db.prepare("SELECT time,url FROM history").iterate()) {
        keys.delete(`${row.time}:${row.url}`);
        if (++scanned % batch === 0) await yieldTurn().then(() => progress(0));
      }
    const visits = [...keys.values()];
    const total = bookmarks.skipped + history.skipped + bookmarks.rows.length + history.rows.length;
    const bookmarkUrls: string[] = preview ? fresh.map((b) => b.url) : [];
    const historyRowIds: number[] = [];
    const id = crypto.randomUUID();
    const run = { id, label, imported: 0, skipped: 0, bookmarkUrls, historyRowIds };
    if (!preview) {
      const save = this.db.prepare("INSERT OR IGNORE INTO bookmarks VALUES(?,?,?)");
      const insert = this.db.prepare("INSERT INTO history VALUES(?,?,?)");
      this.runs.push(run);
      try {
        for (let i = 0; i < Math.max(1, visits.length); i += batch) {
          await yieldTurn();
          progress(Math.floor((100 * i) / Math.max(1, visits.length)));
          this.transaction(() => {
            for (const v of visits.slice(i, i + batch))
              run.historyRowIds.push(Number(insert.run(v.url, v.title, v.time).lastInsertRowid));
            if (i + batch >= visits.length)
              for (const b of fresh)
                if (save.run(b.url, b.title, b.folder).changes) run.bookmarkUrls.push(b.url);
          });
        }
      } catch (error) {
        this.undo(run.id);
        throw error;
      }
    }
    if (historyRowIds.length) this.historyRevision++;
    run.imported = bookmarkUrls.length + (preview ? visits.length : historyRowIds.length);
    run.skipped = total - run.imported;
    if (!preview && !run.imported) this.runs.pop();
    return { imported: run.imported, skipped: run.skipped, bookmarkUrls, historyRowIds };
  }
  deleteVisit({ rowid, url, time, title }: StoredVisit) {
    const result = this.db
      .prepare("DELETE FROM history WHERE rowid=? AND url=? AND time=? AND title=?")
      .run(rowid, url, time, title);
    if (!result.changes) return;
    for (const { historyRowIds } of this.runs) {
      const index = historyRowIds.indexOf(rowid);
      if (index >= 0) historyRowIds.splice(index, 1);
    }
    this.historyRevision++;
  }
  search(input: string) {
    return this.historyPage({ q: input }).rows;
  }
  historyPage({ q, day, after }: HistoryQuery): HistoryPage {
    const terms = q
      .match(/[\p{L}\p{N}]+/gu)
      ?.slice(0, 32)
      .map((t) => `"${t}"*`)
      .join(" ");
    const where = [terms && "history MATCH ?", after && "(time, rowid) < (?, ?)"].filter(Boolean);
    const args = [...(terms ? [terms] : []), ...(after ? [after.time, after.rowid] : [])];
    if (day) {
      // Local midnights can be more or less than 24 hours apart.
      const start = new Date(`${day}T00:00:00`);
      const end = new Date(start);
      end.setHours(24, 0, 0, 0);
      where.push("time >= ? AND time < ?");
      args.push(start.getTime(), end.getTime());
    }
    // Scan recent inserts first to reduce replacements in SQLite's top 501.
    // Imported visits can arrive out of order, so time still determines the page.
    const rows = this.db
      .prepare(
        `SELECT * FROM (SELECT rowid,url,title,time FROM history
         ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY rowid DESC LIMIT -1)
         ORDER BY time DESC, rowid DESC LIMIT 501`,
      )
      .all(...args) as StoredVisit[];
    return { rows: rows.slice(0, 500), more: rows.length > 500 };
  }
  get bookmarks() {
    return this.db.prepare("SELECT * FROM bookmarks ORDER BY rowid DESC").all() as Bookmark[];
  }
  private keep(url: string) {
    for (const run of this.runs) run.bookmarkUrls = run.bookmarkUrls.filter((key) => key !== url);
  }
  save({ url, title, folder }: Bookmark) {
    if (!web(url)) return;
    this.db.prepare("INSERT OR REPLACE INTO bookmarks VALUES(?,?,?)").run(url, title, folder);
    this.keep(url);
  }
  remove(url: string) {
    this.db.prepare("DELETE FROM bookmarks WHERE url=?").run(url);
    this.keep(url);
  }
  get grants() {
    return this.db.prepare("SELECT * FROM grants").all() as Grant[];
  }
  grant(origin: string, right: Right, value?: Decision) {
    if (!web(origin) || new URL(origin).origin !== origin) return;
    if (value)
      this.db.prepare("INSERT OR REPLACE INTO grants VALUES(?,?,?)").run(origin, right, value);
    else this.db.prepare("DELETE FROM grants WHERE origin=? AND right=?").run(origin, right);
  }
  transfer(d: Transfer) {
    // Keep the rowid stable so transfer progress never moves a button under the pointer.
    this.db
      .prepare(`INSERT INTO downloads VALUES(?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, path=excluded.path,
          state=excluded.state, received=excluded.received, total=excluded.total`)
      .run(d.id, d.name, d.path, d.state, d.received, d.total);
  }
  get downloads() {
    return this.db.prepare("SELECT * FROM downloads ORDER BY rowid DESC").all() as Transfer[];
  }
  clear() {
    for (const run of this.runs) run.historyRowIds.length = 0;
    this.db.exec(
      "DELETE FROM history; DELETE FROM grants; DELETE FROM downloads WHERE state NOT IN ('progressing','paused'); DELETE FROM kv WHERE key LIKE 'zoom:%' OR key IN ('session','exemptHosts')",
    );
    this.historyRevision++;
  }
}
