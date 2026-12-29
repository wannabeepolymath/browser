import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Output } from "@browzer/protocol";
import { BrowzerError, type Client } from "@browzer/sdk";
import type { ChatEvent, CodexChat } from "./chat/codex";
import type { Control } from "./control";

export type RunInput = {
  kind?: "task" | "research" | undefined;
  label: string;
  instructions: string;
  address: string;
  mode: "private" | "shared";
};
export type RunResult = {
  outcome: "Done" | "Failed" | "Timed out" | "Stopped";
  result?: string;
  answer?: string;
  message?: string;
};
type Task = Output<"session_create">["task"];
type Agent = Pick<CodexChat, "ready" | "send" | "interrupt" | "close">;
type Browser = Pick<
  Client,
  "session_create" | "tab_create" | "action_run" | "approval_status" | "resumeToken" | "close"
>;
export type RunDependencies = {
  root: string;
  discover(): Promise<string | undefined>;
  connect(): Promise<Browser>;
  spawn(file: string, cwd: string, receive: (event: ChatEvent) => void, token: string): Agent;
  stop(id: string): Promise<void>;
  read(id: string, signal: AbortSignal): Promise<Task | undefined>;
  deadline?: (fire: () => void, ms: number) => () => void;
};

export async function stopSession(control: Pick<Control, "act">, id: string) {
  if ((await control.act(["stop", id])) !== true) throw Error();
}

// Only at startup, before a run can own one of these directories.
export function clearTaskFolders(root: string) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("task-")) continue;
    try {
      rmSync(join(root, entry.name), { recursive: true, force: true });
    } catch {
      // Retry inaccessible folders on the next launch.
    }
  }
}

function deadline(fire: () => void, ms: number) {
  const timer = setTimeout(fire, ms);
  return () => clearTimeout(timer);
}

