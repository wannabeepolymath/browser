// ponytail: remove this local type when bun-types catches up with the pinned Bun runtime.
type Terminal = { write(text: string): void; close(): void };

export async function answerPrompt(cmd: string[], password: string, log = console.log, ms = 30000) {
  const { HOME, TMPDIR, DEVELOPER_DIR } = process.env;
  let output = "";
  let answered = 0;
  let failure = "";
  const stop = (reason: string) => {
    failure = reason;
    child.kill("SIGKILL");
  };
  const options = {
    env: { HOME, TMPDIR, DEVELOPER_DIR, PATH: "/usr/bin:/bin" },
    terminal: {
      data(tty: Terminal, bytes: Uint8Array) {
        output += Buffer.from(bytes).toString();
        if (failure || !/\bpassword\b[^:\r\n]*:\s*$/i.test(output.slice(answered))) return;
        if (answered) return stop("Apple asked for the password twice. Check APPLE_APP_PASSWORD.");
        answered = output.length;
        clearTimeout(timer);
        tty.write(`${password}\n`);
      },
    },
  };
  const child = Bun.spawn(cmd, options) as Bun.Subprocess & { terminal: Terminal };
  const timer = setTimeout(() => stop("Timed out waiting for Apple's password prompt."), ms);
  const code = await child.exited;
  clearTimeout(timer);
  child.terminal.close();
  // Redact after joining chunks, even if the terminal echoed a split password.
  const safe = output.replaceAll(password, "[redacted]").trim();
  if (safe) log(safe);
  if (failure || !answered)
    throw Error(
      `${failure || "No password prompt appeared."} Run xcrun notarytool store-credentials once and export APPLE_KEYCHAIN_PROFILE instead.`,
    );
  if (code !== 0) throw Error(safe || "notarytool failed");
  return safe;
}
