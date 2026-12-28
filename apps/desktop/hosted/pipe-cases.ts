import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import type { Duplex } from "node:stream";
import { app, BrowserWindow } from "electron";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { fromDesktop, fromService, pipeReader } from "../driver-pipe.ts";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { hostedDriver } from "./driver.ts";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { driverEndpoint } from "./endpoint.ts";

export async function checkClicks(root: string) {
  const cwd = join(import.meta.dirname, "../../..");
  const child = spawn(
    join(cwd, "node_modules/.bin/bun"),
    ["test", "--timeout", "30000", "tests/click-contract.test.ts"],
    {
      cwd,
      env: { ...process.env, BROWZER_HOSTED_CONTRACT: "1" },
      stdio: ["ignore", "inherit", "inherit", "pipe", "pipe"],
    },
  );
  console.log("Click contract PID", child.pid);
  const exited = once(child, "exit");
  const pipe = child.stdio[3] as Duplex;
  const probe = child.stdio[4] as Duplex;
  const fail = () => {
    throw Error("Click contract disconnected");
  };
  const endpoint = driverEndpoint(pipe, fail, (path, options) =>
    hostedDriver(join(root, basename(path)), options),
  );
  pipe.on(
    "data",
    pipeReader(fromService, (line) => assert.equal(line, "ready"), endpoint.receive, fail),
  );
  pipe.write("test\n");
  // Separate inherited descriptor for independent observations, never a driver operation.
  createInterface({ input: probe }).on("line", async (line) => {
    const [win] = BrowserWindow.getAllWindows();
    assert(win);
    const { source, init } = JSON.parse(line);
    const value = init
      ? await win.webContents.debugger.sendCommand("Page.addScriptToEvaluateOnNewDocument", {
          source,
        })
      : await win.webContents.executeJavaScript(source);
    probe.write(`${JSON.stringify(value ?? null)}\n`);
  });
  try {
    const [code] = await exited;
    assert.equal(code, 0, "Hosted click contract");
  } finally {
    await endpoint.close();
  }
}

export async function checkPipe(root: string, dir: string) {
  for (const mode of ["normal", "unsolicited", "eof", "killed"]) {
    const child = spawn(
      join(import.meta.dirname, "../../../node_modules/.bin/bun"),
      [join(import.meta.dirname, "../pipe-child.ts"), mode],
      { stdio: ["pipe", "pipe", "inherit"] },
    );
    assert(child.pid);
    console.log("Pipe child", mode, child.pid);
    appendFileSync(join(dir, "pids"), `${child.pid}\n`);
    const exited = once(child, "exit");
    const fail = () => {
      throw Error("unexpected driver disconnect");
    };
    const endpoint = driverEndpoint(child.stdin, fail, (path, options) =>
      hostedDriver(join(root, basename(path)), options),
    );
    let attempt = 0,
      resolves = 0,
      huge = true;
    let held: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    // Hold the actual CDP reply until the endpoint processes the child's cancel.
    if (mode === "normal")
      app.once("web-contents-created", (_, wc) => {
        const send = wc.debugger.sendCommand.bind(wc.debugger);
        wc.debugger.sendCommand = async (method, params, session) => {
          // Let the child read and close a sibling before the very first edit reaches Chromium.
          if (method === "Input.insertText") {
            held = Promise.withResolvers<void>();
            writeFileSync(join(dir, "editing"), "");
            await held.promise;
          }
          const data = await send(method, params, session);
          if (
            huge &&
            method === "Runtime.evaluate" &&
            params?.expression === "document.body.innerText"
          ) {
            huge = false;
            data.result.value = "x".repeat(fromDesktop.limit);
          }
          if (
            (attempt === 1 && method === "DOM.resolveNode" && ++resolves === 2) ||
            (attempt === 3 && method === "DOM.getContentQuads") ||
            (attempt === 4 &&
              method === "Input.dispatchMouseEvent" &&
              params?.type === "mousePressed")
          ) {
            held = Promise.withResolvers<void>();
            writeFileSync(join(dir, `point${attempt}`), "");
            await held.promise;
          }
          return data;
        };
      });
    child.stdout.on(
      "data",
      pipeReader(
        fromService,
        (ready) => assert.equal(ready, "ready"),
        (message) => {
          if (message.op === "activate") attempt++;
          if (mode !== "normal" && message.op === "execute" && message.action.kind === "text") {
            if (mode === "unsolicited")
              child.stdin.write(
                JSON.stringify({ v: 1, id: crypto.randomUUID(), result: null, dispatched: false }) +
                  "\n",
              );
            if (mode === "eof") child.stdin.end();
            if (mode === "killed") process.kill(process.pid, "SIGKILL");
            return;
          }
          endpoint.receive(message);
          if (message.op === "cancel" || message.op === "closePage") held?.resolve();
        },
        fail,
      ),
    );
    child.stdin.write("test\n");
    try {
      const [code] = await exited;
      assert.equal(code, 0, mode);
    } finally {
      await endpoint.close();
      child.stdin.end();
    }
    assert.equal(BrowserWindow.getAllWindows().length, 0);
    assert.deepEqual(readdirSync(root), []);
    console.log("PASS pipe", mode);
  }
}
