#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { inputMessage, isOperation, operations } from "@browzer/protocol";
import { BrowzerError, type Client, connect } from "@browzer/sdk";
import { version } from "../../package.json";
import { runWithProjectBun } from "./runtime";

await runWithProjectBun(import.meta.path);

if (process.argv[2] === "--version") {
  console.log(version);
  process.exit(0);
}

if (["mcp", "setup"].includes(process.argv[2] ?? ""))
  process.exit(await (await import("./setup")).run());

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { json: { type: "boolean" } },
});
const [group, command, id] = positionals;
const options = {
  name: "browzer",
  controlToken: process.env.BROWZER_CONTROL_TOKEN,
  resumeToken: process.env.BROWZER_RESUME_TOKEN,
};

function print(value: unknown) {
  if (values.json) console.log(JSON.stringify(value));
  else if (value === null || value === undefined) console.log("OK");
  else console.table(Array.isArray(value) ? value : [value]);
}
function invalid(): never {
  throw new BrowzerError("invalid_request");
}

async function start() {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.resolve("@browzer/service"))], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  for (let attempt = 0; attempt < 100; attempt++) {
    await Bun.sleep(100);
    if (child.exitCode !== null) break;
    let client: Client | undefined;
    try {
      client = await connect({ name: "browzer" });
      const status = await client.status();
      if (status.pid === child.pid) return status;
      break;
    } catch {
      /* The socket appears after Chromium starts. */
    } finally {
      await client?.close();
    }
  }
  if (child.exitCode === null) child.kill();
  throw new BrowzerError("busy");
}

async function execute(c: Client) {
  switch (group) {
    case "service":
      if (command === "status") return c.status();
      if (command === "stop") {
        const { pid } = await c.status();
        if (pid <= 1) invalid();
        process.kill(pid, "SIGTERM");
        return null;
      }
      return invalid();
    case "agents":
      return c.agents_list();
    case "sessions":
      return c.session_list();
    case "grants":
      return c.grants_list();
    case "approvals":
      if (command && command !== "list") invalid();
      return c.approvals_list();
    case "resources":
      return c.status();
    case "tasks": {
      if (!command || command === "list") return c.tasks_list();
      if (command === "stop-all") return c.stop_all();
      if (!id) invalid();
      switch (command) {
        case "inspect":
          return (await c.tasks_list()).find((t) => t.id === id) ?? invalid();
        case "pause":
          return c.session_pause({ sessionId: id });
        case "resume":
          return c.session_resume({ sessionId: id });
        case "stop":
          return c.stop_task({ taskId: id });
        default:
          return invalid();
      }
    }
    case "call": {
      if (!isOperation(command) || command === "approval_decide" || command === "service_hold")
        invalid();
      const input = operations[command].input.safeParse(JSON.parse(id ?? "{}"));
      if (!input.success)
        throw Object.assign(new BrowzerError("invalid_request"), {
          message: inputMessage(input.error.issues),
        });
      if (command === "events_subscribe") {
        for await (const event of c.events_subscribe(input.data as never)) print(event);
        return;
      }
      return c[command](input.data as never);
    }
    default:
      return invalid();
  }
}

async function main() {
  if (group === "service" && command === "start") return print(await start());
  const client = await connect(options);
  try {
    const result = await execute(client);
    if (result !== undefined) print(result);
  } finally {
    await client.close();
  }
}
if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    const code = error instanceof BrowzerError ? error.code : "invalid_request";
    const message =
      error instanceof BrowzerError &&
      (code === "busy" ||
        code === "invalid_request" ||
        code === "emergency_stopped" ||
        code === "pending_verification") &&
      error.message !== code
        ? error.message
        : undefined;
    if (values.json) console.error(JSON.stringify({ error: { code, message } }));
    else console.error(`browzer: ${message ?? code}`);
    process.exitCode = 1;
  }
}
