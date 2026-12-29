import { afterEach } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

export function fakeAgent(script: string, name = "codex") {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "chat-")));
  dirs.push(cwd);
  const file = join(cwd, name);
  writeFileSync(file, `#!${process.execPath}\n${script}`, { mode: 0o700 });
  return { cwd, file };
}
