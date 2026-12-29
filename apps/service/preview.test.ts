import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runtime } from "@browzer/browser-runtime";
import type { PreviewFrame } from "@browzer/protocol";
import type { SessionDriver } from "../../packages/browser-runtime/driver";
import { type Client, connect } from "../../packages/sdk";
import { startService } from ".";

let dir: string, service: Awaited<ReturnType<typeof startService>>;
let agent: Client, owner: Client, sessionId: string, tabId: string;
let frames: PreviewFrame[];
let notify: ((x: number, y: number) => void) | undefined;
let navigate: (origin: string) => void, emit: () => Promise<void>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "browzer-preview-"));
  const socketPath = join(dir, "browzer.sock");
  const controlToken = crypto.randomUUID();
  const hosted = {
    available: true,
    async session(): Promise<SessionDriver> {
      let pages = 0;
      return {
        close: async () => {},
        stopDiagnostics: async () => {},
        async openPage(receive) {
          const visit = (origin: string) => receive({ type: "navigation", origin });
          if (++pages === 1) navigate = visit;
          else visit("https://sibling.example");
          return {
            close: async () => receive({ type: "closed" }),
            execute: async () => ({
              id: "view",
              url: "https://public.example",
              title: "Public page",
              text: "",
              truncated: false,
              elements: [],
            }),
            inspectClick: async () => {
              throw Error("Unexpected click");
            },
            activate: async () => null,
            setControl: async () => {},
            humanInput: async () => undefined,
            answerFiles: async () => {},
            diagnostics: async () => undefined,
            preview: async ({ onPointer }, onFrame) => {
              notify = onPointer;
              emit = async () =>
                onFrame({
                  data: Buffer.from("pixels"),
                  timestamp: Date.now(),
                  viewportWidth: 800,
                  viewportHeight: 600,
                });
              return async () => {};
            },
          };
        },
      };
    },
  };
  const launch = spyOn(Runtime, "start").mockResolvedValue({
    onDisconnect() {},
    close: async () => {},
  } as unknown as Runtime);
  try {
    service = await startService({ socketPath, controlToken, hosted });
  } finally {
    launch.mockRestore();
  }
  agent = await connect({ socketPath, name: "agent" });
  owner = await connect({ socketPath, controlToken, name: "owner" });
  frames = [];
  owner.onPreview((frame) => {
    frames.push(frame);
  });
  sessionId = (await agent.session_create({ engine: "hosted" })).id;
  tabId = (await agent.tab_create({ sessionId })).id;
  await owner.preview_subscribe({ tabId });
});

afterEach(async () => {
  await agent?.close();
  await owner?.close();
  await service?.close();
  rmSync(dir, { recursive: true, force: true });
});

test("only an opted-in owner sees live points, even with a frame outstanding", async () => {
  expect(notify).toBeUndefined();
  const seen = mock(() => {});
  const leaked = mock(() => {});
  const options = { tabId, pointer: true };
  await expect(agent.preview_subscribe(options)).rejects.toMatchObject({ code: "unauthorized" });
  agent.onPreview(() => {}, leaked);
  owner.onPreview(() => new Promise(() => {}), seen);
  const sub = await owner.preview_subscribe(options);
  void emit();
  notify?.(312, 127);
  await owner.preview_unsubscribe(sub);
  notify?.(111, 222);
  const events = await owner.events_list({ taskId: sessionId });
  expect(seen.mock.calls).toMatchObject([[{ ...sub, tabId, pointer: { x: 312, y: 127 } }]]);
  expect(leaked).not.toHaveBeenCalled();
  expect(JSON.stringify(events)).not.toContain("pointer");
});

test("only the owner can read usage, including a live hosted task", async () => {
  await expect(agent.agent_usage({ days: 1 })).rejects.toMatchObject({ code: "unauthorized" });
  expect(await owner.agent_usage({ days: 7 })).toMatchObject([
    { agentId: agent.agentId, tasks: 1, pages: 1, actions: 0 },
  ]);
});

test("an owner can still receive preview frames without an HTTP(S) origin", async () => {
  await emit();
  navigate("file:///private/document");
  await emit();
  expect(frames).toHaveLength(2);
  for (const frame of frames) {
    expect(frame).toMatchObject({ tabId, base64: Buffer.from("pixels").toString("base64") });
    expect(frame.host ?? null).toBeNull();
  }
});

test("each frame names only its own tab’s current host, even after silent navigation", async () => {
  navigate("https://user:password@first.example:8443/path?q=hidden#fragment");
  await agent.tab_create({ sessionId });
  await emit();
  navigate("http://second.example:80");
  await emit();
  navigate("null");
  await emit();
  expect(frames.map((frame) => frame.host ?? null)).toEqual([
    "first.example:8443",
    "second.example",
    null,
  ]);
});

test("a takeover preview host stays out of agent replies and retained events", async () => {
  const host = "owner-only-canary.example";
  const agentFrames: PreviewFrame[] = [];
  agent.onPreview((frame) => {
    agentFrames.push(frame);
  });
  await expect(agent.preview_subscribe({ tabId })).rejects.toMatchObject({ code: "unauthorized" });
  const { generation } = await owner.takeover({ tabId });
  navigate(`https://${host}`);
  await emit();
  const observed: unknown[] = [
    await agent.session_list(),
    await agent.session_status({ sessionId }),
    await agent.tab_list({ sessionId }),
  ];
  const refusal = await agent
    .action_run({ tabId, generation, action: { kind: "snapshot" } })
    .catch((error) => error);
  expect(refusal).toMatchObject({ code: "not_owner" });
  observed.push(refusal, refusal.message);
  navigate("https://public.example");
  const back = await owner.handback({ tabId, generation });
  observed.push(
    await agent.action_run({ tabId, generation: back.generation, action: { kind: "snapshot" } }),
  );
  using db = new Database(join(dir, "browzer.sqlite"), { readonly: true });
  const events = db.query("SELECT event FROM events").all();
  expect(events.length).toBeGreaterThan(0);
  expect(agentFrames).toEqual([]);
  expect(
    JSON.stringify([events, observed, await owner.events_list({ taskId: sessionId })]),
  ).not.toContain(host);
  expect(frames).toMatchObject([{ tabId, host }]);
});
