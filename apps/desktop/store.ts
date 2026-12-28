import { DatabaseSync } from "node:sqlite";
import type { Bookmark, Decision, Entry, Grant, Right, Transfer, Visit } from "./contract";
import type { ImportRows } from "./import";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { web } from "./model.ts";

export class Store {
  db: DatabaseSync;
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
  visit({ url, title }: Entry) {
    if (web(url)) this.db.prepare("INSERT INTO history VALUES(?,?,?)").run(url, title, Date.now());
  }
  importData(bookmarks: ImportRows<Bookmark>, history: ImportRows<Visit>) {
    const bookmarkUrls: string[] = [];
    const historyRowIds: number[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const save = this.db.prepare("INSERT OR IGNORE INTO bookmarks VALUES(?,?,?)");
      for (const { url, title, folder } of bookmarks.rows) {
        if (web(url) && save.run(url, title, folder).changes) bookmarkUrls.push(url);
      }
      if (history.rows.length) {
        // EXCEPT scans Pool's unindexed FTS history once, keeping only incoming keys in memory.
        const keys = this.db.prepare(`
          SELECT value->>'url' AS url, value->>'time' AS time FROM json_each(?)
          EXCEPT SELECT url, time FROM history
        `);
        const missing = new Set(
          keys.all(JSON.stringify(history.rows)).map((r) => `${r.time}:${r.url}`),
        );
        const visit = this.db.prepare("INSERT INTO history VALUES(?,?,?)");
        for (const { url, title, time } of history.rows) {
          if (web(url) && missing.delete(`${time}:${url}`))
            historyRowIds.push(Number(visit.run(url, title, time).lastInsertRowid));
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    const imported = bookmarkUrls.length + historyRowIds.length;
    const skipped =
      bookmarks.skipped + history.skipped + bookmarks.rows.length + history.rows.length - imported;
    return { imported, skipped, bookmarkUrls, historyRowIds };
  }
  search(input: string) {
    const terms = input
      .match(/[\p{L}\p{N}]+/gu)
      ?.slice(0, 32)
      .map((t) => `"${t}"*`)
      .join(" ");
    return this.db
      .prepare(
        `SELECT url,title,time FROM history ${terms ? "WHERE history MATCH ?" : ""} ORDER BY time DESC, rowid DESC LIMIT 500`,
      )
      .all(...(terms ? [terms] : [])) as Visit[];
  }
  get bookmarks() {
    return this.db.prepare("SELECT * FROM bookmarks ORDER BY rowid DESC").all() as Bookmark[];
  }
  save({ url, title, folder }: Bookmark) {
    if (web(url))
      this.db.prepare("INSERT OR REPLACE INTO bookmarks VALUES(?,?,?)").run(url, title, folder);
  }
  remove(url: string) {
    this.db.prepare("DELETE FROM bookmarks WHERE url=?").run(url);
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
    this.db
      .prepare("INSERT OR REPLACE INTO downloads VALUES(?,?,?,?,?,?)")
      .run(d.id, d.name, d.path, d.state, d.received, d.total);
  }
  get downloads() {
    return this.db.prepare("SELECT * FROM downloads ORDER BY rowid DESC").all() as Transfer[];
  }
  clear() {
    this.db.exec(
      "DELETE FROM history; DELETE FROM grants; DELETE FROM downloads WHERE state NOT IN ('progressing','paused'); DELETE FROM kv WHERE key LIKE 'zoom:%' OR key='session'",
    );
  }
}
