import { test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Use the same node:sqlite driver as the desktop store, in a disposable profile.
function check(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "pool-import-"));
  try {
    execFileSync(
      "node",
      [
        "--input-type=module",
        "-e",
        `
        import assert from "node:assert/strict"
        import {mkdirSync, writeFileSync, existsSync, symlinkSync} from "node:fs"
        import {DatabaseSync} from "node:sqlite"
        import {join} from "node:path"
        import {Store} from "./store.ts"
        import {roots, listProfiles, readBookmarks, readHistory} from "./import.ts"
        const root = process.argv[1], profile = join(root, "Default")
        mkdirSync(profile)
        const path = join(profile, "History")
        const json = (name, value) => writeFileSync(join(root,name), JSON.stringify(value))
        const store = new Store(join(root, "pool.sqlite"))
        const site = "https://example.org/pool"
        const invalid = ["pool://settings/", "file:///tmp/a", "https://a:b@example.org/", "broken"]
        ${body}
        store.db.close()
        `,
        dir,
      ],
      { cwd: import.meta.dir, timeout: 5000 },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("profiles use local names and usable profile folders only, even without Local State", () => {
  check(`
    assert.deepEqual(roots, {Chrome:"Google/Chrome", Brave:"BraveSoftware/Brave-Browser",
      Edge:"Microsoft Edge", Arc:"Arc/User Data"})
    for (const dir of ["Profile 2", "Profile 3", "Guest Profile", "Profile xx"]) mkdirSync(join(root,dir))
    mkdirSync(join(root,"Profile 3","Bookmarks"))
    symlinkSync(profile, join(root,"Profile 4"))
    json("Default/Bookmarks", {})
    for (const dir of ["Profile 2","Guest Profile","Profile xx"]) json(dir+"/History", {})
    const second = {dir:"Profile 2",name:"Profile 2"}
    assert.deepEqual(listProfiles(root), [{dir:"Default", name:"Default"}, second])
    json("Local State", {profile:{info_cache:{Default:{name:"Work"}, "Profile 2":{name:" "},"Profile 3":{name:"Gone"}}}})
    assert.deepEqual(listProfiles(root), [{dir:"Default", name:"Work"}, second])
    assert.deepEqual(listProfiles(join(root,"missing")), [])
  `);
});

test("Chromium bookmark roots flatten nested folders, limit length and skip unsafe leaves", () => {
  check(`
    const leaf = url => ({type:"url", name:"Guide", url})
    const folder = (name,...children) => ({type:"folder", name, children})
    const long = "x".repeat(80)
    json("Default/Bookmarks", {roots:{
      bookmark_bar:folder("Bar", folder("Work",folder("Research",leaf(site))),
        ...invalid.map(leaf),null,{},leaf([site]),{type:"folder",children:"bad"},
        {type:"unknown",url:site},{type:"unknown",children:[leaf(site)]}),
      other:folder("Other",leaf("http://example.net/"),folder(long+"more",leaf(site+"/2")))
    }})
    const result = readBookmarks(profile)
    assert.deepEqual(result.rows, [
      {url:site,title:"Guide",folder:"Work / Research"},
      {url:"http://example.net/",title:"Guide",folder:""},
      {url:site+"/2",title:"Guide",folder:long}
    ])
    assert.equal(result.skipped,10)
  `);
});

test("history reports missing, locked and corrupt files, preserves Pool and converts integer microseconds", () => {
  check(`
    const unavailable = () => assert.throws(() => readHistory(profile), {code:"HISTORY_UNAVAILABLE"})
    unavailable()
    assert.equal(existsSync(path),false)
    const source = new DatabaseSync(path)
    source.exec("CREATE TABLE urls(id INTEGER PRIMARY KEY,url TEXT,title TEXT); CREATE TABLE visits(id INTEGER PRIMARY KEY,url INTEGER,visit_time INTEGER)")
    const add = source.prepare("INSERT INTO urls VALUES(?,?,'Guide')")
    ;[site,...invalid].forEach((url,i) => add.run(i+1,url))
    source.exec("INSERT INTO visits(url,visit_time) SELECT id,13344473600123999 FROM urls")
    store.visit({url:site,title:"Today"})
    const before = store.search("")
    source.exec("BEGIN EXCLUSIVE")
    unavailable()
    assert.deepEqual(store.search(""),before)
    source.exec("ROLLBACK")
    assert.deepEqual(readHistory(profile),{rows:[{url:site,title:"Guide",time:1700000000123}], skipped:4})
    source.exec("INSERT INTO visits(url,visit_time) VALUES(1,NULL)")
    assert.equal(readHistory(profile).skipped,5)
    source.exec("WITH RECURSIVE t(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM t WHERE n<5100) INSERT INTO visits(url,visit_time) SELECT 1,13344473600124000+n*1000 FROM t")
    const recent = readHistory(profile)
    assert.equal(recent.rows.length,5000)
    assert.equal(recent.skipped,106)
    assert.equal(recent.rows[0].time,1700000005224)
    source.close()
    writeFileSync(path,"not sqlite")
    unavailable()
  `);
});

test("imports preserve local edits, unique visits, timestamps, ordering and exact undo keys", () => {
  check(`
    const local = {url:site,title:"Pool local",folder:"Keep"}
    store.save(local)
    store.visit(local)
    const today = store.search("")[0]
    const fresh = {url:site+"/other",title:"Pool new",folder:"Work"}
    const bookmarks = {rows:[{...local,title:"Replaced",folder:""},fresh,fresh],skipped:1}
    const old = {url:site,title:"Pool old",time:1700000000123}
    const newer = {...old,time:old.time+1}
    const tied = {...old,url:fresh.url}
    const history = {rows:[newer,old,old,tied,{...today,title:"Duplicate"}],skipped:2}
    const result = store.importData(bookmarks,history)
    assert.deepEqual(result,{imported:4,skipped:7,bookmarkUrls:[fresh.url],historyRowIds:[2,3,4]})
    assert.deepEqual(store.importData(bookmarks,history),{imported:0,skipped:11,bookmarkUrls:[],historyRowIds:[]})
    assert.deepEqual(store.bookmarks.map(b=>({...b})),[fresh,local])
    for (const q of ["","pool"]) assert.deepEqual(store.search(q).map(v=>({...v})),[{...today},newer,tied,old])
    const unsafe = {rows:invalid.map(url=>({...local,url,time:123})),skipped:0}
    assert.deepEqual(store.importData(unsafe,unsafe),{imported:0,skipped:8,bookmarkUrls:[],historyRowIds:[]})
  `);
});

test("a write failure rolls back the whole import and releases its transaction", () => {
  check(`
    store.db.exec("CREATE TRIGGER fail BEFORE INSERT ON bookmarks WHEN new.title='Stop' BEGIN SELECT RAISE(ABORT,'stop import'); END")
    const row = {url:site,title:"Keep",folder:""}
    const input = {rows:[row,{...row,url:site+"/2",title:"Stop"}], skipped:0}
    assert.throws(()=>store.importData(input,{rows:[{...row,time:123}],skipped:0}),/stop import/)
    assert.deepEqual(store.bookmarks,[])
    assert.deepEqual(store.search(""),[])
    assert.equal(store.db.isTransaction,false)
    const visits = {rows:[{...row,time:123},{...row,time:124,title:{}}],skipped:0}
    assert.throws(()=>store.importData({rows:[row],skipped:0},visits))
    assert.deepEqual(store.bookmarks,[])
    assert.deepEqual(store.search(""),[])
    store.save(row)
    assert.equal(store.bookmarks.length,1)
  `);
});
