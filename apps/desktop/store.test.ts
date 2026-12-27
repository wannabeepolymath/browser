import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("node:sqlite persists FTS, sessions, folders, grants and downloads, excludes internal pages and clears selectively", () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-store-"));
  try {
    const result = execFileSync(
      "node",
      [
        "--input-type=module",
        "-e",
        `
 import {Store} from './store.ts'
 import assert from "node:assert/strict"
 const path=process.argv[1]
 const s=new Store(path)
 const a={url:"https://example.com/guide",title:"Café maps",folder:"Travel"}
 s.save(a);s.visit(a)
 const b={...a,url:"pool://settings/"}
 s.save(b);s.visit(b)
 s.grant("https://example.com","camera","allow")
 s.grant("file:///tmp","camera","allow")
 s.set("session",["test"])
 s.transfer({id:"one",name:"one",path:"/tmp/one",state:"progressing",received:3,total:5})
 s.db.close()
 const reopened=new Store(path)
 assert.equal(reopened.search("cafe map")[0].url,a.url)
 assert.equal(reopened.search('" OR *').length,0)
 assert.equal(reopened.search("").length,1)
 assert.equal(reopened.grants.length,1)
 assert.equal(reopened.downloads[0].state,"interrupted")
 assert.deepEqual(reopened.get("session"),["test"])
 reopened.grant("https://example.com","camera")
 assert.equal(reopened.grants.length,0)
 reopened.clear()
 assert.equal(reopened.search("").length,0)
 assert.equal(reopened.downloads.length,0)
 assert.equal(reopened.get("session"),undefined)
 assert.equal(reopened.bookmarks.length,1)
 assert.equal(reopened.bookmarks[0].folder,"Travel")
 reopened.remove(a.url)
 assert.equal(reopened.bookmarks.length,0)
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
