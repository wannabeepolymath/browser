import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import { agentEnvironment } from "./discovery";

export const MAX_LINE_BYTES = 1024 * 1024;
export const MAX_PENDING = 64;

const rpcError = z.object({ code: z.number(), message: z.string() });

export type Reply = (result?: unknown) => void;

type Options = {
  file: string;
  args: string[];
  cwd: string;
  taskToken?: string;
  onNotification(method: string, params: unknown): void;
  // Return true to take ownership of a deferred reply.
  onRequest?(method: string, params: unknown, reply: Reply, id: string | number): boolean;
  onClose?(error?: Error): void;
};

type Pending = { resolve(value: unknown): void; reject(error: Error): void };

export class ChatProcess {
  private readonly child;
  private readonly pending = new Map<number, Pending>();
  private readonly incoming = new Map<string | number, Reply>();
  private nextId = 1;
  private readonly line = Buffer.allocUnsafe(MAX_LINE_BYTES);
  private length = 0;
  private queued = 0;
  private closing?: Promise<void>;
  private readonly exited = Promise.withResolvers<void>();

  constructor(private readonly options: Options) {
    const { file, args, cwd } = options;
    if (!isAbsolute(file) || !isAbsolute(cwd))
      throw new Error("Expected absolute agent path and cwd");
    const child = spawn(file, args, {
      cwd,
      env: {
        ...agentEnvironment(),
        ...(options.taskToken && { BROWZER_TASK_TOKEN: options.taskToken }),
      },
      detached: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    this.child = child;
    child.stdout.on("data", (chunk: Buffer) => this.read(chunk));
    child.stdout.on("error", (error) => this.close(error));
    child.stdin.on("error", (error) => this.close(error));
    child.once("error", (error) => {
      this.exited.resolve();
      this.close(error);
    });
    child.once("exit", (code, signal) => {
      this.exited.resolve();
      this.close(new Error(`Agent exited (${signal ?? code})`));
    });
    child.stdout.once("end", () => this.close(new Error("Agent output closed")));
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.closing) return Promise.reject(new Error("Agent closed"));
    if (this.pending.size + this.incoming.size >= MAX_PENDING) {
      const error = new Error("Too many pending agent requests");
      this.close(error);
      return Promise.reject(error);
    }
    const id = this.nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    this.pending.set(id, { resolve, reject });
    this.write({ id, method, params });
    return promise;
  }

  notify(method: string, params: unknown) {
    if (this.closing) throw new Error("Agent closed");
    this.write({ method, params });
  }

  private write(message: unknown) {
    try {
      const data = JSON.stringify(message);
      const bytes = Buffer.byteLength(data);
      if (bytes > MAX_LINE_BYTES) throw new Error("Agent input line too long");
      if (this.queued + bytes > 2 * MAX_LINE_BYTES) throw new Error("Agent input backed up");
      this.queued += bytes;
      this.child.stdin.write(`${data}\n`, () => {
        this.queued -= bytes;
      });
    } catch (error) {
      this.close(error as Error);
    }
  }

  private read(chunk: Buffer) {
    let start = 0;
    while (!this.closing && start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      if (this.length + end - start > MAX_LINE_BYTES) {
        this.close(new Error("Agent output line too long"));
        return;
      }
      this.length += chunk.copy(this.line, this.length, start, end);
      if (newline < 0) return;
      const line = this.line.toString("utf8", 0, this.length);
      this.length = 0;
      start = newline + 1;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (!message || typeof message !== "object") continue;
      const { id, method, params, result, error } = message;
      if ("method" in message) {
        if (typeof method !== "string") continue;
        if (!("id" in message)) this.options.onNotification(method, params);
        else if (typeof id === "number" || typeof id === "string") {
          if (this.incoming.has(id)) continue;
          if (this.pending.size + this.incoming.size >= MAX_PENDING) {
            this.close(new Error("Too many pending agent requests"));
            return;
          }
          let answered = false;
          const reply: Reply = (result) => {
            if (answered || this.closing) return;
            answered = true;
            this.incoming.delete(id);
            this.write(
              result === undefined
                ? { id, error: { code: -32601, message: "Request refused" } }
                : { id, result },
            );
          };
          this.incoming.set(id, reply);
          try {
            if (!this.options.onRequest?.(method, params, reply, id)) reply();
          } catch {
            reply();
          }
        }
        continue;
      }
      if (typeof id !== "number") continue;
      const pending = this.pending.get(id);
      if (!pending || Object.hasOwn(message, "error") === Object.hasOwn(message, "result"))
        continue;
      if ("error" in message) {
        const parsed = rpcError.safeParse(error);
        if (!parsed.success) continue;
        pending.reject(new Error(parsed.data.message));
      } else pending.resolve(result);
      this.pending.delete(id);
    }
  }

  close(error?: Error): Promise<void> {
    if (this.closing) return this.closing;
    if (!error) for (const reply of this.incoming.values()) reply();
    if (this.closing) return this.closing;
    this.closing = this.shutdown();
    for (const request of this.pending.values()) request.reject(error ?? new Error("Agent closed"));
    this.pending.clear();
    this.incoming.clear();
    this.options.onClose?.(error);
    return this.closing;
  }

  private async shutdown() {
    const { pid, stdin, stdout } = this.child;
    stdin.end();
    if (!pid || pid <= 1) return;
    // The leader can exit before descendants, even while they hold its pipes open.
    const signalGroup = (signal: NodeJS.Signals | 0) => {
      try {
        process.kill(-pid, signal);
        return true;
      } catch (error) {
        // macOS answers EPERM, not ESRCH, while only unreaped members of the group remain.
        const { code } = error as NodeJS.ErrnoException;
        if (code !== "ESRCH" && code !== "EPERM") throw error;
        return false;
      }
    };
    await Promise.race([this.exited.promise, wait(250)]);
    if (signalGroup("SIGTERM")) {
      for (let i = 0; i < 10 && signalGroup(0); i++) await wait(25);
      if (signalGroup(0)) signalGroup("SIGKILL");
    }
    await this.exited.promise;
    stdout.destroy();
    stdin.destroy();
  }
}
