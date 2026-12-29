#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  type ActionRequest,
  agentText,
  type ElementInfo,
  expiredAdvice,
  fileAdvice,
  hostedLimits,
  type Input,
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
  callCommand,
  catalog,
  example,
  examples,
  isPageCommand,
  operationHelp,
  type PageCommand,
  pageHelp,
  pauseHint,
  quickStart,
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

const usage = `${quickStart}

browzer session start "<objective>"                    Private by default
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
    // parseArgs treats -200 as short flags. Only accept it as the scroll distance.
    const argv = process.argv.slice(2);
    const negativeNumber = /^-(?:\d|\.\d|Infinity)/;
    const index = argv.findIndex((arg) => negativeNumber.test(arg));
    const negative = index >= 0 && !argv.slice(0, index).includes("--");
    const parsed = parseArgs({
      args: negative ? argv.map((arg) => (negativeNumber.test(arg) ? "" : arg)) : argv,
      allowPositionals: true,
      tokens: true,
      options: {
        json: { type: "boolean" },
        "no-wait": { type: "boolean" },
        "local-origin": { type: "string", multiple: true },
        help: { type: "boolean", short: "h" },
        shared: { type: "boolean" },
        private: { type: "boolean" },
        profile: { type: "string" },
        engine: { type: "string" },
        session: { type: "string" },
        tab: { type: "string" },
        text: { type: "string" },
        url: { type: "string" },
        since: { type: "string" },
      },
    });
    if (negative) {
      const operands = parsed.tokens.filter((t) => t.kind === "positional");
      // Leave invalid coordinates blank for the point hint below.
      if (parsed.positionals[0] === "click" && operands.slice(2).some((t) => t.index === index))
        return parsed;
      const last = operands.at(-1);
      if (parsed.positionals[0] !== "scroll" || last?.index !== index) throw new Error();
      parsed.positionals.splice(-1, 1, argv[index] as string);
    }
    return parsed;
  } catch {
    console.error(help);
    process.exit(1);
  }
}
const { positionals, values, tokens } = args();
const [group, command, id] = positionals;
const page = isPageCommand(group) ? group : undefined;
const options = {
  name: "browzer",
  controlToken: process.env.BROWZER_CONTROL_TOKEN,
  resumeToken: process.env.BROWZER_RESUME_TOKEN,
};

function fileHint() {
  const command = callCommand("handoff_request", values.session ?? "", {
    tabId: lastAction?.tabId ?? "TAB",
    reason: "Attach the file to <destination>",
    suggestedFile: "<filename>",
  });
  return fileAdvice(`Run ${command}`);
}

function compactOptions(text: string, elements: ElementInfo[]) {
  text = text.replaceAll(fileAdvice(), fileHint);
  // Headless snapshots put unreferenced options one level below a native select.
  const selects = new Set(elements.filter((el) => el.tag === "select").map((el) => el.ref));
  if (!selects.size) return text;
  return text.replace(
    /^(( *)combobox\b.*) \[ref=([^\]\n]+)\]((?:\n\2 option .*)+)/gm,
    (block, control, indent, ref, rows: string) => {
      if (!selects.has(ref) || rows.includes("[ref=")) return block;
      const labels = rows.split(`\n${indent} option `).slice(1);
      const shown = labels.slice(0, 12).map(agentText).join(" | ");
      const more = labels.length > 12 ? ` and ${labels.length - 12} more` : "";
      return `${control} (${shown}${more}) [ref=${ref}]`;
    },
  );
}

function saveScreenshot(file: string, result: Output<"action_run">) {
  const blocked =
    result && typeof result === "object" && "blockedOrigin" in result ? result : undefined;
  const image = blocked ? blocked.actionResult : result;
  if (!image || typeof image !== "object" || !("base64" in image))
    invalid("No screenshot returned.");
  const png = Buffer.from(image.base64, "base64");
  const destination = resolve(file);
  try {
    writeFileSync(destination, png, { mode: 0o600 });
  } catch {
    invalid(`Could not write screenshot to ${destination}`);
  }
  if (values.json) return print(result);
  if (blocked) console.error(`blockedOrigin: ${blocked.blockedOrigin}`);
  console.log(`${destination} (${png.length} bytes)`);
}

function printPage(value: Output<"action_run">, compact = false): boolean {
  if (typeof value === "string") {
    console.log(value);
    return true;
  }
  if (!value) return false;
  if (compact && "met" in value) {
    console.log(`met: ${value.met}`);
    return true;
  }
  if ("base64" in value) {
    const bytes = Buffer.byteLength(value.base64, "base64");
    console.log(
      `Screenshot (${bytes} bytes). Save with browzer --session ${values.session ?? "SESSION"} screenshot FILE.png`,
    );
    return true;
  }
  if ("blockedOrigin" in value && printPage(value.actionResult, compact)) {
    const report = lastAction?.action.kind === "screenshot" ? console.error : console.log;
    report(`blockedOrigin: ${value.blockedOrigin}`);
    return true;
  }
  if ("observation" in value && printPage(value.observation, compact)) {
    if (!compact) console.log("actionResult: null");
    return true;
  }
  if (compact && "refLines" in value) {
    const { prefix, suffix, lines, elements, refLines } = value;
    console.log(`Changed lines (${prefix} before and ${suffix} after unchanged):`);
    for (const [i, line] of refLines.entries()) {
      const el = elements[i];
      if (!el) continue;
      const index = line - prefix;
      if (lines[index] !== undefined) lines[index] += ` [ref=${el.ref}]`;
      else console.log(`Line ${line + 1}: ${el.tag} ${el.label} [ref=${el.ref}]`);
    }
    if (lines.length) console.log(compactOptions(lines.join("\n"), elements));
    console.log(`id: ${value.id}\nurl: ${value.url}\ntitle: ${value.title}`);
    return true;
  }
  if (!("text" in value)) return false;
  const { text, elements, ...fields } = value;
  console.log(compact ? compactOptions(text, elements) : text);
  for (const [key, field] of Object.entries(fields)) console.log(`${key}: ${field}`);
  if (!compact) {
    for (const element of elements) console.log(`element: ${JSON.stringify(element)}`);
  } else if (value.truncated) {
    console.error(`Use browzer --session ${values.session} text to read the page text.`);
  }
  return true;
}

function print(value: unknown) {
  if (values.json) console.log(JSON.stringify(value));
  else if (value === null || value === undefined) console.log("OK");
  else if ((page || command === "action_run") && printPage(value as Output<"action_run">, !!page))
    return;
  else console.table(Array.isArray(value) ? value : [value]);
}
let hint: string | undefined;
let loginMode: LoginMode | undefined;
let lastAction: ActionRequest | undefined;
let navigation: ActionRequest | undefined;
let exportRequest: Input<"download_export"> | undefined;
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
      const listing = command === "tab_list";
      if (
        values.session &&
        (listing || !operations[command].readOnly) &&
        command !== "session_close"
      ) {
        try {
          loginMode = (await c.session_resume({ sessionId: values.session })).mode;
        } catch (error) {
          // An owner pause still permits listing tab IDs.
          if (!listing || !(error instanceof BrowzerError) || error.code !== "permission_denied")
            throw error;
        }
      }
      if (listing) return c.tab_list({ ...(input as Input<"tab_list">), details: true });
      if (command === "events_subscribe") {
        for await (const event of c.events_subscribe(input as never)) print(event);
        return;
      }
      if (command === "action_run") {
        const request = input as ActionRequest;
        if (request.action.kind === "goto") navigation = request;
        lastAction = request;
      }
      if (command === "download_export") exportRequest = input as Input<"download_export">;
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
  return readFileSync(path, "utf8").split("\n", 2);
}

function saveToken(path: string, token: string, tabId?: string) {
  if (tabId) token += `\n${tabId}`;
  const temp = `${path}.${crypto.randomUUID()}`;
  writeFileSync(temp, token, { flag: "wx", mode: 0o600 });
  try {
    renameSync(temp, path);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

function pageRequest(
  kind: Exclude<PageCommand, "downloads" | "export">,
  tab: Output<"tab_create">,
  arg = command,
) {
  let action: unknown;
  if (kind === "goto") action = { kind, url: arg };
  else if (kind === "snapshot") action = { kind, since: values.since };
  else if (kind === "text") action = { kind };
  else if (kind === "wait")
    action = values.text === undefined ? { kind, ms: Number(arg) } : { kind, text: values.text };
  else if (kind === "screenshot") action = { kind, ref: id };
  else if (kind === "click" && id !== undefined)
    action = { kind, ref: arg, offset: { x: Number(id), y: Number(positionals[3]) } };
  else if (kind === "scroll")
    action = { kind, ref: id === undefined ? undefined : arg, x: 0, y: Number(id ?? arg) };
  else if (kind === "fill" || kind === "select") action = { kind, ref: arg, value: id };
  else action = { kind, ref: arg };
  const parsed = operations.action_run.input.safeParse({
    tabId: tab.id,
    generation: tab.ownership.generation,
    action,
    ...(!["snapshot", "text", "wait", "screenshot"].includes(kind) && {
      observe: "snapshot",
      since: values.since,
    }),
  });
  if (!parsed.success) invalid(inputMessage(parsed.error.issues));
  if (kind === "goto") navigation = parsed.data;
  return parsed.data;
}

function downloadRequest(tab: Output<"tab_create">) {
  const parsed = operations.download_export.input.safeParse({
    tabId: tab.id,
    generation: tab.ownership.generation,
    downloadId: command,
  });
  if (!parsed.success) invalid(inputMessage(parsed.error.issues));
  return parsed.data;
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
  const { id: sessionId, mode: login, engine: browser } = session;
  loginMode = login;
  const taskId = session.task.id;
  const limits =
    login === "shared"
      ? [
          ...hostedLimits,
          "Diagnostics show downloads only, --local-origin is unavailable, and the owner reviews each consequential action every time.",
        ]
      : browser === "hosted"
        ? hostedLimits
        : undefined;
  const details = [login, browser].filter(Boolean).join(", ");
  let path: string;
  let tab: Output<"tab_create"> | undefined;
  try {
    path = tokenPath(sessionId);
    if (values.url !== undefined) tab = await client.tab_create({ sessionId });
    saveToken(path, client.resumeToken, tab?.id);
  } catch (error) {
    await client.session_close({ sessionId });
    throw error;
  }
  if (tab) {
    values.session = sessionId;
    const info = { id: sessionId, mode: login, engine: browser, taskId, tabId: tab.id, limits };
    const summary = `${sessionId} (${details})\ntaskId: ${taskId}\ntabId: ${tab.id}`;
    let result: Output<"action_run">;
    try {
      lastAction = pageRequest("goto", tab, values.url);
      result = await client.action_run(lastAction);
    } catch (error) {
      if (error instanceof BrowzerError && error.code === "approval_required") {
        if (values.json) print(info);
        else {
          console.log(summary);
          if (limits) console.log(limits.join("\n"));
        }
      } else {
        await client.session_close({ sessionId });
        unlinkSync(path);
      }
      throw error;
    }
    if (values.json)
      return print({ ...info, ...(typeof result === "object" ? result : { result }) });
    console.log(summary);
    if (limits) console.log(limits.join("\n"));
    if (!printPage(result, true)) print(result);
    return;
  }
  const next = `Within 30 seconds run ${example("tab_create", undefined, sessionId)}`;
  if (values.json)
    print({ id: sessionId, mode: session.mode, engine: session.engine, taskId, next, limits });
  else {
    console.log(
      `${sessionId} (${details})\n${next}\nUse taskId ${taskId} for task_complete, which also closes the session.`,
    );
    if (limits) console.log(limits.join("\n"));
  }
}

function checkApproval(approvalId: string) {
  return example("approval_status", undefined, values.session ?? "", { approvalId });
}

function waitForControl(tabId: string, afterGeneration?: number) {
  return callCommand("control_status", values.session ?? "", {
    tabId,
    afterGeneration,
    waitMs: 30000,
  });
}

function controlHint(
  { tabId, afterGeneration }: Input<"control_status">,
  { controller, generation }: Output<"control_status">,
  agentId: string,
  current?: string,
) {
  const wait = waitForControl(tabId, generation);
  const count = `generation ${generation}, the number of times control has changed hands`;
  if (controller === "human")
    return `The owner controls the tab (${count}). Wait for handback with ${wait}`;
  if (controller.id !== agentId)
    return `Another agent controls the tab (${count}). Wait with ${wait}`;
  if (afterGeneration !== undefined && generation > afterGeneration) {
    const snapshot =
      values.session && current === tabId
        ? `browzer --session ${values.session} snapshot`
        : example("action_run", "snapshot", values.session ?? "", { tabId, generation });
    const automatic = values.session
      ? " After handback, short commands use this generation automatically."
      : "";
    return `You control the tab again (${count}).${automatic} Take a fresh snapshot and verify the result with ${snapshot}`;
  }
  if (generation === 0 || afterGeneration === generation)
    return `You control the tab (${count}). The owner has not taken over yet. Wait again with ${wait}`;
  return `You control the tab (${count}). To wait for a change, run ${wait}`;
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

async function withReview<T>(client: Client, run: (approvalId?: string) => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    if (
      values["no-wait"] ||
      !(error instanceof BrowzerError) ||
      error.code !== "approval_required" ||
      !error.approvalId
    )
      throw error;
    const { approvalId } = error;
    console.error("Waiting for the owner's review (up to 30 seconds)…");
    const review = await client.approval_status({ approvalId, waitMs: 30000 });
    if (review.status === "pending") throw error;
    if (review.status === "approved" && review.expiresAt > Date.now()) return run(approvalId);
    hint = review.status === "approved" ? expiredAdvice : approvalHint(review);
    throw new BrowzerError("permission_denied", approvalId);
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
  const topic = group === "help" ? command : values.help ? page : undefined;
  if (isPageCommand(topic))
    return console.log(values.json ? JSON.stringify(pageHelp(topic)) : pageHelp(topic));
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
  if (page === "wait") {
    if (
      !values.session ||
      (values.text === undefined
        ? positionals.length !== 2 || !/^\d+$/.test(command ?? "")
        : !values.text || positionals.length !== 1)
    )
      invalid(pageHelp(page));
  } else if (page === "scroll") {
    const pixels = id ?? command ?? "";
    if (
      !values.session ||
      positionals.length > 3 ||
      !/^-?\d+$/.test(pixels) ||
      !Number.isSafeInteger(Number(pixels))
    )
      invalid(pageHelp(page));
  } else if (page === "screenshot") {
    if (
      !values.session ||
      !command?.endsWith(".png") ||
      positionals.length > 3 ||
      values.since !== undefined
    )
      invalid(pageHelp(page));
  } else if (page === "click" && values.session && positionals.length > 2) {
    if (
      positionals.length !== 4 ||
      positionals.slice(2).some((v) => !v.trim() || !Number.isFinite(Number(v)) || Number(v) < 0)
    )
      invalid("Choose a canvas point with two nonnegative numbers in CSS pixels.");
  } else if (page) {
    const count = ["snapshot", "text", "downloads"].includes(page)
      ? 1
      : page === "fill" || page === "select"
        ? 3
        : 2;
    if (!values.session || positionals.length !== count) invalid(pageHelp(page));
  }
  if (
    (!starting && values.url !== undefined) ||
    (page !== "wait" && values.text !== undefined) ||
    (!page && values.tab !== undefined) ||
    ((!page || ["text", "wait", "downloads", "export"].includes(page)) &&
      values.since !== undefined) ||
    (!starting && (modes.length || values.engine !== undefined || values["local-origin"])) ||
    (values.session !== undefined && group !== "call" && !page) ||
    (group === "session" && ((!starting && !closing) || !id || positionals.length !== 3))
  )
    invalid(help);
  if (group === "service" && command === "start") return print(await start());
  const sessionId = closing ? id : values.session;
  const path = sessionId === undefined ? undefined : tokenPath(sessionId);
  const [resumeToken, current] = path ? readToken(path) : [];
  const client = await connect(path ? { name: options.name, resumeToken } : options);
  try {
    if (starting) return await begin(client, modes[0]);
    if (path && sessionId) {
      saveToken(path, client.resumeToken, current);
      if (page) {
        const tabId = values.tab ?? current;
        if (!tabId) {
          hint = `Create a tab with ${example("tab_create", undefined, sessionId)} or choose one with --tab.`;
          throw new BrowzerError("tab_not_found");
        }
        const tabs = await client.tab_list({ sessionId });
        const tab = tabs.find((t) => t.id === tabId);
        if (!tab) throw new BrowzerError("tab_not_found");
        if (tab.ownership.controller === "human") throw new BrowzerError("not_owner");
        if (page === "downloads") {
          const files = (await client.diagnostics({ tabId })).downloads ?? [];
          if (tabId !== current) saveToken(path, client.resumeToken, tabId);
          if (values.json) return print(files);
          if (!files.length) return console.log("No downloads on this tab.");
          for (const { name, state, bytes, downloadId } of files) {
            const suffix = state === "completed" && downloadId ? ` ${downloadId}` : "";
            console.log(`${name} ${state} ${bytes} bytes${suffix}`);
          }
          return;
        }
        const request = page === "export" ? downloadRequest(tab) : pageRequest(page, tab);
        loginMode = (await client.session_resume({ sessionId })).mode;
        if (tabId !== current) saveToken(path, client.resumeToken, tabId);
        if ("downloadId" in request) {
          exportRequest = request;
          const saved = await withReview(client, (approvalId) =>
            client.download_export({ ...request, approvalId }),
          );
          if (values.json) return print(saved);
          return console.log(`${saved.path}\n${saved.name} ${saved.bytes} bytes`);
        }
        lastAction = request;
        const run = () => client.action_run(request);
        let result =
          page === "snapshot" || page === "text" || page === "wait"
            ? await run()
            : await withReview(client, run);
        if (page === "screenshot" && command) return saveScreenshot(command, result);
        if (result && typeof result === "object" && "observationError" in result) {
          // ponytail: one read-only re-read when the page moved under the action's own snapshot; the action is never repeated
          const again = await client
            .action_run({
              tabId: tab.id,
              generation: tab.ownership.generation,
              action: { kind: "snapshot" },
            })
            .catch(() => undefined);
          if (again && typeof again === "object" && "text" in again)
            result = { actionResult: null, observation: again };
          else
            console.error(
              `The action completed. Read the page with browzer --session ${sessionId} snapshot.`,
            );
        }
        print(result);
        if ((page === "click" || page === "submit") && result && typeof result === "object") {
          const observed = "blockedOrigin" in result ? result.actionResult : result;
          if (
            observed &&
            typeof observed === "object" &&
            "observation" in observed &&
            observed.observation
          ) {
            const log = await client.diagnostics({ tabId }).catch(() => undefined);
            if (log?.downloads?.length)
              console.error(
                `This tab has downloads. Run browzer --session ${sessionId} downloads.`,
              );
          }
          const after = await client.tab_list({ sessionId }).catch(() => []);
          for (const { id } of after)
            if (!tabs.some((t) => t.id === id))
              console.error(
                `A new tab opened: ${id}. Read it with browzer --session ${sessionId} --tab ${id} snapshot.`,
              );
        }
        return;
      }
      if (closing) {
        await client.session_close({ sessionId });
        unlinkSync(path);
        return print(null);
      }
    }
    const result = await execute(client, input);
    if (group === "call" && !values.json) {
      if (command === "handoff_request")
        return console.log(
          `The owner has been asked to take over. Wait with ${waitForControl((input as Input<"handoff_request">).tabId)}`,
        );
      if (command === "control_status")
        return console.log(
          controlHint(
            input as Input<"control_status">,
            result as Output<"control_status">,
            client.agentId,
            current,
          ),
        );
    }
    if (path && command === "tab_create")
      saveToken(path, client.resumeToken, (result as Output<"tab_create">).id);
    if (path && command === "action_run" && current !== (input as ActionRequest).tabId)
      saveToken(path, client.resumeToken, (input as ActionRequest).tabId);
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
        (code === "permission_denied" && exportRequest) ||
        code === "emergency_stopped" ||
        code === "pending_verification") &&
      error.message !== code
        ? error.message
        : undefined;
    const { approvalId, blockedOrigin } = error instanceof BrowzerError ? error : {};
    if (code === "invalid_request" && lastAction?.action.kind === "fill" && !message)
      hint = fileHint();
    if (code === "invalid_request" && lastAction?.action.kind === "submit" && !message)
      hint = "Use the ref of a field or submit button instead of the form itself.";
    if (code === "unauthorized")
      hint =
        "If task_complete or session close already ran, the session is finished. Resume tokens expire 30 seconds after disconnect. browzer call session_create does not save one. Use browzer session start for later --session commands.";
    if (code === "approval_required" && approvalId) {
      const retry = exportRequest
        ? `repeat once with "approvalId":"${approvalId}" added: ${callCommand("download_export", values.session ?? "", { ...exportRequest, approvalId })}`
        : "repeat the reviewed action once unchanged.";
      hint = `The action has not run. If this is a repeat, an earlier approval for the same action may have expired. While review is pending, calls on the reviewed tab and opening new tabs are blocked. You can read other tabs. Run ${checkApproval(approvalId)}. If approved, ${retry}`;
    }
    if (code === "approval_required" && values.url !== undefined && hint)
      hint += ` Use browzer --session ${values.session} goto with the same address, without starting a new session.`;
    if (!hint && code === "permission_denied" && navigation?.action.kind === "goto") {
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
    else if (
      code === "permission_denied" &&
      !exportRequest &&
      (command === "action_run" || page || navigation)
    )
      console.error(
        loginMode === "shared"
          ? "browzer: permission_denied. Do not retry. Shared site access must be granted for this session."
          : "browzer: permission_denied. Do not retry.",
      );
    else
      console.error(
        `browzer: ${code === "mode_unavailable" ? "mode_unavailable: " : ""}${message ?? code}`,
      );
    if (!values.json && code === "invalid_request" && hint) console.error(hint);
    process.exitCode = 1;
  }
}
