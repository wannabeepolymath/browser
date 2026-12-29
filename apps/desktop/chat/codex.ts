import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import { mcpLauncher } from "../../cli/launcher";
import { servicePaths } from "../service-paths";
import { type Activity, activity, itemSchema, type Permission, prompt } from "./codex-events";
import { ChatProcess } from "./process";

export type Launcher = ReturnType<typeof mcpLauncher>;
export function desktopLauncher(root: string, resources?: string) {
  return mcpLauncher(
    resources
      ? join(resources, "service")
      : { command: servicePaths(root).bun, cli: join(root, "../cli/index.ts") },
  );
}

type Tools =
  | { type: "browserTools"; status: "connected"; count: number }
  | { type: "browserTools"; status: "failed" | "notReported"; message: string };

const statusPage = z.object({
  data: z.array(
    z.object({
      name: z.string(),
      runtimeStatus: z.string().nullish(),
      tools: z.record(z.string(), z.unknown()),
      toolsError: z.string().nullish(),
    }),
  ),
});

export type ChatEvent =
  | Tools
  | { type: "models"; models: ChatModel[] }
  | { type: "textDelta"; turnId: string; itemId: string; text: string }
  | Activity
  | Permission
  | { type: "permissionResolved"; requestId: string }
  | { type: "turnCompleted"; turnId: string; status: "completed" | "interrupted" | "failed" }
  | { type: "error" | "signedOut"; message: string }
  | { type: "closed" };

const id = z.string().min(1);
const identified = z.object({ id });
const modelLimit = 64;
const modelPage = z.object({
  data: z.array(
    z.object({
      model: id.max(256),
      displayName: id,
      hidden: z.boolean(),
      isDefault: z.boolean(),
      supportedReasoningEfforts: z.array(z.object({ reasoningEffort: id.max(64) })),
    }),
  ),
});
export type ChatModel = z.infer<typeof modelPage>["data"][number];
const startupFailure = "Could not start Codex chat.";
const account = z.object({
  account: z.object({ type: z.enum(["chatgpt", "apiKey", "amazonBedrock", "gcp"]) }).nullable(),
});
const turn = z.object({
  id,
  status: z.enum(["completed", "interrupted", "failed"]),
  error: z.object({ message: z.string() }).nullish(),
});
const notification = z.object({
  threadId: id,
  turnId: id.optional(),
  itemId: id.optional(),
  delta: z.string().optional(),
  turn: turn.optional(),
  error: z.object({ message: z.string() }).optional(),
  item: itemSchema.optional(),
});

export class CodexChat {
  private readonly rpc: ChatProcess;
  readonly ready: Promise<boolean>;
  private threadId?: string;
  private starting = false;
  private turnId: string | undefined;
  private closed = false;
  private readonly approvals = new Map<
    string,
    { decision: (allow: boolean) => void; wireId: number | string }
  >();
  private readonly files = new Map<string, string>();
  private stopping = false;

  constructor(
    file: string,
    cwd: string,
    private readonly emit: (event: ChatEvent) => void,
    launcher: Launcher,
  ) {
    this.rpc = new ChatProcess({
      file,
      cwd,
      args: ["app-server"],
      // Let the turn/start continuation set the id before processing coalesced notifications.
      onNotification: (method, params) => queueMicrotask(() => this.receive(method, params)),
      onRequest: (method, params, reply, wireId) => {
        queueMicrotask(() => {
          if (this.closed) return;
          const ask = prompt(method, params, this.threadId, this.turnId, this.files, reply);
          if (!ask || this.stopping || ask.summary.length > 320) {
            reply();
            this.emit({ type: "error", message: `Refused Codex request: ${method.slice(0, 80)}` });
            return;
          }
          const requestId = crypto.randomUUID();
          this.approvals.set(requestId, { decision: ask.decision, wireId });
          this.emit({ type: "permission", requestId, kind: ask.kind, summary: ask.summary });
        });
        return true;
      },
      onClose: (error) => {
        this.closed = true;
        this.denyAll();
        if (error)
          this.emit({ type: "error", message: this.threadId ? error.message : startupFailure });
        this.emit({ type: "closed" });
      },
    });
    this.ready = this.start(cwd, launcher);
  }

  private async start(cwd: string, { command, args }: Launcher) {
    // Allow 30 seconds for a cold start including tool discovery, then free the sidebar for retry.
    const deadline = setTimeout(() => {
      void this.rpc.close(new Error(startupFailure));
    }, 30_000);
    try {
      await this.rpc.request("initialize", {
        clientInfo: { name: "browzer", title: "Browzer", version: "0.1.0" },
      });
      this.rpc.notify("initialized", {});
      const result = await this.rpc.request("account/read", { refreshToken: false });
      if (account.parse(result).account === null) {
        this.emit({ type: "signedOut", message: "Sign in with Codex in your terminal." });
        await this.close();
        return false;
      }
      // https://developers.openai.com/codex/agent-approvals-security/
      // https://developers.openai.com/codex/config-reference/#approval_policy
      // Read-only by default. Allow individual prompts but never persist rule changes.
      const response = await this.rpc.request("thread/start", {
        cwd,
        ephemeral: true,
        // Same config shape as the 0.180.0 app-server mcp_server_status tests.
        config: { mcp_servers: { browzer: { command, args } } },
        sandbox: "read-only",
        approvalsReviewer: "user",
        approvalPolicy: {
          granular: {
            sandbox_approval: true,
            rules: false,
            skill_approval: false,
            request_permissions: true,
            mcp_elicitations: true,
          },
        },
      });
      this.threadId = z.object({ thread: identified }).parse(response).thread.id;
      const status = await this.browserTools(this.threadId);
      if (this.closed) return false;
      this.emit(status);
      // Some servers never answer model/list. Don't wait for it to enable sending.
      void this.listModels();
      return true;
    } catch {
      if (!this.closed) this.emit({ type: "error", message: startupFailure });
      await this.close();
      return false;
    } finally {
      clearTimeout(deadline);
    }
  }

