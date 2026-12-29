#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { inputMessage, isOperation, type LoginMode, operations } from "@browzer/protocol";
import { BrowzerError, type Client, connect, defaultSocketPath } from "@browzer/sdk";
import { version } from "../../package.json";
import { runWithProjectBun } from "./runtime";

await runWithProjectBun(import.meta.path);

if (process.argv[2] === "--version") {
  console.log(version);
  process.exit(0);
}

if (["mcp", "setup"].includes(process.argv[2] ?? ""))
  process.exit(await (await import("./setup")).run());

const usage = `browzer session start "<objective>"                    Private by default
browzer session start --shared "<objective>"           Owner’s sign-in
Shared requires the Browzer app and asks the owner for each HTTPS site per session.
browzer session start --profile <name-or-id> "<objective>"
browzer session start --private "<objective>"          Signed out, discarded on close
UUID-shaped names are treated as IDs. Use the profile’s actual ID.
Private supports --engine headless or --engine hosted. Profiles require headless. Shared requires hosted.
Flags choose logins and never grant site access or action permissions.
Use browzer --session <id> call <operation> '<json>' within 30 seconds between commands.
Finish with browzer session close <id>.`;

function args() {
  try {
    return parseArgs({
      allowPositionals: true,
      tokens: true,
      options: {
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        shared: { type: "boolean" },
        private: { type: "boolean" },
        profile: { type: "string" },
        engine: { type: "string" },
        session: { type: "string" },
      },
    });
  } catch {
    console.error(usage);
    process.exit(1);
  }
}
const { positionals, values, tokens } = args();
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
function invalid(message = "invalid_request"): never {
  throw Object.assign(new BrowzerError("invalid_request"), { message });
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
      if (!input.success) invalid(inputMessage(input.error.issues));
      if (values.session && !operations[command].readOnly && command !== "session_close")
        await c.session_resume({ sessionId: values.session });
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

// Keep each credential beside its service socket and out of ordinary CLI calls.
function privateEntry(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat || stat.uid !== process.getuid?.() || stat.mode & 0o077)
    throw new BrowzerError("unauthorized");
  return stat;
}

function tokenPath(sessionId: string) {
  const socket = defaultSocketPath();
  if (!/^[a-f0-9-]{36}$/.test(sessionId) || !privateEntry(dirname(socket)).isDirectory())
    throw new BrowzerError("unauthorized");
  return `${socket}.${sessionId}.resume`;
}

function readToken(path: string) {
  if (options.resumeToken !== undefined || !privateEntry(path).isFile())
    throw new BrowzerError("unauthorized");
  return readFileSync(path, "utf8");
}

function saveToken(path: string, token: string) {
  const temp = `${path}.${crypto.randomUUID()}`;
  writeFileSync(temp, token, { flag: "wx", mode: 0o600 });
  try {
    renameSync(temp, path);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

async function begin(client: Client, mode?: LoginMode) {
  const { profile, engine } = values;
  const input = operations.session_create.input.safeParse({ objective: id, mode, profile, engine });
  if (!input.success) invalid(inputMessage(input.error.issues));
  const session = await client.session_create(input.data).catch(async (error) => {
    if (!profile || !(error instanceof BrowzerError) || error.code !== "invalid_request")
      throw error;
    const choices = (await client.profile_list()).map((p) => `${JSON.stringify(p.name)} ${p.id}`);
    invalid(`${error.message} Available profiles: ${choices.join(", ") || "none"}.`);
  });
  const sessionId = session.id;
  try {
    saveToken(tokenPath(sessionId), client.resumeToken);
  } catch (error) {
    await client.session_close({ sessionId });
    throw error;
  }
  const next = `Within 30 seconds run browzer --session ${sessionId} call tab_create '${JSON.stringify({ sessionId })}'`;
  if (values.json) print({ id: sessionId, mode: session.mode, next });
  else console.log(`${sessionId} (${session.mode})\n${next}`);
}

async function main() {
  if (values.help) return console.log(usage);
  const starting = group === "session" && command === "start";
  const closing = group === "session" && command === "close";
  const modes = tokens.flatMap((t) =>
    t.kind === "option" && (t.name === "shared" || t.name === "profile" || t.name === "private")
      ? [t.name]
      : [],
  );
  if (modes.length > 1) invalid(`Choose one login mode. Received --${modes.join(" and --")}.`);
  if (
    (!starting && (modes.length || values.engine !== undefined)) ||
    (values.session !== undefined && group !== "call") ||
    (group === "session" && ((!starting && !closing) || !id || positionals.length !== 3))
  )
    invalid(usage);
  if (group === "service" && command === "start") return print(await start());
  const sessionId = closing ? id : values.session;
  const path = sessionId === undefined ? undefined : tokenPath(sessionId);
  const client = await connect(
    path ? { name: options.name, resumeToken: readToken(path) } : options,
  );
  try {
    if (starting) return await begin(client, modes[0]);
    if (path && sessionId) {
      saveToken(path, client.resumeToken);
      if (closing) {
        await client.session_close({ sessionId });
        unlinkSync(path);
        return print(null);
      }
    }
    const result = await execute(client);
    if (path && (command === "session_close" || command === "task_complete")) unlinkSync(path);
    if (result !== undefined) print(result);
    if (!values.json && command === "approval_status") {
      const { status } = result as Awaited<ReturnType<Client["approval_status"]>>;
      console.log(
        {
          pending: "Check approval_status again with the same approvalId and waitMs 30000.",
          approved: "Repeat the reviewed command once unchanged. For exports, include approvalId.",
          denied: "Approval was not granted. Do not retry.",
          consumed: "Already attempted. Verify the result. Do not retry.",
        }[status],
      );
    }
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
      (code === "mode_unavailable" ||
        code === "session_not_found" ||
        code === "tab_not_found" ||
        code === "busy" ||
        code === "invalid_request" ||
        code === "emergency_stopped" ||
        code === "pending_verification") &&
      error.message !== code
        ? error.message
        : undefined;
    const { approvalId, blockedOrigin } = error instanceof BrowzerError ? error : {};
    if (values.json)
      console.error(JSON.stringify({ error: { code, message, approvalId, blockedOrigin } }));
    else if (blockedOrigin)
      console.error(
        `browzer: ${code}. Browzer did not open ${blockedOrigin}. Use goto on that site to ask the owner.`,
      );
    else if (error instanceof BrowzerError && code === "approval_required")
      console.error(
        `browzer: approval_required. Shared navigation may need the owner’s approval for this site. Run browzer --session <id> call approval_status '{"approvalId":"${error.approvalId}","waitMs":30000}'. If approved, repeat the reviewed action once unchanged.`,
      );
    else if (code === "permission_denied" && command === "action_run")
      console.error(
        "browzer: permission_denied. Do not retry. Shared site access must be granted for this session.",
      );
    else
      console.error(
        `browzer: ${code === "mode_unavailable" ? "mode_unavailable: " : ""}${message ?? code}`,
      );
    process.exitCode = 1;
  }
}