export function runTask(input: RunInput, deps: RunDependencies) {
  const pending = new AbortController();
  const { signal } = pending;
  const done = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  let progress = "Starting…";
  let sessionId: string | undefined;
  let ended: RunResult | undefined;
  let verified: RunResult | undefined;
  let message = "Install or update Codex in your terminal.";
  let stopping: Promise<void> | undefined;
  function stopBrowser() {
    if (sessionId && ended?.outcome !== "Done")
      stopping ??= deps.stop(sessionId).catch(() => {
        ended = {
          outcome: "Failed",
          message: "This task’s tabs may still be open. Use “Stop all agents” to close them.",
        };
      });
    return stopping;
  }
  function finish(result: RunResult) {
    if (ended) return;
    ended = verified ?? result;
    pending.abort();
    aborted.resolve();
    stopBrowser();
    done.resolve();
  }
  const cancel = () => finish({ outcome: "Stopped" });
  const schedule = deps.deadline ?? deadline;
  const clear = schedule(() => finish({ outcome: "Timed out" }), 15 * 60 * 1000);
  let clearWait: (() => void) | undefined;
  let turnEnded = false;
  let item: string | undefined;
  let text = "";
  let answer: string | undefined;

  function receive(event: ChatEvent) {
    if (ended || turnEnded) return;
    // CodexChat filters to the current thread and turn. Ignore commentary before tools.
    if (event.type === "activity") text = "";
    if (event.type === "textDelta") {
      if (item !== event.itemId) text = "";
      item = event.itemId;
      text = (text + event.text).slice(0, 20_001);
    }
    if (event.type === "signedOut") message = "Sign in with Codex in your terminal.";
    if (
      event.type === "turnCompleted" ||
      event.type === "closed" ||
      (event.type === "error" && !event.willRetry)
    ) {
      turnEnded = true;
      if (event.type === "turnCompleted" && event.status === "completed" && text.trim())
        answer = text;
      if (verified) finish(verified);
      done.resolve();
    }
  }

  function observe(task: Task & { progress?: string | undefined }) {
    if (task.id !== sessionId || ended || verified) return;
    if (task.progress) progress = task.progress;
    if (task.state === "completed") {
      // task_complete closes the browser before Codex can write its final answer.
      verified = { outcome: "Done", result: task.result ?? "" };
      if (turnEnded) finish(verified);
      else clearWait = schedule(cancel, 120_000);
    }
    if (task.state === "cancelled") cancel();
    if (task.state === "failed" || task.state === "outcome_unknown") finish({ outcome: "Failed" });
  }
  async function execute(): Promise<RunResult> {
    let client: Browser | undefined;
    let chat: Agent | undefined;
    let cwd: string | undefined;
    try {
      const file = await deps.discover();
      if (!file) throw Error();
      signal.throwIfAborted();
      message = "Couldn’t start a browser session.";
      client = await deps.connect();
      signal.throwIfAborted();
      const { mode, address, label, instructions } = input;
      const session = await client.session_create(
        {
          objective: label,
          mode,
          engine: mode === "shared" ? "hosted" : "headless",
        },
        signal,
      );
      sessionId = session.id;
      signal.throwIfAborted();
      const tab = await client.tab_create({ sessionId }, signal);
      if (address) {
        message = "Couldn’t open the starting address.";
        const request = {
          tabId: tab.id,
          generation: tab.ownership.generation,
          action: { kind: "goto" as const, url: address },
        };
        try {
          await client.action_run(request, signal);
        } catch (error) {
          if (
            !(error instanceof BrowzerError) ||
            error.code !== "approval_required" ||
            !error.approvalId
          )
            throw error;
          progress = "Needs you";
          message = "Site access wasn’t approved.";
          for (;;) {
            signal.throwIfAborted();
            const review = await client.approval_status(
              { approvalId: error.approvalId, waitMs: 30000 },
              signal,
            );
            if (review.status === "pending") continue;
            if (review.status !== "approved") throw Error();
            break;
          }
          message = "Couldn’t open the starting address.";
          await client.action_run(request, signal);
        }
      }
      // The service only accepts a resume token after its original connection has closed.
      const token = client.resumeToken;
      await client.close();
      client = undefined;
      signal.throwIfAborted();
      progress = "Starting Codex…";
      message = "Couldn’t start a restricted Codex chat.";
      cwd = mkdtempSync(join(deps.root, "task-"));
      chat = deps.spawn(file, cwd, receive, token);
      if (!(await Promise.race([chat.ready, done.promise]))) throw Error();
      signal.throwIfAborted();
      progress = "Working";
      message = "Codex didn’t confirm a result.";
      const prompt = [
        `Use Browzer's existing session and task ${sessionId}. Start with tab_list.`,
        "Report progress with task_progress. After verifying success, call task_complete with a short result. Omit sensitive details.",
        ...(input.kind === "research"
          ? [
              "Consult several independent sources. You may open additional tabs in this session within its existing limits. After calling task_complete, write your report in your final answer. Start with a short answer, then give your findings. Say plainly what you could not verify. Finish with a list of the sources you used and their addresses.",
            ]
          : []),
        instructions,
      ].join("\n\n");
      await Promise.race([chat.send(prompt), done.promise]);
      await done.promise;
      if (!ended) {
        const task = await Promise.race([deps.read(sessionId, signal), aborted.promise]);
        if (task) observe(task);
      }
    } catch {
      // Never forward service or app-server diagnostics to the renderer.
    } finally {
      clear();
      clearWait?.();
      finish({ outcome: "Failed", message });
      if (chat) void chat.interrupt().catch(() => {});
      await Promise.allSettled([chat?.close(), stopBrowser(), client?.close()]);
      if (cwd) rmSync(cwd, { recursive: true, force: true });
    }
    return verified && answer ? { ...verified, answer } : (ended as RunResult);
  }
  return {
    result: execute(),
    cancel,
    observe,
    get progress() {
      return progress;
    },
    get sessionId() {
      return sessionId;
    },
  };
}
export type RunHandle = ReturnType<typeof runTask>;
