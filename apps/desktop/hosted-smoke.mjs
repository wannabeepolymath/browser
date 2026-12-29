// Run with bun apps/desktop/hosted-smoke.mjs on macOS.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import executablePath from "electron";
import { startFixtureServer } from "../../tests/fixtures/server.ts";
import { runWithProjectBun } from "../cli/runtime.ts";
import { gone, tree } from "./agent-smoke.mjs";

await runWithProjectBun(import.meta.path);

function networkFixtures() {
  const hits = [];
  const reviewed = [];
  const local = { hostname: "127.0.0.1", port: 0, development: false };
  const sink = Bun.serve({
    ...local,
    fetch(req, server) {
      const { pathname } = new URL(req.url);
      hits.push(`${req.method} ${pathname}`);
      if (server.upgrade(req)) return;
      const image = pathname.endsWith("/image");
      return new Response(
        image
          ? '<svg xmlns="http://www.w3.org/2000/svg" width="5" height="5"/>'
          : '<link rel="icon" href="data:,">ok',
        {
          headers: {
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "no-store",
            "Content-Type": image ? "image/svg+xml" : "text/html",
          },
        },
      );
    },
    websocket: {
      message(ws, text) {
        ws.send(text);
      },
    },
  });
  const source = Bun.serve({
    ...local,
    fetch(req, server) {
      const { pathname } = new URL(req.url);
      if (pathname === "/diagnostics")
        return new Response(
          `<!doctype html><link rel="icon" href="data:,"><input autofocus>
          <script>
            console.log("ready", location.href);
            onpointermove = () => { console.log("private"); document.title = "moved"; };
          </script>`,
          { headers: { "Content-Type": "text/html" } },
        );
      if (pathname === "/pipe")
        return new Response(
          `<!doctype html><link rel="icon" href="data:,">
          <button data-testid="purchase">Buy</button>
          <a data-testid="cross" href="${fixture.url}/article">Article</a>
          <a data-testid="link" href="/review/after">Next</a>
          <img width="100" height="100" alt="Map" usemap="#m" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='100' height='100'/%3E">
          <map name="m"><area data-testid="area" shape="rect" coords="0,0,100,100" href="/review/area" alt="Area"></map>`,
          { headers: { "Content-Type": "text/html" } },
        );
      if (pathname.startsWith("/review/")) {
        reviewed.push(`${req.method} ${pathname}`);
        if (pathname === "/review/redirect") return Response.redirect("/review/final", 307);
        if (pathname === "/review/blocked")
          return Response.redirect(`${sink.url.origin}/review/final`, 307);
      }
      if (pathname === "/slow-file") {
        server.timeout(req, 0);
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array(65536));
            },
          }),
          {
            headers: {
              "Content-Disposition": 'attachment; filename="slow.bin"',
              "Content-Type": "application/octet-stream",
            },
          },
        );
      }
      if (pathname === "/first" || pathname.startsWith("/first/"))
        return Response.redirect(pathname.replace("/first", "/last"), 307);
      if (pathname.startsWith("/last/"))
        return Response.redirect(sink.url.origin + pathname.slice(5), 307);
      if (pathname === "/worker.js" || pathname === "/sw.js")
        return new Response(
          `onmessage = e => {
          const result = fetch(e.data, {mode: "no-cors"}).then(() => true, () => false)
            .then(ok => e.ports[0].postMessage(ok));
          e.waitUntil?.(result);
        }`,
          { headers: { "Content-Type": "text/javascript" } },
        );
      return new Response('<!doctype html><link rel="icon" href="data:,"><body>source', {
        headers: { "Content-Type": "text/html" },
      });
    },
  });
  return { source, sink, hits, reviewed };
}

function checkSink(hits) {
  const expected = ["GET /allowed/socket"];
  for (const label of ["allowed", "safe-chain"]) {
    for (const name of ["document", "frame", "worker", "sw", "image", "fetch", "xhr"])
      expected.push(`GET /${label}/${name}`);
    for (const name of ["form", "beacon"]) expected.push(`POST /${label}/${name}`);
  }
  assert.deepEqual(hits.sort(), expected.sort());
  console.log("PASS sink received exactly the allowed requests", hits.length);
}

const downloadCount = () => readdirSync(join(homedir(), "Downloads")).length;
const before = downloadCount();
delete process.env.ELECTRON_RUN_AS_NODE;
const { source, sink, hits, reviewed } = networkFixtures();
const fixture = await startFixtureServer();
// A separate port makes a TCP connection observable even without an HTTP request.
let connections = 0;
const hint =
  process.argv.includes("--policy") &&
  Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        connections++;
        socket.end();
      },
      data() {},
    },
  });
