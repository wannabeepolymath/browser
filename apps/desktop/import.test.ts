import { test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Use the same node:sqlite driver as the desktop store, in a disposable profile.
function check(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "browzer-import-"));
  try {
    execFileSync(
      "node",
      [
        "--input-type=module",
        "-e",
        `
        import assert from "node:assert/strict"
        import {mkdirSync, writeFileSync, existsSync, symlinkSync, chmodSync, unlinkSync} from "node:fs"
        import {DatabaseSync} from "node:sqlite"
        import {join} from "node:path"
        import {Store} from "./store.ts"
        import {roots, listProfiles, readBookmarks, readHistory, browserImport} from "./import.ts"
        const root = process.argv[1], profile = join(root, "Default")
        mkdirSync(profile)
        const path = join(profile, "History")
        const json = (name, value) => writeFileSync(join(root,name), JSON.stringify(value))
        const store = new Store(join(root, "browzer.sqlite"))
        const site = "https://example.org/browzer"
        const invalid = ["browzer://settings/", "file:///tmp/a", "https://a:b@example.org/", "broken"]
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

test("history reports missing, locked and corrupt files, preserves Browzer and converts integer microseconds", () => {
  check(`
    const unavailable = () => assert.rejects(() => readHistory(profile), {code:"HISTORY_UNAVAILABLE"})
    await unavailable()
    assert.equal(existsSync(path),false)
    const source = new DatabaseSync(path)
    source.exec("CREATE TABLE urls(id INTEGER PRIMARY KEY,url TEXT,title TEXT); CREATE TABLE visits(id INTEGER PRIMARY KEY,url INTEGER,visit_time INTEGER)")
    const add = source.prepare("INSERT INTO urls VALUES(?,?,'Guide')")
    ;[site,...invalid].forEach((url,i) => add.run(i+1,url))
    source.exec("INSERT INTO visits(url,visit_time) SELECT id,13344473600123999 FROM urls")
    store.visit({url:site,title:"Today"})
    const before = store.search("")
    source.exec("BEGIN EXCLUSIVE")
    await unavailable()
    assert.deepEqual(store.search(""),before)
    source.exec("ROLLBACK")
    assert.deepEqual(await readHistory(profile),{rows:[{url:site,title:"Guide",time:1700000000123}], skipped:4})
    source.exec("INSERT INTO visits(url,visit_time) VALUES(1,NULL)")
    assert.equal((await readHistory(profile)).skipped,5)
    source.exec("WITH RECURSIVE t(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM t WHERE n<100100) INSERT INTO visits(url,visit_time) SELECT 1,13344473600124000+n*1000 FROM t")
    await assert.rejects(()=>readHistory(profile,()=>{throw new DOMException("Stop","AbortError")}),{name:"AbortError"})
    const recent = await readHistory(profile)
    assert.equal(recent.rows.length,100000)
    assert.equal(recent.skipped,106)
    assert.equal(recent.rows[0].time,1700000100224)
    source.close()
    writeFileSync(path,"not sqlite")
    await unavailable()
  `);
});

test("imports preserve local edits, unique visits, timestamps, ordering and exact undo keys", () => {
  check(`
    const local = {url:site,title:"Browzer local",folder:"Keep"}
    store.save(local)
    store.visit(local)
    const today = store.search("")[0]
    const fresh = {url:site+"/other",title:"Browzer new",folder:"Work"}
    const bookmarks = {rows:[{...local,title:"Replaced",folder:""},fresh,fresh],skipped:1}
    const old = {url:site,title:"Browzer old",time:1700000000123}
    const newer = {...old,time:old.time+1}
    const tied = {...old,url:fresh.url}
    const history = {rows:[newer,old,{...old,title:"Replaced"},tied,{...today,title:"Duplicate"}],skipped:2}
    const result = await store.importData(bookmarks,history)
    assert.deepEqual(result,{imported:4,skipped:7,bookmarkUrls:[fresh.url],historyRowIds:[2,3,4]})
    assert.deepEqual(await store.importData(bookmarks,history),{imported:0,skipped:11,bookmarkUrls:[],historyRowIds:[]})
    assert.deepEqual(store.bookmarks.map(b=>({...b})),[fresh,local])
    for (const q of ["","browzer"]) assert.deepEqual(store.search(q).map(v=>({...v})),[{...today},{...newer,rowid:2},{...tied,rowid:4},{...old,rowid:3}])
    const unsafe = {rows:invalid.map(url=>({...local,url,time:123})),skipped:0}
    assert.deepEqual(await store.importData(unsafe,unsafe),{imported:0,skipped:8,bookmarkUrls:[],historyRowIds:[]})
  `);
});

test("a write failure rolls back the whole import and releases its transaction", () => {
  check(`
    store.db.exec("CREATE TRIGGER fail BEFORE INSERT ON bookmarks WHEN new.title='Stop' BEGIN SELECT RAISE(ABORT,'stop import'); END")
    const row = {url:site,title:"Keep",folder:""}
    const input = {rows:[row,{...row,url:site+"/2",title:"Stop"}], skipped:0}
    await assert.rejects(()=>store.importData(input,{rows:[{...row,time:123}],skipped:0}),/stop import/)
    assert.deepEqual(store.bookmarks,[])
    assert.deepEqual(store.search(""),[])
    assert.equal(store.db.isTransaction,false)
    const visits = {rows:[{...row,time:123},{...row,time:124,title:{}}],skipped:0}
    await assert.rejects(()=>store.importData({rows:[row],skipped:0},visits))
    assert.deepEqual(store.bookmarks,[])
    assert.deepEqual(store.search(""),[])
    store.save(row)
    assert.equal(store.bookmarks.length,1)
  `);
});

test("browser import lists only local fixtures, rejects path escapes and supports preview and undo", () => {
  check(`
    const chrome = join(root,"Google","Chrome")
    const good = join(chrome,"Default")
    mkdirSync(good,{recursive:true})
    const data = {roots:{bar:{type:"folder",children:[site,site+"/2",site+"/3"].map(url=>({type:"url",name:"Guide",url}))}}}
    json("Google/Chrome/Default/Bookmarks",data)
    json("Default/Bookmarks",data)
    symlinkSync(profile,join(chrome,"Profile 2"))
    symlinkSync(join(profile,"Bookmarks"),join(good,"History"))
    const request = {op:"import",browser:"Chrome",dir:"Default",bookmarks:true,history:false}
    const run = changes => browserImport(store,root,{...request,...changes},()=>{})
    assert.deepEqual((await browserImport(store,root,{op:"list"},()=>{})).browsers,["Chrome"])
    for(const dir of ["../..",profile,"Profile 2","../Chrome/Default"])
      assert.ok((await run({dir})).error)
    assert.match((await run({browser:"constructor"})).error,/Choose a browser/)
    assert.ok((await run({history:"yes"})).error)
    assert.ok((await browserImport(store,root,{op:"undo",id:"bad"},()=>{})).error)
    assert.deepEqual((await browserImport(store,root,{op:"profiles",browser:"Chrome"},()=>{})).profiles,[{dir:"Default",name:"Default"}])
    assert.ok((await run({history:true})).error.includes("linked files"))
    assert.ok((await run({bookmarks:false})).error)
    assert.ok((await run({path:profile})).error)
    assert.ok((await run({browser:"Brave"})).error)
    mkdirSync(join(profile,"User Data","Default"),{recursive:true})
    json("Default/User Data/Default/Bookmarks",data)
    symlinkSync(profile,join(root,"Arc"))
    assert.ok((await run({browser:"Arc"})).error)
    assert.deepEqual((await browserImport(store,root,{op:"list"},()=>{})).browsers,["Chrome"])
    unlinkSync(join(good,"History"))
    const locked = new DatabaseSync(join(good,"History"))
    locked.exec("CREATE TABLE urls(id INTEGER PRIMARY KEY,url TEXT,title TEXT); CREATE TABLE visits(url INTEGER,visit_time INTEGER); BEGIN EXCLUSIVE")
    assert.equal((await run({history:true})).error,"Quit Chrome and try again.")
    locked.exec("ROLLBACK; INSERT INTO urls VALUES(1,'https://example.org/account','Account'); INSERT INTO visits VALUES(1,13344473600123999)")
    locked.close()
    if(process.getuid()!==0){
      chmodSync(join(good,"History"),0)
      try{assert.match((await run({history:true})).error,/Full Disk Access/)}
      finally{chmodSync(join(good,"History"),0o600)}
    }
    assert.deepEqual((await run({history:true,bookmarks:false,op:"preview"})).counts,{bookmarks:0,visits:1,newBookmarks:0,newVisits:1})
    assert.deepEqual(store.bookmarks,[])
    const abort=()=>{throw new DOMException("Stop","AbortError")}
    assert.deepEqual(await browserImport(store,root,request,abort),{})
    assert.equal(store.runs.length,0)
    store.save({url:site,title:"Mine",folder:"Saved"})
    const preview=await run({op:"preview"})
    assert.deepEqual(preview.counts,{bookmarks:3,visits:0,newBookmarks:2,newVisits:0})
    assert.equal(store.bookmarks.length,1)
    const result=await run({})
    assert.equal(result.runs[0].imported,2)
    assert.equal(result.runs[0].skipped,1)
    assert.deepEqual(Object.keys(result.runs[0]).sort(),["id","imported","label","skipped"])
    assert.deepEqual((await run({op:"preview"})).counts,{bookmarks:3,visits:0,newBookmarks:0,newVisits:0})
    assert.deepEqual((await run({})).runs,result.runs)
    assert.equal(store.runs.length,1)
    store.save({url:site+"/2",title:"Changed",folder:"Keep"})
    await browserImport(store,root,{op:"undo",id:result.runs[0].id},()=>{})
    assert.deepEqual(store.bookmarks.map(b=>b.title),["Changed","Mine"])
  `);
});

test("later failure and cancellation remove completed batches, leaving other browsing untouched", () => {
  check(`
    const row = {url:site,title:"Local"}
    const bookmarks={rows:[{...row,folder:""}],skipped:0}
    const history={rows:Array.from({length:2300},(_,time)=>({...row,time})),skipped:0}
    const count=()=>store.db.prepare("SELECT count(*) AS n FROM history").get().n
    store.visit(row)
    await assert.rejects(()=>store.importData(bookmarks,history,()=>{
      if(count()>1) {store.visit(row); throw Error("Cancelled")}
    }),/Cancelled/)
    assert.equal(count(),2)
    assert.deepEqual(store.bookmarks,[])
    history.rows[2100].title={}
    await assert.rejects(()=>store.importData(bookmarks,history))
    assert.equal(count(),2)
    assert.deepEqual(store.bookmarks,[])
    history.rows[2100].title="Valid"
    const seen=[]
    await store.importData(bookmarks,history,n=>seen.push(n))
    assert.deepEqual(seen.filter(Boolean),[43,86])
    assert.equal(count(),2302)
    store.undo(crypto.randomUUID())
    assert.equal(count(),2302)
    store.undo(store.runs.at(-1).id)
    assert.equal(count(),2)
    assert.deepEqual(store.bookmarks,[])
    await store.importData(bookmarks,history)
    const reused = store.runs.at(-1).historyRowIds[0]
    store.clear()
    store.db.prepare("INSERT INTO history(rowid,url,title,time) VALUES(?,?,?,?)").run(reused,site,"Later",4567)
    store.visit(row)
    store.remove(site)
    assert.deepEqual(store.runs.at(-1).bookmarkUrls,[])
    store.save({...row,folder:""})
    store.undo(store.runs.at(-1).id)
    assert.equal(count(),2)
    assert.equal(store.bookmarks.length,1)
  `);
});

test("Safari Reading List keeps escaped text, web URLs, existing edits and Undo", () => {
  check(`
    const file = join(root,"Safari.html")
    const run = () => browserImport(store,root,{op:"file"},()=>{},async()=>file)
    store.save({url:site,title:"Mine",folder:"Keep"})
    writeFileSync(file,\`<!DOCTYPE NETSCAPE-Bookmark-file-1>
      <DL><p><DT><H3 FOLDED>Reading List</H3><DL><p>
      <DT><A HREF="\${site}">Changed</A>
      <DT><A HREF="https://example.org/?a=1&amp;b=2">&lt;img src=x&gt; &#x1F4DA; &#233; 日本語</A>
      <DT><A HREF="https://example.org/?a=1&amp;b=2">Later</A>
      </DL><p></DL>\`)
    const result = await run()
    assert.deepEqual(result.file,{added:1,duplicates:2,skipped:0})
    assert.deepEqual(store.bookmarks.map(b=>({...b})),[
      {url:"https://example.org/?a=1&b=2",title:"<img src=x> 📚 é 日本語",folder:"Reading List"},
      {url:site,title:"Mine",folder:"Keep"}])
    assert.deepEqual((await run()).file,{added:0,duplicates:3,skipped:0})
    await browserImport(store,root,{op:"undo",id:result.runs[0].id},()=>{})
    assert.deepEqual(store.bookmarks.map(b=>b.title),["Mine"])
  `);
});

test("Firefox toolbar and menu keep paths and count unsupported links", () => {
  check(`
    const file = join(root,"firefox.htm")
    const bad = ["javascript:void(0)","file:///a","data:,a","place:sort=1","about:blank","https://u:p@test.org"]
    writeFileSync(file,\`<dl><p><dt><h3 personal_toolbar_folder="true">Toolbar</h3><dl>
      <dt><a href="https://feed.org" feedurl="https://feed.org/rss">Feed</a>
      <dt><h3>Work &amp; Play</h3><dl><dt><h3>資料</h3><dl>
      <dt><a add_date=123 href=http://example.net/>A &quot;quote&quot; &amp; &#39;B&#39;</a>
      <dd>Notes with <a href="https://notes.org/">a link</a>
      </dl></dl></dl><dt><h3>Menu</h3><dl><dt><a href='\${site}'></a>
      \${bad.map(url=>'<dt><a href="'+url+'">skip</a>').join("")}</dl></dl>\`)
    const result = await browserImport(store,root,{op:"file"},()=>{},async()=>file)
    assert.deepEqual(result.file,{added:2,duplicates:0,skipped:6})
    assert.deepEqual(store.bookmarks.map(b=>({...b})),[
      {url:site,title:site,folder:"Menu"},
      {url:"http://example.net/",title:\`A "quote" & 'B'\`,folder:"Toolbar / Work & Play / 資料"}])
  `);
});

test("Chromium HTML at 20 MB works, oversized, empty and unrelated files leave no changes", () => {
  check(`
    const file = join(root,"Bookmarks.HTML")
    const run = () => browserImport(store,root,{op:"file"},()=>{},async()=>file)
    const limit = 20*1024*1024
    const html = \`<DL><p><DT><H3>\${"x".repeat(85)}</H3><DL><p>
      <!-- <A HREF="https://comment.org">Ignored</A> -->
      <DT><A ICON="data:image/png;base64,x" HREF="\${site}">Site &#0;&#x110000;</A></DL></DL>\`
    assert.deepEqual(await browserImport(store,root,{op:"file"},()=>{},async()=>undefined),{})
    assert.match((await browserImport(store,root,{op:"file",path:file},()=>{},async()=>file)).error,/Choose a browser/)
    assert.match((await run()).error,/open/)
    writeFileSync(file,"<dl><dt><a href='about:blank'>Blank</a></dl>")
    assert.deepEqual((await run()).file,{added:0,duplicates:0,skipped:1})
    for (const text of ["",'<a href="https://example.org/">Page</a>',"<dl><a name=top>Top</a></dl>"]) {
      writeFileSync(file,text)
      assert.match((await run()).error,/No bookmarks/)
    }
    writeFileSync(file,html.padEnd(limit+1))
    assert.match((await run()).error,/20 MB/)
    assert.deepEqual(store.bookmarks,[])
    assert.deepEqual(store.runs,[])
    writeFileSync(file,html.padEnd(limit))
    const abort = () => { throw new DOMException("Stop","AbortError") }
    assert.deepEqual(await browserImport(store,root,{op:"file"},abort,async()=>file+".missing"),{})
    assert.deepEqual(store.bookmarks,[])
    assert.deepEqual((await run()).file,{added:1,duplicates:0,skipped:0})
    assert.equal(store.bookmarks[0].folder,"x".repeat(80))
    assert.equal(store.bookmarks[0].title,"Site ��")
  `);
});
