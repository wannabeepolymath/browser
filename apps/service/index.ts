import { Database, SQLiteError } from "bun:sqlite";
import { timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import os, { homedir } from "node:os";
import { dirname, join } from "node:path";
import { type HostedDriver, IdentityError, type IdentitySecrets } from "@browzer/browser-runtime";
import { Scheduler, UnknownPreset } from "@browzer/core";
import {
  type ActionRequest,
  type Agent,
  type ErrorCode,
  emergencyStoppedMessage,
  hello,
  type Input,
  inputMessage,
  isOperation,
  lines,
  maxRequestBytes,
  maxResponseBytes,
  operations,
  type ServiceEvent,
} from "@browzer/protocol";
import { openStore } from "@browzer/storage";
import { devDependencies } from "../../package.json";
import { MigrationError, moveData } from "../../packages/storage/rename";
import { previews } from "./preview";
import { codeOf, createHost, Fault, type Principal } from "./tasks";

class AlreadyRunning extends Error {}
class UnsupportedRuntime extends Error {}

export function checkServiceRuntime(version: string) {
  // Older Bun can close a reused SQLite descriptor when collecting Chromium's pipes.
  if (!Bun.semver.satisfies(version, `>=${devDependencies.bun}`))
    throw new UnsupportedRuntime(
      `Browzer needs Bun ${devDependencies.bun} or newer, so run \`bun run service\` from the repository root.`,
    );
}

const item = { service: "Browzer", name: "saved-sign-ins" };
function keychain(): IdentitySecrets {
  return { get: () => Bun.secrets.get(item), set: (value) => Bun.secrets.set({ ...item, value }) };
}
export const identityStores = { keychain, memory: memorySecrets };
export function identitySecrets(env: NodeJS.ProcessEnv): IdentitySecrets {
  // Only process entry points opt into the Keychain. No request can choose the store.
  if (!env.BROWZER_SMOKE_DIR && env.BROWZER_TEST_SERVICE !== "1") return identityStores.keychain();
  return identityStores.memory(env.BROWZER_TEST_IDENTITY_KEY);
}
function memorySecrets(key: string | null = null): IdentitySecrets {
  return {
    get: async () => key,
    set: async (value) => {
      key = value;
    },
  };
}

type Options = {
  idleNow?: () => number;
  secrets?: IdentitySecrets;
  limits?: { tasks?: number; pages?: number };
  preset?: string;
  sampleLoad?: () => number;
  socketPath?: string;
  controlToken?: string | undefined;
  graceMs?: number;
  approvalMs?: number;
  hosted?: HostedDriver;
  downloads?: string | undefined;
};
type Peer = Principal & { id: string; token: string };
type Id = number | string;
function validId(id: unknown): id is Id {
  return Number.isSafeInteger(id) || (typeof id === "string" && id.length <= 256);
}
function failure(id: Id | null, code: ErrorCode, number = -32000, fault?: Fault) {
  const data = { code, ...fault?.details };
  return { jsonrpc: "2.0", id, error: { code: number, message: code, data } };
}

// ponytail: load misses memory pressure. macOS free RAM excludes reclaimable cache;
// add native pressure notifications if we need to detect memory-only contention.
const loadPerCore = () => (os.loadavg()[0] ?? 0) / os.availableParallelism();

export async function startService({
  idleNow,
  limits,
  secrets = identityStores.memory(),
  preset = process.env.BROWZER_PRESET ?? "balanced",
  // ponytail: background jobs can keep load high indefinitely. Measure foreground
  // latency before using this signal to limit parallel work in the other presets.
  sampleLoad,
  socketPath = process.env.BROWZER_SOCKET ?? join(homedir(), ".browzer", "service.sock"),
  controlToken,
  graceMs = 30000,
  approvalMs = 60000,
  hosted,
  downloads,
}: Options = {}) {
  checkServiceRuntime(Bun.version);
  const scheduler = new Scheduler(
    { ...limits, preset },
    sampleLoad ?? ((current) => (current === "battery-saver" ? loadPerCore() : 0)),
  );
  const dir = dirname(socketPath);
  const previous = dir === join(homedir(), ".browzer") ? join(homedir(), ".pool") : undefined;
  if (previous) moveData(previous, dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700)
    throw new Error("Service requires a private directory");
  // A kernel-backed SQLite lock is released even on SIGKILL, without a PID reuse race.
  const lock = new Database(join(dir, "service.lock"));
  const sockets = new Set<Socket>();
  const viewers = new Set<ReturnType<typeof previews>>();
  const work = new Set<Promise<void>>();
  const resumes = new Map<string, { agent: Agent; timer: ReturnType<typeof setTimeout> }>();
  const registrations = new Map<
    string,
    { connected: true } | { connected: false; resumeUntil: number }
  >();
  const listeners = new Set<(e: ServiceEvent) => void>();
  function notify(event: ServiceEvent) {
    for (const send of listeners) send(event);
  }
  let stopping = false;
  let store: ReturnType<typeof openStore> | undefined;
  let host: Awaited<ReturnType<typeof createHost>> | undefined;
  const server = createServer(serve);
  function track(p: Promise<void>) {
    work.add(p);
    void p.catch(() => {}).finally(() => work.delete(p));
  }
  function serve(socket: Socket) {
    if (!store || !host || stopping) return socket.destroy();
    const db = store;
    const tasks = host;
    sockets.add(socket);
    const requests = new Map<Id, AbortController>();
    const subscriptions = new Map<Id, (e: ServiceEvent) => void>();
    let peer: Peer | undefined;
    function write(value: unknown) {
      if (socket.destroyed || !socket.writable) return;
      const line = JSON.stringify(value);
      if (Buffer.byteLength(line) > maxResponseBytes || socket.writableLength > maxResponseBytes)
        return socket.destroy();
      socket.write(`${line}\n`);
    }
    const streams = previews((frame) =>
      write({ jsonrpc: "2.0", method: "preview", params: frame }),
    );
    viewers.add(streams);
    function onClose(e: ServiceEvent) {
      if (e.type === "state" && e.operation === "tab_close" && e.tabId)
        track(streams.close(e.tabId));
    }
    listeners.add(onClose);
    function cancel(id: Id) {
      requests.get(id)?.abort(new Fault("cancelled"));
      const sub = subscriptions.get(id);
      if (sub) listeners.delete(sub);
      subscriptions.delete(id);
    }
    function register(params: unknown) {
      const parsed = hello.safeParse(params);
      if (peer || !parsed.success) throw new Fault("invalid_request");
      const { name, resumeToken, controlToken: presented } = parsed.data;
      const saved = resumeToken && resumes.get(resumeToken);
      if (resumeToken && !saved) throw new Fault("unauthorized");
      const actual = Buffer.from(presented ?? "");
      const expected = Buffer.from(controlToken ?? "");
      const human =
        expected.length > 0 &&
        expected.length === actual.length &&
        timingSafeEqual(actual, expected);
      const agent = saved ? saved.agent : { id: crypto.randomUUID() };
      if (saved && resumeToken) {
        clearTimeout(saved.timer);
        resumes.delete(resumeToken);
      } else db.agents.create(agent, name);
      const id = crypto.randomUUID();
      peer = { agent, human, id, token: crypto.randomUUID() };
      db.connections.create({ id, agent });
      registrations.set(agent.id, { connected: true });
      notify({
        type: "connection",
        agentId: agent.id,
        connectionId: id,
        at: Date.now(),
        operation: saved ? "reconnected" : "connected",
      });
      return { agentId: agent.id, connectionId: id, resumeToken: peer.token };
    }

    async function handle(line: string) {
      let msg: {
        jsonrpc?: unknown;
        method?: unknown;
        id?: unknown;
        params?: Record<string, unknown>;
      };
      try {
        msg = JSON.parse(line);
      } catch {
        write(failure(null, "invalid_request", -32700));
        return;
      }
      if (msg?.jsonrpc !== "2.0" || typeof msg.method !== "string") {
        write(failure(null, "invalid_request", -32600));
        return;
      }
      const { method, id, params = {} } = msg;
      if (method === "$/cancelRequest" && id === undefined) {
        if (validId(params?.id)) cancel(params.id);
        return;
      }
      if (
        method === "$/previewAck" &&
        id === undefined &&
        peer?.human &&
        typeof params?.subscriptionId === "string"
      ) {
        streams.ack(params.subscriptionId);
        return;
      }
      if (!validId(id) || requests.has(id) || subscriptions.has(id)) {
        write(failure(null, "invalid_request", -32600));
        return;
      }
      const reply = (result: unknown) => write({ jsonrpc: "2.0", id, result });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (method === "hello") {
          reply(register(params));
          return;
        }
        if (!isOperation(method)) {
          write(failure(id, "invalid_request", -32601));
          return;
        }
        const op = operations[method];
        if (op.role === "human" && !peer?.human) throw new Fault("unauthorized");
        if (!peer) register({ name: "anonymous" });
        if (!peer) throw new Fault("unauthorized");
        const closing = method === "session_close" || method === "tab_close";
        if (
          tasks.emergencyStopped &&
          op.role === "agent" &&
          !op.readOnly &&
          !closing &&
          method !== "session_pause"
        )
          throw new Fault("emergency_stopped", { message: emergencyStoppedMessage });
        if (
          requests.size + subscriptions.size >= 64 &&
          method !== "stop_task" &&
          method !== "stop_all" &&
          method !== "emergency_stop"
        )
          throw new Fault("busy");
        const parsed = op.input.safeParse(params);
        if (!parsed.success) {
          const fault = new Fault("invalid_request", {
            message: inputMessage(parsed.error.issues),
          });
          write(failure(id, fault.code, -32602, fault));
          return;
        }
        if (
          method === "grant_create" &&
          !registrations.has((parsed.data as Input<"grant_create">).agentId)
        )
          throw new Fault("invalid_request", {
            message: "This agent disconnected and can no longer resume.",
          });
        // stopAll already closed every agent session. Acknowledge late cleanup, but
        // still let the owner close a private sign-in opened during the stop.
        if (tasks.emergencyStopped && closing && !peer.human) return void reply(null);
        if (method === "events_subscribe") {
          const sub = (event: ServiceEvent) => {
            if (!params.taskId || params.taskId === event.taskId)
              write({ jsonrpc: "2.0", method: "event", params: { id, event } });
          };
          listeners.add(sub);
          subscriptions.set(id, sub);
          reply(null);
          return;
        }
        if (method === "service_shutdown") {
          reply(null);
          setImmediate(
            () =>
              void close().catch(() => {
                process.exitCode = 1;
              }),
          );
          return;
        }
        const controller = new AbortController();
        const { signal } = controller;
        requests.set(id, controller);
        const kind = method === "action_run" ? (parsed.data as ActionRequest).action.kind : "";
        const timeout =
          kind === "wait" || "waitMs" in parsed.data
            ? 40000
            : method === "identity_open" || ["goto", "back", "forward", "reload"].includes(kind)
              ? 30000
              : 10000;
        timer = setTimeout(() => controller.abort(new Fault("timeout")), timeout);
        // Only the runtime can distinguish queued cancellation from an action already dispatched.
        const value =
          method === "preview_subscribe"
            ? await streams.add(
                tasks.browserFor(String(params.tabId)),
                parsed.data as Input<"preview_subscribe">,
              )
            : method === "preview_unsubscribe"
              ? await streams.remove(String(params.subscriptionId))
              : await tasks.handlers[method](parsed.data as never, { principal: peer, signal });
        const output = op.output.safeParse(value ?? null);
        if (!output.success) throw new Fault("invalid_request");
        write({
          jsonrpc: "2.0",
          id,
          result: output.data,
          cancelTooLate: tasks.late.has(signal) ? method : undefined,
        });
      } catch (error) {
        const fault =
          error instanceof IdentityError
            ? new Fault("permission_denied", { message: error.message })
            : error;
        write(failure(id, codeOf(fault), -32000, fault instanceof Fault ? fault : undefined));
      } finally {
        clearTimeout(timer);
        requests.delete(id);
      }
    }
    socket.on(
      "data",
      lines(
        maxRequestBytes,
        (line) => {
          if (!stopping && socket.writable) track(handle(line));
        },
        () => socket.end(`${JSON.stringify(failure(null, "invalid_request", -32600))}\n`),
      ),
    );
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      viewers.delete(streams);
      sockets.delete(socket);
      listeners.delete(onClose);
      track(streams.close());
      for (const id of subscriptions.keys()) cancel(id);
      for (const id of requests.keys()) cancel(id);
      if (!peer) return;
      tasks.releaseHold(peer);
      const { agent, token, id } = peer;
      db.connections.close(id);
      notify({
        type: "connection",
        agentId: agent.id,
        connectionId: id,
        at: Date.now(),
        operation: "disconnected",
      });
      if (stopping) return;
      tasks.pause(agent);
      const timer = setTimeout(() => {
        resumes.delete(token);
        registrations.delete(agent.id);
        track(tasks.disconnect(agent));
      }, graceMs);
      registrations.set(agent.id, { connected: false, resumeUntil: Date.now() + graceMs });
      resumes.set(token, { agent, timer });
    });
  }

  let closing: Promise<void> | undefined;
  function close() {
    closing ??= shutdown().then(() => {
      // A lost child-close event can leave Playwright's own timer running.
      // Only the standalone service owns the process.
      if (import.meta.main) process.exit();
    });
    return closing;
  }
  async function shutdown() {
    stopping = true;
    for (const { timer } of resumes.values()) clearTimeout(timer);
    const closed = server.listening
      ? new Promise<void>((resolve) => server.close(() => resolve()))
      : undefined;
    // Bun can finish server.close before individual sockets emit their disconnects.
    const disconnected: Promise<void>[] = [];
    for (const socket of sockets) {
      disconnected.push(new Promise((resolve) => socket.once("close", () => resolve())));
      socket.destroy();
    }
    try {
      await Promise.all([closed, ...disconnected]);
      await host?.shutdown();
      await Promise.allSettled(work);
    } finally {
      store?.close();
      if (closed) rmSync(socketPath, { force: true });
      lock.close();
    }
  }
  try {
    // Reserve the sole writer slot. EXCLUSIVE also needs every contender's
    // transient read lock to clear, so simultaneous upgrades can all fail.
    try {
      lock.run("BEGIN IMMEDIATE");
    } catch (error) {
      if (error instanceof SQLiteError && error.code === "SQLITE_BUSY")
        throw new AlreadyRunning("Service already running", { cause: error });
      throw error;
    }
    if (existsSync(socketPath) && !lstatSync(socketPath).isSocket())
      throw new Error("Invalid socket path");
    rmSync(socketPath, { force: true });
    const database = join(dir, "browzer.sqlite");
    moveData(join(dir, "pool.sqlite"), database, true);
    store = openStore(database, previous);
    store.recoverAfterRestart();
    const count = () => sockets.size;
    host = await createHost(
      store,
      dir,
      approvalMs,
      notify,
      count,
      track,
      scheduler,
      secrets,
      hosted,
      downloads,
      idleNow,
      (id) => [...viewers].some((v) => v.has(id)),
      (id) => registrations.get(id),
    );
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    chmodSync(socketPath, 0o600);
    return { socketPath, close, sweepIdle: host.sweepIdle };
  } catch (error) {
    await shutdown();
    throw error;
  }
}

if (import.meta.main) {
  const controlToken = process.env.BROWZER_CONTROL_TOKEN;
  delete process.env.BROWZER_CONTROL_TOKEN;
  try {
    const service = await startService({ controlToken, secrets: identitySecrets(process.env) });
    const stop = () => {
      void service.close().catch(() => {
        process.exitCode = 1;
      });
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  } catch (error) {
    if (!(error instanceof AlreadyRunning)) {
      console.error(
        error instanceof UnsupportedRuntime ||
          error instanceof UnknownPreset ||
          error instanceof MigrationError
          ? error.message
          : "Browzer service startup failed. Check the service lock and directory permissions.",
      );
      process.exitCode = 1;
    }
  }
}
