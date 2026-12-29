import { realpathSync, statSync } from "node:fs";
import { type Action, promptDelay } from "../contract";
import type { ChatEvent, CodexChat, Launcher } from "./codex";
import type { Activity, Permission } from "./codex-events";
import { type Discovery, MIN_CODEX_VERSION } from "./discovery";

type Client = Pick<CodexChat, "ready" | "send" | "interrupt" | "decide" | "close">;
type Dependencies = {
  privateMode: boolean;
  discover(): Promise<Discovery[]>;
  launcher: Launcher;
  spawn(file: string, launcher: Launcher, emit: (event: ChatEvent) => void, cwd: string): Client;
  now(): number;
  publish(state: ChatState): void;
};

type Live = "starting" | "ready" | "running" | "stopping";
type Item = ({ type: "user" | "assistant" | "decision"; text: string } | Activity) & { at: number };
export type ChatState = {
  status: "private" | "idle" | Live | "signedOut" | "closed";
  minimum: string;
  folder: string;
  nextFolder: string;
  agents: (Pick<Discovery, "agent" | "status" | "auth"> & { version?: string | null })[];
  items: Item[];
  permissions: (Permission & { readyAt: number })[];
  message: string;
  tools: Extract<ChatEvent, { type: "browserTools" }> | null;
};

// ponytail: retain the last 120 items and at most 64 Ki characters of transcript in this window.
export const MAX_ITEMS = 120,
  MAX_CHARS = 65536;

export class ChatHost {
  private readonly state: ChatState = {
    status: "idle",
    minimum: MIN_CODEX_VERSION,
    folder: "",
    nextFolder: "",
    agents: [],
    items: [],
    permissions: [],
    message: "",
    tools: null,
  };
  private allowing = "";
  private discovery: Promise<Discovery[]> | undefined;
  private session: symbol | undefined;
  private client: Client | undefined;
  private sending: Promise<void> | undefined;
  private cleanup = Promise.resolve();

  constructor(private readonly deps: Dependencies) {}

  private publish(message?: string) {
    if (message !== undefined) this.state.message = message.slice(0, 320);
    this.deps.publish(this.state);
  }

  private directory(path: string) {
    try {
      if (this.deps.privateMode || !statSync(path).isDirectory()) return null;
      return realpathSync(path);
    } catch {
      return null;
    }
  }

  choose(path: string) {
    const folder = this.directory(path);
    if (!folder) return null;
    this.state.nextFolder = folder;
    this.publish();
    return folder;
  }

  async inspect() {
    if (this.deps.privateMode) {
      this.state.status = "private";
      return this.publish("Chat is unavailable in private windows.");
    }
    this.discovery ??= this.deps.discover().catch(() => []);
    const agents = await this.discovery;
    this.state.agents = agents.map((a) => {
      if (a.status === "missing") return a;
      const { file: _, ...details } = a;
      return details;
    });
    this.publish();
    return agents.find((a) => a.agent === "codex");
  }

  private append(item: Item) {
    const items = this.state.items;
    if (item.type === "activity") {
      const index = items.findIndex(
        (e) => e.type === "activity" && e.turnId === item.turnId && e.id === item.id,
      );
      if (index >= 0) items.splice(index, 1);
    }
    items.push(item);
    let remaining = MAX_CHARS;
    for (const [index, entry] of items.toReversed().entries()) {
      remaining -=
        entry.type === "activity"
          ? entry.id.length + entry.turnId.length + entry.title.length + entry.detail.length
          : entry.text.length;
      if (remaining < 0 || index >= MAX_ITEMS) return items.splice(0, items.length - index);
    }
  }