  private async listModels() {
    try {
      const result = await this.rpc.request("model/list", {
        includeHidden: false,
        limit: modelLimit,
      });
      const models = modelPage
        .parse(result)
        .data.filter((m) => !m.hidden)
        .slice(0, modelLimit);
      if (models.length) this.emit({ type: "models", models });
    } catch {
      // Keep using Codex defaults when the optional list is unavailable.
    }
  }

  private async browserTools(threadId: string): Promise<Tools> {
    const unavailable = (reason: string): Tools => ({
      type: "browserTools",
      status: "failed",
      message: `Chat will continue without browser tools. ${reason}`,
    });
    // A slow MCP startup must not hold the rest of chat indefinitely.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Timed out")), 3000);
    });
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        if (attempt) await wait(200);
        const result = await Promise.race([
          timeout,
          this.rpc.request("mcpServerStatus/list", {
            threadId,
            serverName: "browzer",
            detail: "toolsAndAuthOnly",
          }),
        ]);
        const server = statusPage.parse(result).data.find((s) => s.name === "browzer");
        if (!server)
          return {
            type: "browserTools",
            status: "notReported",
            message: "Codex did not report Browzer. Chat will continue without browser tools.",
          };
        if (server.runtimeStatus === "starting" || server.runtimeStatus === "notStarted") continue;
        if (server.toolsError) return unavailable("Codex could not list Browzer tools.");
        if (server.runtimeStatus !== "connected") return unavailable("Browzer did not connect.");
        return {
          type: "browserTools",
          status: "connected",
          count: Object.keys(server.tools).length,
        };
      }
      return unavailable("Browzer is still starting.");
    } catch {
      return unavailable("Codex could not check the Browzer connection.");
    } finally {
      clearTimeout(timer);
    }
  }

  async send(text: string, model?: string, effort?: string) {
    if (!(await this.ready) || this.closed) throw new Error("Codex chat unavailable");
    if (this.starting || this.turnId) throw new Error("A turn is already active");
    this.starting = true;
    try {
      const result = await this.rpc.request("turn/start", {
        threadId: this.threadId,
        input: [{ type: "text", text }],
        model,
        effort,
      });
      this.turnId = z.object({ turn: identified }).parse(result).turn.id;
    } catch (error) {
      if (!this.closed) this.emit({ type: "error", message: "Could not start Codex turn." });
      throw error;
    } finally {
      this.starting = false;
    }
  }

  decide(requestId: string, answer: "allow" | "deny") {
    const request = this.approvals.get(requestId);
    if (!request) return false;
    this.approvals.delete(requestId);
    request.decision(answer === "allow");
    this.emit({ type: "permissionResolved", requestId });
    return true;
  }

  private denyAll() {
    for (const id of this.approvals.keys()) this.decide(id, "deny");
    this.files.clear();
  }

  async interrupt() {
    if (this.turnId && !this.closed && !this.stopping) {
      this.stopping = true;
      this.denyAll();
      await this.rpc.request("turn/interrupt", { threadId: this.threadId, turnId: this.turnId });
    }
  }

  close() {
    this.denyAll();
    return this.rpc.close();
  }

  private receive(method: string, params: unknown) {
    const turnId = this.turnId;
    if (!turnId || this.closed) return;
    if (method === "serverRequest/resolved") {
      const resolved = z
        .object({ threadId: id, requestId: z.union([z.number(), z.string()]) })
        .safeParse(params).data;
      if (resolved?.threadId === this.threadId)
        for (const [key, request] of this.approvals)
          if (request.wireId === resolved?.requestId) this.decide(key, "deny");
      return;
    }
    const data = notification.safeParse(params).data;
    if (!data || data.threadId !== this.threadId) return;
    if (method === "turn/completed") {
      if (data.turn?.id !== turnId) return;
      this.turnId = undefined;
      this.stopping = false;
      this.denyAll();
      if (data.turn.error) this.emit({ type: "error", message: data.turn.error.message });
      this.emit({ type: "turnCompleted", turnId, status: data.turn.status });
      return;
    }
    if (data.turnId !== turnId) return;
    const { item, itemId, delta } = data;
    if (method === "item/agentMessage/delta" && itemId && delta !== undefined)
      this.emit({ type: "textDelta", turnId, itemId, text: delta });
    if (method === "error" && data.error) this.emit({ type: "error", message: data.error.message });
    if ((method === "item/started" || method === "item/completed") && item) {
      const event = activity(item, turnId, method === "item/started");
      if (!event) return;
      if (event.kind === "file") {
        if (event.status === "running" && this.files.size < 64)
          this.files.set(
            item.id,
            (item.changes ?? [])
              .map((c) => c.path)
              .join(", ")
              .slice(0, 321),
          );
        else this.files.delete(item.id);
      }
      this.emit(event);
    }
  }
}
