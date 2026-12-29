#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  type ActionRequest,
  expiredAdvice,
  hostedLimits,
  inputMessage,
  isOperation,
  type LoginMode,
  type Output,
  operations,
} from "@browzer/protocol";
import { BrowzerError, type Client, connect, defaultSocketPath } from "@browzer/sdk";
import { version } from "../../package.json";
import { isLocal } from "../../packages/browser-runtime/destinations";
import {
  actionKinds,
  catalog,
  example,
  examples,
  operationHelp,
  pauseHint,
  suggest,
  verifyHint,
} from "./help";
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
Objectives are limited to ${operations.session_create.input.shape.objective.unwrap().maxLength} characters.
For pages on this machine add --local-origin http://127.0.0.1:3000 to session start (repeat for each origin).
Use browzer --session <id> call <operation> '<json>'.
The resume token expires 30 seconds after a command disconnects. On unauthorized after that gap, start a new session.
Run browzer operations to list calls, browzer help <operation> for fields, or browzer help action_run <kind>.
action_run kinds: ${actionKinds.join(", ")}
Use task_complete with taskId for verified success or session close to cancel unfinished work.

Replace SESSION with the session id, TAB with the new tab id and 0 with ownership.generation.
Use refs from the latest snapshot. On approval_required use the returned approvalId, then retry once only if approved.`;
const help = [usage, ...examples].join("\n");

function args() {
  try {
    return parseArgs({
      allowPositionals: true,
      tokens: true,
      options: {
        json: { type: "boolean" },
        "local-origin": { type: "string", multiple: true },
        help: { type: "boolean", short: "h" },
        shared: { type: "boolean" },
        private: { type: "boolean" },
        profile: { type: "string" },
        engine: { type: "string" },
        session: { type: "string" },
      },
    });
  } catch {
    console.error(help);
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

function printPage(value: Output<"action_run">): boolean {
  if (typeof value === "string") {
    console.log(value);
    return true;
  }
  if (!value) return false;
  if ("blockedOrigin" in value && printPage(value.actionResult)) {
    console.log(`blockedOrigin: ${value.blockedOrigin}`);
    return true;
  }
  if ("observation" in value && printPage(value.observation)) {
    console.log("actionResult: null");
    return true;
  }
  if (!("text" in value)) return false;
  const { text, elements, ...fields } = value;
  console.log(text);
  for (const [key, field] of Object.entries(fields)) console.log(`${key}: ${field}`);
  for (const element of elements) console.log(`element: ${JSON.stringify(element)}`);
  return true;
}

function print(value: unknown) {
  if (values.json) console.log(JSON.stringify(value));
  else if (value === null || value === undefined) console.log("OK");
  else if (command === "action_run" && printPage(value as Output<"action_run">)) return;
  else console.table(Array.isArray(value) ? value : [value]);
}
let hint: string | undefined;
let navigation: ActionRequest | undefined;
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

async function execute(c: Client, input: unknown) {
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
      if (!isOperation(command)) invalid();
      if (values.session && !operations[command].readOnly && command !== "session_close")
        await c.session_resume({ sessionId: values.session });
      if (command === "events_subscribe") {
        for await (const event of c.events_subscribe(input as never)) print(event);
        return;
      }
      if (command === "action_run" && (input as ActionRequest).action.kind === "goto")
        navigation = input as ActionRequest;
      return c[command](input as never);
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
  const input = operations.session_create.input.safeParse({
    objective: id,
    mode,
    profile,
    engine,
    localOrigins: values["local-origin"],
  });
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
  const next = `Within 30 seconds run ${example("tab_create", undefined, sessionId)}`;
  const taskId = session.task.id;
  const limits = session.engine === "hosted" ? hostedLimits : undefined;
  if (values.json)
    print({ id: sessionId, mode: session.mode, engine: session.engine, taskId, next, limits });
  else {
    const details = [session.mode, session.engine].filter(Boolean).join(", ");
    console.log(
      `${sessionId} (${details})\n${next}\nUse taskId ${taskId} for task_complete, which also closes the session.`,
    );
    if (limits) console.log(limits.join("\n"));
  }
}

function checkApproval(approvalId: string) {
  return example("approval_status", undefined, values.session ?? "", { approvalId });
}

function approvalHint({ id, status, reason, expiresAt }: Output<"approval_status">) {
  const seconds = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
  switch (status) {
    case "pending":
      return `${seconds} seconds remaining. Check again with ${checkApproval(id)}`;
    case "approved":
      return `The action has not run yet. Repeat the reviewed command now, once and unchanged (${seconds} seconds remaining). For exports, include approvalId. Then check the result. ${verifyHint}`;
    case "consumed":
      return "Already attempted. Verify the result. Do not retry.";
    case "denied":
      if (reason === "rejected") return "The owner refused. Do not retry.";
      if (reason === "expired") return expiredAdvice;
      if (reason === "cancelled") return "The request was withdrawn.";
      return "Approval was not granted. Do not retry.";
  }
}

function truncated(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if ("observation" in value) return truncated(value.observation);
  if ("actionResult" in value) return truncated(value.actionResult);
  return "truncated" in value && value.truncated === true;
}

async function main() {
  let input: unknown;
  if (group === "operations" || (group === "call" && values.help && !command))
    return console.log(
      values.json
        ? JSON.stringify(catalog)
        : catalog.map((o) => `${o.name}  ${o.description}`).join("\n"),
    );
  if ((group === "help" && command !== undefined) || group === "call") {
    if (!isOperation(command)) {
      hint = suggest(command ?? "");
      invalid();
    }
    if (group === "help" || values.help) {
      if (operations[command].role === "human") invalid(`${command} is owner-only.`);
      const output = operationHelp(command, !!values.json, group === "help" ? id : undefined);
      if (!output) invalid(`Run browzer help ${command}.`);
      return console.log(output);
    }
    if (command === "approval_decide" || command === "service_hold") invalid();
    if (operations[command].role !== "human") hint = `Run browzer help ${command}.`;
    const parsed = operations[command].input.safeParse(JSON.parse(id ?? "{}"));
    if (!parsed.success) invalid(inputMessage(parsed.error.issues));
    hint = undefined;
    input = parsed.data;
  }
  if (values.help || group === "help")
    return console.log(
      values.json ? JSON.stringify({ usage, operations: catalog, examples }) : help,
    );
  if (isOperation(group) && operations[group].role !== "human") {
    hint = `Try ${example(group, undefined, "")} or browzer help ${group}.`;
    invalid();
  }
  const starting = group === "session" && command === "start";
  const closing = group === "session" && command === "close";
  const modes = tokens.flatMap((t) =>
    t.kind === "option" && (t.name === "shared" || t.name === "profile" || t.name === "private")
      ? [t.name]
      : [],
  );
  if (modes.length > 1) invalid(`Choose one login mode. Received --${modes.join(" and --")}.`);
  if (
    (!starting && (modes.length || values.engine !== undefined || values["local-origin"])) ||
    (values.session !== undefined && group !== "call") ||
    (group === "session" && ((!starting && !closing) || !id || positionals.length !== 3))
  )
    invalid(help);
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
    const result = await execute(client, input);
    if (path && (command === "session_close" || command === "task_complete")) unlinkSync(path);
    if (
      group === "call" &&
      sessionId &&
      (command === "tab_create" || (navigation && result === null))
    ) {
      const tab = result as Output<"tab_create">;
      const next = navigation
        ? example("action_run", "text", sessionId, navigation)
        : example("action_run", "goto", sessionId, { tabId: tab.id, ...tab.ownership });
      if (values.json) return print(navigation ? { result, next } : { ...tab, next });
      console.error(next);
    }
    if (group === "call" && result && typeof result === "object") {
      let next: string | undefined;
      if (command === "approval_status") next = approvalHint(result as Output<"approval_status">);
      if (command === "session_status" && "task" in result && result.task.state === "paused")
        next = pauseHint;
      if (command === "action_run" && truncated(result))
        next =
          'Use action_run with {"kind":"text"} to read the page text or include ref to read a specific element.';
      if (next) {
        if (values.json) return print({ ...result, next });
        print(result);
        return command === "approval_status" ? console.log(next) : console.error(next);
      }
    }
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
      (code === "mode_unavailable" ||
        code === "session_not_found" ||
        code === "tab_not_found" ||
        code === "busy" ||
        code === "invalid_request" ||
        (code === "permission_denied" && command === "download_export") ||
        code === "emergency_stopped" ||
        code === "pending_verification") &&
      error.message !== code
        ? error.message
        : undefined;
    const { approvalId, blockedOrigin } = error instanceof BrowzerError ? error : {};
    if (code === "unauthorized")
      hint =
        "If task_complete or session close already ran, the session is finished. Resume tokens expire 30 seconds after disconnect. browzer call session_create does not save one. Use browzer session start for later --session commands.";
    if (code === "approval_required" && approvalId)
      hint = `The action has not run. If this is a repeat, an earlier approval for the same action may have expired. While review is pending, calls on the reviewed tab and opening new tabs are blocked. You can read other tabs. Run ${checkApproval(approvalId)}. If approved, repeat the reviewed action once unchanged.`;
    if (code === "permission_denied" && navigation?.action.kind === "goto") {
      const url = new URL(navigation.action.url);
      if (isLocal(url))
        hint = `For pages on this machine, start a private session with --local-origin ${url.origin}.`;
    }
    if (values.json)
      console.error(JSON.stringify({ error: { code, message, approvalId, blockedOrigin }, hint }));
    else if (blockedOrigin)
      console.error(
        `browzer: ${code}. Browzer did not open ${blockedOrigin}. Use goto on that site to ask the owner.${hint ? ` ${hint}` : ""}`,
      );
    else if (hint && code !== "invalid_request") console.error(`browzer: ${code}. ${hint}`);
    else if (code === "permission_denied" && command === "action_run")
      console.error(
        "browzer: permission_denied. Do not retry. Shared site access must be granted for this session.",
      );
    else
      console.error(
        `browzer: ${code === "mode_unavailable" ? "mode_unavailable: " : ""}${message ?? code}`,
      );
    if (!values.json && code === "invalid_request" && hint) console.error(hint);
    process.exitCode = 1;
  }
}