  private receive(event: ChatEvent) {
    const state = this.state;
    const at = this.deps.now();
    switch (event.type) {
      case "textDelta": {
        const last = state.items.at(-1);
        const text = last?.type === "assistant" ? last.text : "";
        if (last?.type === "assistant") state.items.pop();
        this.append({ type: "assistant", text: (text + event.text).slice(-MAX_CHARS), at });
        break;
      }
      case "activity":
        this.append({ ...event, at });
        break;
      case "permission":
        state.permissions.push({ ...event, readyAt: at + promptDelay });
        break;
      case "permissionResolved": {
        const request = state.permissions.find((p) => p.requestId === event.requestId);
        if (request)
          this.append({
            type: "decision",
            at,
            text: `${event.requestId === this.allowing ? "Allowed" : "Denied"} · ${request.summary}`,
          });
        state.permissions = state.permissions.filter((p) => p.requestId !== event.requestId);
        break;
      }
      case "turnCompleted":
        if (event.status === "interrupted") state.message = "Stopped";
        state.status = "ready";
        state.permissions = [];
        break;
      case "browserTools":
        state.tools = event;
        break;
      case "error":
        return this.publish(event.message);
      case "signedOut":
        state.status = "signedOut";
        return this.publish(event.message);
      case "closed":
        return this.close(true);
    }
    this.publish();
  }

  async act(action: Extract<Action, ["chat", ...unknown[]]>) {
    if (this.deps.privateMode) return this.inspect();
    if (action[1] === "retry" && !this.session) {
      this.discovery = undefined;
      this.state.status = "idle";
      this.state.folder = "";
      this.state.message = "";
      return this.inspect();
    }
    if (action[1] === "start") {
      if (this.session) return this.publish("This window already has a chat.");
      const folder = action[2];
      if (folder !== this.state.nextFolder)
        return this.publish("Choose a working folder in this window.");
      const key = Symbol();
      this.session = key;
      this.state.status = "starting";
      this.publish("");
      const [agent] = await Promise.all([this.inspect(), this.cleanup]);
      if (this.session !== key) return;
      if (folder !== this.state.nextFolder || this.directory(folder) !== folder) {
        this.session = undefined;
        this.state.status = "idle";
        return this.publish("Choose a working folder in this window.");
      }
      if (agent?.status !== "supported") {
        this.session = undefined;
        this.discovery = undefined;
        this.state.status = "idle";
        return this.publish("Install or update Codex in your terminal.");
      }
      this.state.items = [];
      try {
        this.state.folder = folder;
        const receive = (event: ChatEvent) => {
          if (this.session === key) this.receive(event);
        };
        const client = this.deps.spawn(agent.file, this.deps.launcher, receive, folder);
        this.client = client;
        const ready = await client.ready;
        if (this.session !== key) return;
        if (!ready) return this.close();
        this.state.status = "ready";
        this.publish();
      } catch {
        if (this.session === key) {
          void this.close();
          this.publish("Could not start Codex.");
        }
      }
      return;
    }
    if (!this.session) return this.publish("Start a chat in this window first.");
    if (action[1] === "close") return this.close();
    const client = this.client;
    if (!client) return this.publish("Chat is starting.");
    if (action[1] === "decide") {
      const request = this.state.permissions.find((p) => p.requestId === action[2]);
      if (!request) return this.publish("This request is no longer pending.");
      if (this.deps.now() < request.readyAt) return;
      this.allowing = action[3] === "allow" ? action[2] : "";
      if (!client.decide(action[2], action[3])) this.publish("This request is no longer pending.");
      this.allowing = "";
      return;
    }
    try {
      if (action[1] === "send" && this.state.status === "ready") {
        this.state.status = "running";
        this.append({ type: "user", text: action[2], at: this.deps.now() });
        this.publish("");
        this.sending = client.send(action[2]);
        await this.sending;
      } else if (action[1] === "stop" && this.state.status === "running") {
        this.state.status = "stopping";
        this.publish();
        await this.sending;
        if (this.client === client && this.state.status === "stopping") await client.interrupt();
      } else this.publish("Chat is not ready for that action.");
    } catch {
      if (this.client === client) {
        if (this.state.status === "stopping") void this.close();
        else this.state.status = "ready";
        this.publish("The chat action failed.");
      }
    }
  }

  close(exited = false) {
    const client = this.client;
    this.session = undefined;
    this.client = undefined;
    this.sending = undefined;
    if (client) {
      if (!exited) void client.interrupt().catch(() => {});
      this.cleanup = client.close().catch(() => {});
    }
    if (this.deps.privateMode) return this.cleanup;
    this.state.permissions = [];
    this.state.tools = null;
    if (!exited) this.state.items = [];
    if (!exited || this.state.status !== "signedOut") this.state.status = "closed";
    this.publish(exited ? undefined : "");
    return this.cleanup;
  }
}
