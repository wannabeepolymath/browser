import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("node:sqlite persists FTS, sessions, folders, grants and downloads, excludes internal pages and clears selectively", () => {
  const dir = mkdtempSync(join(tmpdir(), "browzer-store-"));
  try {
    const result = execFileSync(
      "node",
      [
        "--input-type=module",
        "-e",
        `
 import {Store} from './store.ts'
 import {defaults,preferences} from './model.ts'
 import assert from "node:assert/strict"
 const path=process.argv[1]
 const s=new Store(path)
 const a={url:"https://example.com/guide",title:"Café maps",folder:"Travel"}
 s.save(a);s.visit(a)
 const b={...a,url:"browzer://settings/"}
 s.save(b);s.visit(b)
 assert.equal(s.historyRevision,1)
 const empty={rows:[],skipped:0}, visits={rows:[{...a,time:1}],skipped:0}
 await s.importData(empty,visits,undefined,true)
 assert.equal(s.historyRevision,1)
 await s.importData(empty,visits)
 assert.equal(s.historyRevision,2)
 s.undo(s.runs[0].id)
 assert.equal(s.historyRevision,3)
 s.grant("https://example.com","camera","allow")
 s.grant("file:///tmp","camera","allow")
 assert.equal(s.fillTouchID,false)
 s.fillTouchID=true
 s.set("session",["test"])
 s.set("exemptHosts",["news.example"])
 const memory=[{id:crypto.randomUUID(),text:"Use metric units"}]
 s.set("memory",memory)
 s.set("prefs",{...defaults,chatMemory:true})
 s.transfer({id:"one",name:"one",path:"/tmp/one",state:"progressing",received:3,total:5})
 s.transfer({id:"two",name:"two",path:"/tmp/two",state:"completed",received:4,total:4})
 assert.deepEqual(s.downloads.map(d=>d.id),["two","one"])
 s.transfer({id:"one",name:"one",path:"/tmp/one",state:"paused",received:4,total:5})
 assert.deepEqual(s.downloads.map(d=>[d.id,d.state,d.received]),[["two","completed",4],["one","paused",4]])
 s.db.close()
 const reopened=new Store(path)
 assert.equal(reopened.search("cafe map")[0].url,a.url)
 assert.equal(reopened.search('" OR *').length,0)
 assert.equal(reopened.search("").length,1)
 assert.equal(reopened.grants.length,1)
 assert.equal(reopened.downloads[1].state,"interrupted")
 assert.deepEqual(reopened.get("session"),["test"])
 assert.deepEqual(reopened.get("exemptHosts"),["news.example"])
 assert.equal(preferences.parse(reopened.get("prefs")).chatMemory,true)
 assert.deepEqual(reopened.get("memory"),memory)
 reopened.grant("https://example.com","camera")
 assert.equal(reopened.grants.length,0)
 reopened.clear()
 assert.equal(reopened.fillTouchID,true)
 assert.equal(reopened.historyRevision,1)
 assert.equal(reopened.search("").length,0)
 assert.equal(reopened.downloads.length,0)
 assert.equal(reopened.get("session"),undefined)
 assert.equal(reopened.get("exemptHosts"),undefined)
 assert.equal(reopened.bookmarks.length,1)
 assert.equal(reopened.bookmarks[0].folder,"Travel")
 assert.deepEqual(reopened.get("memory"),memory)
 assert.equal(preferences.parse(reopened.get("prefs")).chatMemory,true)
 reopened.remove(a.url)
 assert.equal(reopened.bookmarks.length,0)
 const row={url:a.url,title:a.title,time:123}
 await reopened.importData(empty,{rows:[row,{...row,url:"https://elsewhere.test/",title:"Journal"}],skipped:0})
 reopened.visit(a)
 const [latest,older]=reopened.search("cafe map")
 const revision=reopened.historyRevision
 for (const change of [{url:a.url+"/other"},{time:124},{title:"Other"},{rowid:99}])
   reopened.deleteVisit({...older,...change})
 assert.equal(reopened.historyRevision,revision)
 reopened.deleteVisit(older)
 assert.equal(reopened.historyRevision,revision+1)
 assert.deepEqual(reopened.search("cafe map"),[latest])
 reopened.deleteVisit(latest)
 assert.deepEqual(reopened.search("cafe map"),[])
 reopened.db.prepare("INSERT INTO history(rowid,url,title,time) VALUES(?,?,?,?)").run(older.rowid,a.url,a.title,456)
 reopened.deleteVisit(older)
 reopened.undo(reopened.runs[0].id)
 assert.equal(reopened.search("cafe map")[0].time,456)
 assert.deepEqual(reopened.search("Journal"),[])
 reopened.db.close()
 console.log("passed")
 `,
        join(dir, "db"),
      ],
      { cwd: import.meta.dir, encoding: "utf8" },
    );
    expect(result.trim()).toBe("passed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("profile hints survive restart and retire independently on import, connection or dismissal", () => {
  const dir = mkdtempSync(join(tmpdir(), "browzer-hints-"));
  try {
    execFileSync(
      "node",
      [
        "--input-type=module",
        "-e",
        `
      import {Store} from './store.ts'
      import {defaults, preferences} from './model.ts'
      import assert from "node:assert/strict"
      const path=process.argv[1]
      const s=new Store(path)
      const entry={url:"https://example.com/guide",title:"Guide",folder:"Travel"}
      const p={...defaults}
      s.updateHints(p,false)
      assert.deepEqual(p.hints,["import","agents"])
      s.visit(entry)
      s.updateHints(p,false)
      assert.deepEqual(p.hints,["import","agents"])
      s.updateHints({...defaults},false)
      assert.deepEqual(s.get("prefs").hints,[])
      const linked={...p}
      s.updateHints(linked,true)
      assert.deepEqual(linked.hints,["import"])
      await s.importData({rows:[entry],skipped:0},{rows:[],skipped:0})
      s.updateHints(p,false)
      assert.deepEqual(p.hints,["agents"])
      s.undo(s.runs[0].id)
      s.updateHints(p,false)
      assert.deepEqual(p.hints,["agents"])
      assert.equal(preferences.parse({...p,agentPreset:undefined}).agentPreset,"balanced")
      s.set("prefs",{...p,hints:[],agentPreset:"performance"})
      s.db.close()
      const reopened=new Store(path)
      const saved=preferences.parse(reopened.get("prefs"))
      assert.equal(saved.agentPreset,"performance")
      reopened.updateHints(saved,false)
      assert.deepEqual(saved.hints,[])
      reopened.db.close()
    `,
        join(dir, "db"),
      ],
      { cwd: import.meta.dir },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("History filters whole local calendar days before paging, including clock changes", () => {
  execFileSync(
    "node",
    [
      "--input-type=module",
      "-e",
      `
      import {Store} from "./store.ts"
      import assert from "node:assert/strict"
      const s=new Store(":memory:")
      const insert=s.db.prepare("INSERT INTO history VALUES(?,?,?)")
      const add=(time,title="Trail guide")=>insert.run("https://walks.example/map",title,time)
      for(const [day,next] of [["2026-03-08","2026-03-09"],["2026-11-01","2026-11-02"]]){
        const start=Date.parse(day+"T00:00:00"), end=Date.parse(next+"T00:00:00")
        add(start-1)
        add(start)
        add(end-1,"Map")
        add(end)
        for(let n=1;n<=500;n++)add(start+n)
        const first=s.historyPage({day,q:"trail"})
        assert.equal(first.rows.length,500)
        assert.equal(first.more,true)
        assert.equal(first.rows[0].time,start+500)
        const rest=s.historyPage({day,q:"trail",after:first.rows.at(-1)})
        assert.deepEqual(rest.rows.map(v=>v.time),[start])
        assert.equal(rest.more,false)
        assert.equal(s.historyPage({day,q:""}).rows[0].time,end-1)
        assert.equal(s.historyPage({day,q:"ocean"}).rows.length,0)
      }
      s.db.close()
      `,
    ],
    { cwd: import.meta.dir, env: { ...process.env, TZ: "America/New_York" } },
  );
});

test("History pages tied visits and search matches by time and rowid across edits", () => {
  execFileSync(
    "node",
    [
      "--input-type=module",
      "-e",
      `
    import {Store} from "./store.ts"
    import assert from "node:assert/strict"
    const s=new Store(":memory:")
    const add=s.db.prepare("INSERT INTO history VALUES(?,?,?)")
    const visit=(n,time=100,title="Archive")=>add.run("https://library.test/"+n,title+" "+n,time)
    const page=(q="",after)=>s.historyPage({q,after})
    const ids=p=>p.rows.map(v=>v.rowid)
    for(let n=1;n<=500;n++) visit(n)
    assert.equal(page().rows.length,500)
    assert.equal(page().more,false)
    visit(501)
    const first=page(), last=first.rows.at(-1)
    assert.equal(first.more,true)
    assert.deepEqual(ids(first),Array.from({length:500},(_,i)=>501-i))
    const tail=page("",last)
    assert.deepEqual(ids(tail),[1])
    assert.equal(tail.more,false)
    visit(502,101,"Journal")
    assert.deepEqual(ids(page("",last)),[1])
    s.deleteVisit(first.rows[0])
    s.deleteVisit(last)
    assert.deepEqual(ids(page("",last)),[1])
    visit(503,99,"Journal")
    visit(504,98)
    visit(505,97)
    const found=page("arch")
    assert.equal(found.more,true)
    assert.equal(found.rows.length,500)
    assert.equal(found.rows.at(-1).rowid,504)
    assert.deepEqual(ids(page("arch",found.rows.at(-1))),[505])
    assert.deepEqual(ids(page("arch",last)),[1,504,505])
    assert.deepEqual(ids(page("",last)),[1,503,504,505])
    s.db.close()
    `,
    ],
    { cwd: import.meta.dir },
  );
});
