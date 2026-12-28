import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerPrompt } from "../scripts/notary-prompt";

test("only answer a secure terminal prompt once and redact terminal output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "browzer-prompt-"));
  const cmd = join(dir, "submit");
  const log: string[] = [];
  const submit = (value: string, mode = "ask") =>
    answerPrompt([cmd, mode], value, (line) => log.push(line), mode === "wait" ? 100 : 2000);
  try {
    writeFileSync(
      cmd,
      `#!/bin/sh
exec </dev/tty >/dev/tty
{ echo "$0 $*"; env; } >>"$0.record"
stty -echo
if [ "$1" = wait ]; then read -r unused; exit 1; fi
printf 'App-specific PassWord: '
read -r answer
echo attempt >>"$0.record"
echo "$answer"
if [ "$answer" != 'fake-good' ]; then printf 'Password: '; read -r unused; exit 1; fi
echo Accepted
`,
      { mode: 0o700 },
    );
    expect(await submit("fake-good")).toContain("Accepted");
    await expect(submit("fake-bad")).rejects.toThrow("twice");
    await expect(submit("fake-wait", "wait")).rejects.toThrow("Timed out");
    const record = readFileSync(`${cmd}.record`, "utf8");
    expect(record.match(/^attempt$/gm)).toHaveLength(2);
    expect(log.join("")).toContain("[redacted]");
    expect(record + log.join("")).not.toMatch(/fake-|APPLE_APP_PASSWORD/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