// Write raw HTTP so Headers cannot merge duplicate spellings or recode the size fixture.
const raw =
  hint &&
  Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, data) {
        const key = data.toString().split(" ")[1];
        const bad = 'Permissions-Policy: camera=("unfinished';
        const legacy = "Feature-Policy: picture-in-picture *";
        const fields = {
          "/none": [],
          "/valid": ["Permissions-Policy: picture-in-picture=*, camera=()"],
          "/legacy": [legacy],
          "/bad": [bad, legacy],
          "/size": [bad, `Feature-Policy: camera ${"é".repeat(32760)}`],
          "/near": [bad, `Feature-Policy: camera ${"a".repeat(65520)}`],
          "/mixed": [bad, "Feature-Policy: camera 'none'", "feature-policy: picture-in-picture *"],
          "/modern": ["Permissions-Policy: camera=()", "permissions-policy: picture-in-picture=*"],
        };
        const head = ["HTTP/1.1 200 OK", "Content-Type: text/html", "Connection: close"];
        const page = '<link rel="icon" href="data:,"><video controls muted></video>';
        if (!Object.hasOwn(fields, key)) return socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.end([...head, ...fields[key], "", `<title>${key}</title>${page}`].join("\r\n"));
      },
    },
  });
const dir = mkdtempSync(join(tmpdir(), "browzer-hosted-"));
const probe = spawn("swift", [join(import.meta.dir, "../../tests/desktop.swift")], {
  stdio: ["pipe", "pipe", "inherit"],
});
const closed = once(probe, "close");
const samples = [];
const lines = createInterface({ input: probe.stdout });
const pids = new Set([probe.pid]);
const pipe = process.argv.includes("--pipe");
const clicks = process.argv.includes("--click-contract");
const routing = process.argv.find((arg) =>
  ["--shared-host", "--request-router", "--shared-sites", "--shared-journey"].includes(arg),
);
const children = join(dir, "pids");
const failure = Promise.withResolvers();
let stage = "desktop probe";
const watchdog = setTimeout(
  () => failure.reject(Error(`Hosted smoke timed out during ${stage}`)),
  clicks ? 300000 : 120000, // 170 click cases take ~115 s on a busy machine
);
const wait = (task) => Promise.race([task, failure.promise]);
async function waitForLoad() {
  stage = "load wait (one-minute load must be at most 40)";
  while (loadavg()[0] > 40) await wait(Bun.sleep(2500));
}
function recordChildren() {
  if (pipe && existsSync(children))
    for (const id of readFileSync(children, "utf8").trim().split("\n"))
      if (Number(id) > 1) pids.add(Number(id));
}
probe.stdin.on("error", failure.reject);
let monitor;
console.log("Bun, Swift, profile", process.pid, probe.pid, dir);
try {
  assert(
    await wait(Promise.race([once(lines, "line"), closed.then(() => false)])),
    "Desktop probe failed",
  );
  if (pipe) {
    const { baseline } = await wait(import("./pipe-child.ts"));
    await waitForLoad();
    stage = "headless baseline";
    const { pid, results } = await wait(baseline(fixture.url, source.url.origin));
    await wait(gone([pid]));
    process.env.BROWZER_BASELINE = results;
    await waitForLoad();
  }
  if (clicks) await waitForLoad();
  stage = "Electron";
  const child = Bun.spawn(
    [
      executablePath,
      join(import.meta.dir, "hosted-check.ts"),
      ...(process.argv.includes("--empty") ? ["--empty"] : []),
      ...(process.argv.includes("--policy") ? ["--policy"] : []),
      ...(process.argv.includes("--driver") ? ["--driver"] : []),
      ...(pipe ? ["--pipe"] : []),
      ...(clicks ? ["--click-contract", "--use-mock-keychain", "--password-store=basic"] : []),
      ...(process.argv.includes("--drafts") ? ["--drafts"] : []),
      ...(routing ? [routing, "--use-mock-keychain", "--password-store=basic"] : []),
      "--use-fake-device-for-media-stream",
      "--disable-audio-output",
      "--no-error-dialogs",
      "--no-proxy-server",
      routing === "--shared-sites"
        ? "--host-resolver-rules=MAP frame.localhost 127.0.0.1, MAP assets.localhost 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"
        : routing === "--shared-journey"
          ? "--host-resolver-rules=MAP 192.0.2.1 127.0.0.1, MAP 192.0.2.2 127.0.0.1, MAP * ~NOTFOUND"
          : routing
            ? "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"
            : "--host-resolver-rules=MAP 10.20.30.40 127.0.0.1",
      `--user-data-dir=${dir}`,
    ],
    {
      env: {
        ...process.env,
        NODE_OPTIONS: "--experimental-transform-types",
        BROWZER_SMOKE_DIR: dir,
        BROWZER_FIXTURE: fixture.url,
        BROWZER_RAW: raw ? `http://127.0.0.1:${raw.port}` : "",
        BROWZER_HINT: hint ? `http://127.0.0.1:${hint.port}` : "",
        BROWZER_SOURCE: source.url.origin,
        BROWZER_SINK: sink.url.origin,
      },
      stdin: "pipe",
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  console.log(Date.now(), "Electron", child.pid);
  lines.on("line", async (line) => {
    try {
      const sample = JSON.parse(line);
      samples.push(sample);
      if (
        !routing &&
        !pipe &&
        !clicks &&
        !process.argv.includes("--driver") &&
        child.exitCode === null
      ) {
        child.stdin.write(`${sample.clipboard}\n`);
        await child.stdin.flush();
      }
    } catch (error) {
      failure.reject(error);
    }
  });
  pids.add(child.pid);
  monitor = setInterval(() => {
    for (const pid of tree(child.pid)) pids.add(pid);
  }, 1000);
  const status = await wait(child.exited);
  clearInterval(monitor);
  stage = "teardown";
  console.log(Date.now(), "Electron exit", status, "tracked PIDs", [...pids]);
  assert.equal(probe.exitCode, null, "Desktop probe stopped early");
  probe.stdin.end("stop");
  assert.equal((await wait(closed))[0], 0);
  assert(samples.length > 2, "Insufficient desktop samples");
  for (const { front, windows } of samples) {
    assert.notEqual(front, child.pid, "Electron became frontmost");
    assert(!windows.includes(child.pid), "Electron owned an on-screen window");
  }
  console.log("PASS desktop safety", samples.length, "samples");
  console.log("Sink", hits);
  if (process.argv.includes("--driver")) {
    console.log("Reviewed requests", reviewed);
    assert.deepEqual(reviewed, [
      "GET /review/link",
      "POST /review/form",
      "GET /review/redirect",
      "GET /review/final",
      "GET /review/blocked",
    ]);
  }
  if (pipe) {
    assert.equal(child.signalCode, "SIGKILL");
    const ids = readFileSync(children, "utf8").trim().split("\n").map(Number);
    assert.equal(ids.length, 4);
    await wait(gone(ids));
    for (const [i, mode] of ["normal", "unsolicited", "eof", "killed"].entries())
      assert.equal(Number(readFileSync(join(dir, `${mode}.passed`), "utf8")), ids[i]);
    assert.deepEqual(reviewed, ["GET /review/area", "GET /review/after"]);
    console.log("PASS driver pipe, classification, request counts and desktop death");
  } else if (!clicks) assert.equal(status, 0);
  assert.equal(downloadCount(), before);
  if (hint) {
    console.log("Preconnect TCP connections", connections);
    const expected = ["POST /policy/beacon"];
    for (const name of [
      "image",
      "script",
      "stylesheet",
      "font",
      "fetch",
      "xhr",
      "events",
      "socket",
      "prefetch",
    ])
      expected.push(`GET /policy/${name}`);
    assert.deepEqual(hits.sort(), expected.sort());
  } else if (
    pipe ||
    clicks ||
    routing ||
    process.argv.includes("--drafts") ||
    process.argv.includes("--driver")
  )
    assert.deepEqual(hits, []);
  else if (!process.argv.includes("--empty")) checkSink(hits);
  await wait(gone([...pids]));
  if (clicks) assert.equal(status, 0);
} catch (error) {
  clearInterval(monitor);
  recordChildren();
  // A failed baseline may not have returned its PID. Pipe children can also
  // outlive Electron. Verify recorded orphans before signalling a reused PID.
  const live = new Set(tree(process.pid).slice(1));
  for (const line of execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).split(
    "\n",
  )) {
    const pid = Number.parseInt(line, 10);
    if (
      pids.has(pid) &&
      (line.includes(dir) || line.includes(join(import.meta.dir, "pipe-child.ts")))
    )
      live.add(pid);
  }
  for (const pid of live) {
    pids.add(pid);
    try {
      process.kill(pid, "SIGKILL");
    } catch (cause) {
      if (cause.code !== "ESRCH") throw cause;
    }
  }
  await gone([...live]);
  throw error;
} finally {
  clearTimeout(watchdog);
  clearInterval(monitor);
  try {
    if (raw) raw.stop(true);
    if (hint) hint.stop(true);
    probe.stdin.end();
    await Promise.all([fixture.close(), source.stop(true), sink.stop(true)]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
