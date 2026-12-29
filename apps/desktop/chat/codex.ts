import { z } from "zod";
import { ChatProcess } from "./process";

export type ChatEvent =
  | { type: "textDelta"; turnId: string; itemId: string; text: string }
  | {
      type: "itemStarted" | "itemCompleted";
      turnId: string;
      itemId: string;
      tool?: { name: string; server?: string; status?: string };
    }
  | { type: "turnCompleted"; turnId: string; status: "completed" | "interrupted" | "failed" }
  | { type: "error" | "signedOut"; message: string }
  | { type: "closed" };

const id = z.string().min(1);
const identified = z.object({ id });
const account = z.object({
  account: z.object({ type: z.enum(["chatgpt", "apiKey", "amazonBedrock", "gcp"]) }),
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
  item: z
    .object({
      id,
      type: id,
      tool: id.optional(),
      server: id.optional(),
      status: id.optional(),
    })
    .optional(),
});

export class CodexChat {
  private readonly rpc: ChatProcess;
  readonly ready: Promise<boolean>;
  private threadId?: string;
  private starting = false;
  private turnId: string | undefined;
  private closed = false;
  private checkingAccount = false;

  constructor(
    file: string,
    cwd: string,
    private readonly emit: (event: ChatEvent) => void,
  ) {
    this.rpc = new ChatProcess({
      file,
      cwd,
      args: ["app-server"],
      // Let the turn/start continuation set the id before processing coalesced notifications.
      onNotification: (method, params) => queueMicrotask(() => this.receive(method, params)),
      onRequest: (method) => {
        this.emit({ type: "error", message: `Refused Codex request: ${method}` });
        switch (method) {
          case "item/commandExecution/requestApproval":
          case "item/fileChange/requestApproval":
            return { decision: "decline" };
          case "item/permissions/requestApproval":
            return { permissions: {}, scope: "turn" };
          case "mcpServer/elicitation/request":
            return { action: "decline", content: null };
          default:
            return undefined;
        }
      },
      onClose: (error) => {
        this.closed = true;
        if (error && this.checkingAccount) this.signedOut();
        else if (error) this.emit({ type: "error", message: error.message });
        this.emit({ type: "closed" });
      },
    });
    this.ready = this.start(cwd);
  }

  private signedOut() {
    this.emit({ type: "signedOut", message: "Sign in with Codex in your terminal." });
  }

  private async start(cwd: string) {
    try {
      await this.rpc.request("initialize", {
        clientInfo: { name: "browzer", title: "Browzer", version: "0.1.0" },
      });
      this.rpc.notify("initialized", {});
      this.checkingAccount = true;
      const result = await this.rpc.request("account/read", { refreshToken: false });
      if (!account.safeParse(result).success) throw new Error("No Codex account");
      this.checkingAccount = false;
      // https://developers.openai.com/codex/agent-approvals-security/
      // https://developers.openai.com/codex/config-reference/#approval_policy
      // Read-only commands, no escalation. Only MCP prompts may reach the user.
      const response = await this.rpc.request("thread/start", {
        cwd,
        ephemeral: true,
        sandbox: "read-only",
        approvalsReviewer: "user",
        approvalPolicy: {
          granular: {
            sandbox_approval: false,
            rules: false,
            skill_approval: false,
            request_permissions: false,
            mcp_elicitations: true,
          },
        },
      });
      this.threadId = z.object({ thread: identified }).parse(response).thread.id;
      return true;
    } catch {
      if (!this.closed) {
        if (this.checkingAccount) this.signedOut();
        else this.emit({ type: "error", message: "Could not start Codex chat." });
      }
      await this.close();
      return false;
    }
  }

  async send(text: string) {
    if (!(await this.ready) || this.closed) throw new Error("Codex chat unavailable");
    if (this.starting || this.turnId) throw new Error("A turn is already active");
    this.starting = true;
    try {
      const result = await this.rpc.request("turn/start", {
        threadId: this.threadId,
        input: [{ type: "text", text }],
      });
      this.turnId = z.object({ turn: identified }).parse(result).turn.id;
    } catch (error) {
      if (!this.closed) this.emit({ type: "error", message: "Could not start Codex turn." });
      throw error;
    } finally {
      this.starting = false;
    }
  }

  async interrupt() {
    if (this.turnId && !this.closed)
      await this.rpc.request("turn/interrupt", { threadId: this.threadId, turnId: this.turnId });
  }

  close() {
    return this.rpc.close();
  }

  private receive(method: string, params: unknown) {
    const turnId = this.turnId;
    if (!turnId || this.closed) return;
    const data = notification.safeParse(params).data;
    if (!data || data.threadId !== this.threadId) return;
    if (method === "turn/completed") {
      if (data.turn?.id !== turnId) return;
      this.turnId = undefined;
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
      const name =
        item.tool ??
        (["commandExecution", "fileChange", "webSearch"].includes(item.type)
          ? item.type
          : undefined);
      this.emit({
        type: method === "item/started" ? "itemStarted" : "itemCompleted",
        turnId,
        itemId: item.id,
        ...(name && {
          tool: {
            name,
            ...(item.server && { server: item.server }),
            ...(item.status && { status: item.status }),
          },
        }),
      });
    }
  }
}
