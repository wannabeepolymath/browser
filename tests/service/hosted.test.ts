import { Database } from "bun:sqlite";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { cli } from "../../apps/cli/setup";
import { Client as Mcp, StdioClientTransport } from "../../apps/mcp/test-client";
import { startService } from "../../apps/service";
import * as downloads from "../../apps/service/download";
import { type AgentSession, type Options, Runtime } from "../../packages/browser-runtime";
import type { PageDriver, PageEvent, SessionDriver } from "../../packages/browser-runtime/driver";
import { formatReview } from "../../packages/browser-runtime/isolated";
import { Refusal } from "../../packages/core";
import type { Action, ErrorCode, TaskEvent } from "../../packages/protocol";
import { type Client, connect, openSession, runParallel } from "../../packages/sdk";
import { openStore } from "../../packages/storage";
import { until } from "../client";

const url = "http://127.0.0.1:9000";
const log = (engine: string) => ({
  console: [{ type: "log", text: `${engine} ready` }],
  errors: [],
  network: [{ url: `${url}/${engine}`, method: "GET", status: 200, durationMs: 25, failure: null }],
});
const hosted = { engine: "hosted" } as const;
function fake(engine: "hosted" | "headless") {
  const sessions = new Set<() => void>();
  return {
    available: true,
    origins: [] as readonly string[],
    viewport: undefined as Options["viewport"],
    files: new Map<string, { guid: string; bytes: number; origin: string; name: string }>(),
    clicks: 0,
    lastPage: undefined as { page: PageDriver; receive: (e: PageEvent) => void } | undefined,
    read: async () => "Visit",
    loseOnClick: false,
    prepareClick: undefined as (() => Promise<void>) | undefined,
    disconnect() {
      this.available = false;
      for (const lose of sessions) lose();
    },
    async session(
      origins: readonly string[],
      lost: () => void,
      _signal?: AbortSignal,
      viewport?: Options["viewport"],
    ): Promise<SessionDriver> {
      this.origins = origins;
      this.viewport = viewport;
      const pages = new Set<(e: PageEvent) => void>();
      const close = async () => {
        sessions.delete(lose);
        for (const receive of pages) receive({ type: "closed" });
        pages.clear();
      };
      const lose = () => {
        void close();
        lost();
      };
      sessions.add(lose);
      return {
        close,
        stopDiagnostics: async () => {},
        openPage: async (receive) => {
          pages.add(receive);
          const page: PageDriver = {
            async close() {
              if (pages.delete(receive)) receive({ type: "closed" });
            },
            execute: async (_, action) =>
              action.kind === "snapshot"
                ? {
                    id: "sample",
                    url,
                    title: "Visit",
                    text: "Book",
                    truncated: false,
                    elements: [],
                  }
                : action.kind === "text"
                  ? this.read()
                  : "Visit",
            inspectClick: async (_, ref) => ({
              url,
              site: url,
              name: ref === "submit" ? "Submit details" : "Book visit",
              destination: url,
              testId: null,
              details: "09:00",
              submits: true,
              ambiguous: false,
              link: false,
              method: "post",
              implicitWrite: false,
              nameConsequence: ref === "submit" ? "submit" : "purchase",
              payment: false,
              password: false,
            }),
            activate: async (_, _ref, _expected, before) => {
              if (this.prepareClick) await this.prepareClick();
              before?.();
              this.clicks++;
              if (this.loseOnClick) this.disconnect();
              return null;
            },
            setControl: async () => {},
            humanInput: async () => undefined,
            answerFiles: async () => {},
            preview: async () => async () => {},
            download: (id) => this.files.get(id),
            diagnostics: async () => log(engine),
          };
          this.lastPage = { page, receive };
          return page;
        },
      };
    },
  };
}

let desktop: ReturnType<typeof fake>, headless: ReturnType<typeof fake>;
let c: Client, human: Client, service: Awaited<ReturnType<typeof startService>>, dir: string;
let stopHeadless: () => void, restore: () => void;
let browser: AgentSession;
async function start(
  withDesktop = true,
  exports = false,
  approvalMs = 60000,
  admission: Parameters<typeof startService>[0] = {},
) {
  desktop = fake("hosted");
  headless = fake("headless");
  dir = mkdtempSync(join(tmpdir(), "browzer-hosted-"));
  const options = { socketPath: `${dir}/browzer.sock`, controlToken: crypto.randomUUID() };
  const launch = spyOn(Runtime, "start").mockImplementation(
    async (scheduler) =>
      ({
        onDisconnect(fn: () => void) {
          stopHeadless = fn;
        },
        retire: async () => {},
        close: async () => {},
        session: (...args: Parameters<Runtime["session"]>) =>
          Runtime.createSession(scheduler, headless, ...args).then((s) => {
            browser = s;
            return s;
          }),
      }) as unknown as Runtime,
  );
  restore = () => launch.mockRestore();
  service = await startService({
    ...options,
    ...admission,
    approvalMs,
    ...(exports && { downloads: dir }),
    ...(withDesktop && { hosted: desktop }),
  });
  human = await connect({ ...options, name: "human" });
  c = await connect({ socketPath: options.socketPath, name: "agent" });
}
afterEach(async () => {
  restore();
  await c?.close();
  await human?.close();
  await service?.close();
  rmSync(dir, { recursive: true, force: true });
});

const unavailable = {
  code: "mode_unavailable",
  message: "Open Browzer to use your sign-ins, then try again.",
};

async function savedProfile(
  allowedAgents: string[] = [],
  grant = true,
  name = "Travel",
  agentId = c.agentId,
) {
  const id = crypto.randomUUID();
  const db = openStore(join(dir, "browzer.sqlite"));
  try {
    db.identities.create({
      id,
      name,
      colour: "blue",
      allowedSites: [url],
      allowedAgents,
      lastUsed: null,
      provisional: false,
      profileDir: join(dir, id),
    });
  } finally {
    db.close();
  }
  if (grant)
    await human.grant_create({
      agentId,
      resources: [id],
      operation: "identity",
      expiresAt: Date.now() + 60000,
      reusable: true,
    });
  return id;
}

test("login modes report a fixed choice on creation, status, list, pause and resume", async () => {
  await start();
  expect(await c.status()).toMatchObject({
    availableModes: ["private", "profile", "shared"],
    defaultMode: "private",
  });
  const profile = await savedProfile([c.agentId]);
  for (const input of [
    {},
    hosted,
    { mode: "private" },
    { ...hosted, mode: "private" },
    { profile },
    { identity: profile },
    { identityId: profile },
    { mode: "profile", profile },
    { mode: "profile", identity: profile },
    { mode: "profile", identityId: profile },
    { profile, identity: profile, identityId: profile },
  ] as const) {
    const session = await c.session_create(input);
    const saved = "profile" in input || "identity" in input || "identityId" in input;
    const expected = {
      id: session.id,
      engine: "engine" in input ? input.engine : "headless",
      mode: saved ? "profile" : "private",
      identityId: saved ? profile : null,
    };
    const request = { sessionId: session.id };
    expect(session).toMatchObject(expected);
    expect(await c.session_list()).toMatchObject([expected]);
    expect(await human.session_list()).toMatchObject([{ ...expected, allowedOrigins: [] }]);
    expect((await c.session_list())[0]).not.toHaveProperty("allowedOrigins");
    expect(await c.session_pause(request)).toMatchObject(expected);
    await expect(c.session_resume({ ...request, mode: "shared" } as never)).rejects.toMatchObject({
      code: "invalid_request",
    });
    expect(await c.session_resume(request)).toMatchObject(expected);
    expect(await c.session_status(request)).toMatchObject(expected);
    await c.session_close(request);
  }
});

test("login modes refuse conflicting choices and never downgrade shared", async () => {
  await start();
  const profile = crypto.randomUUID();
  const other = crypto.randomUUID();
  const invalid = (message: RegExp) => ({
    code: "invalid_request",
    message: expect.stringMatching(message),
  });
  for (const mode of ["private", "shared"] as const)
    for (const id of [{ profile }, { identity: profile }, { identityId: profile }])
      await expect(c.session_create({ mode, ...id })).rejects.toMatchObject(
        invalid(new RegExp(`${mode}.*identity`)),
      );
  for (const pair of [
    { profile, identity: other },
    { profile, identityId: other },
    { identity: profile, identityId: other },
  ])
    await expect(c.session_create(pair)).rejects.toMatchObject(
      invalid(/identity.*identityId.*same/),
    );
  await expect(c.session_create({ mode: "profile" })).rejects.toMatchObject(
    invalid(/profile.*requires.*UUID/),
  );
  await expect(c.session_create({ mode: "profile", profile: "Travel" })).rejects.toMatchObject({
    code: "invalid_request",
    message: 'No saved profile named "Travel" is available to this agent.',
  });
  await expect(c.session_create({ mode: "unknown" } as never)).rejects.toMatchObject(
    invalid(/mode/),
  );
  await expect(c.session_create({ ...hosted, mode: "profile", profile })).rejects.toMatchObject(
    invalid(/hosted.*profile/),
  );
  for (const options of [{ engine: "headless" }, { dialogs: "accept" }] as const)
    await expect(c.session_create({ ...options, mode: "shared" })).rejects.toMatchObject({
      code: "invalid_request",
      message: "invalid_request",
    });
  expect(await human.tasks_list()).toEqual([]);
  expect(await human.grants_list()).toEqual([]);
});

test("shared availability follows the hosted connection without changing the default", async () => {
  await start();
  const shared = { mode: "shared" } as const;
  for (const input of [shared, { ...shared, ...hosted }, { ...shared, localOrigins: [] }]) {
    const session = await c.session_create(input);
    expect(session).toMatchObject({ mode: "shared", engine: "hosted" });
    expect(await c.session_list()).toMatchObject([{ mode: "shared", engine: "hosted" }]);
    await c.session_close({ sessionId: session.id });
  }
  desktop.disconnect();
  expect(await c.status()).toMatchObject({
    availableModes: ["private", "profile"],
    hostedAvailable: false,
    defaultMode: "private",
  });
  await expect(c.session_create(shared)).rejects.toMatchObject(unavailable);
  await expect(c.session_create({ ...shared, ...hosted })).rejects.toMatchObject(unavailable);
  await expect(c.session_create({ ...shared, dialogs: "accept" })).rejects.toMatchObject({
    code: "invalid_request",
    message: "invalid_request",
  });
  expect(await c.session_create({})).toMatchObject({ mode: "private" });
});

test("login modes respect existing identity restrictions, grants and purchase approval", async () => {
  await start();
  const denied = await savedProfile([], false);
  const restricted = await savedProfile([human.agentId]);
  const profile = await savedProfile();
  const draft = await human.identity_create({
    name: "Draft",
    colour: "blue",
    allowedAgents: [],
    allowedSites: [],
  });
  // Even a stale grant must not make a provisional sign-in usable.
  const db = openStore(join(dir, "browzer.sqlite"));
  try {
    db.grants.create({
      id: crypto.randomUUID(),
      agentId: c.agentId,
      operation: "identity",
      resources: [draft.id],
      expiresAt: Date.now() + 60000,
      reusable: true,
    });
  } finally {
    db.close();
  }
  const grants = await human.grants_list();
  expect(await c.profile_list()).toEqual([{ id: profile, name: "Travel" }]);
  await expect(c.identity_list()).rejects.toMatchObject({ code: "unauthorized" });
  await expect(c.session_create({ profile: "Draft" })).rejects.toMatchObject({
    message: 'No saved profile named "Draft" is available to this agent.',
  });
  for (const id of [draft.id, restricted, denied, crypto.randomUUID()])
    await expect(c.session_create({ mode: "profile", profile: id })).rejects.toMatchObject({
      code: "permission_denied",
    });
  for (const choice of [
    { mode: "profile", profile },
    { profile: "Travel" },
    { mode: "private" },
  ] as const) {
    const { id: sessionId } = await c.session_create({ ...choice, localOrigins: [url] });
    const { id: tabId } = await c.tab_create({ sessionId });
    await expect(
      c.action_run({ tabId, generation: 0, action: { kind: "click", ref: "book" } }),
    ).rejects.toMatchObject({ code: "approval_required" });
    expect(await human.approvals_list()).toMatchObject([
      { review: { operation: "purchase", taskId: sessionId } },
    ]);
    expect(await human.grants_list()).toEqual(grants);
    await c.session_close({ sessionId });
  }
  expect(headless.clicks).toBe(0);
});

function updateProfile(id: string, changes: { name?: string; lastUsed?: number }) {
  const db = openStore(join(dir, "browzer.sqlite"));
  try {
    const row = db.identities.get(id);
    if (!row) throw Error("Missing profile fixture");
    return db.identities.update({ ...row, ...changes });
  } finally {
    db.close();
  }
}

test("profile names resolve only within the agent’s grants and stay bound by ID", async () => {
  await start();
  const missing = {
    code: "invalid_request",
    message: 'No saved profile named "Travel" is available to this agent.',
  };
  await expect(c.session_create({ profile: "Travel" })).rejects.toMatchObject(missing);
  await savedProfile([], false);
  await savedProfile([human.agentId]);
  await expect(c.session_create({ profile: "Travel" })).rejects.toMatchObject(missing);
  const id = await savedProfile([c.agentId], true, " Café ");
  for (const profile of ["   ", "x".repeat(257)])
    await expect(c.session_create({ profile })).rejects.toMatchObject({
      code: "invalid_request",
      message: expect.stringMatching(/^profile:/),
    });
  await expect(
    c.session_create({ profile: "Café", identity: crypto.randomUUID() }),
  ).rejects.toMatchObject({ code: "invalid_request" });
  const { id: sessionId } = await c.session_create({ profile: "  CAFE\u0301 ", identityId: id });
  await expect(c.session_create({ profile: "Café" })).rejects.toMatchObject({ code: "busy" });
  await expect(c.session_create({ profile: id })).rejects.toMatchObject({ code: "busy" });
  await expect(c.session_create({ profile: "Cafe" })).rejects.toMatchObject({
    code: "invalid_request",
  });
  expect(updateProfile(id, { name: "Work" })).toBeTrue();
  await savedProfile([], true, "Café");
  expect(await c.session_status({ sessionId })).toMatchObject({ identityId: id, mode: "profile" });
  await expect(c.session_create({ profile: "Work" })).rejects.toMatchObject({ code: "busy" });
  await c.session_close({ sessionId });
  expect(await c.session_create({ profile: "work" })).toMatchObject({ identityId: id });
});

test("profile names keep long refusals within the RPC message limit", async () => {
  await start();
  const profile = "\u0001".repeat(100);
  await expect(c.session_create({ profile })).rejects.toMatchObject({
    message: "No saved profile with that name is available to this agent.",
  });
  for (let i = 0; i < 13; i++) await savedProfile();
  await expect(c.session_create({ profile: "Travel" })).rejects.toMatchObject({
    message: "Saved profile name is ambiguous. Use profile_list to choose an ID.",
  });
});

test("profile names reject duplicate creates and renames but allow case-only edits", async () => {
  await start();
  const id = await savedProfile([], false, "Café");
  const fields = { colour: "blue", allowedSites: [url], allowedAgents: [] };
  const duplicate = {
    code: "invalid_request",
    message: "A saved sign-in already uses that name. Choose another name.",
  };
  await expect(human.identity_create({ ...fields, name: " CAFE\u0301 " })).rejects.toMatchObject(
    duplicate,
  );
  await human.identity_create({ ...fields, name: "Work" });
  await expect(human.identity_create({ ...fields, name: "work" })).rejects.toMatchObject(duplicate);
  expect(updateProfile(id, { name: "CAFÉ" })).toBeTrue();
  expect(updateProfile(id, { name: " wOrK " })).toBeFalse();
  expect(await human.identity_list()).toMatchObject([{ id, name: "CAFÉ" }]);
});

test("profile names disambiguate legacy duplicates by ID and reserve UUID-shaped selectors", async () => {
  await start();
  const first = await savedProfile();
  const second = await savedProfile([], true, " TRAVEL ");
  await savedProfile([], false);
  const shadow = await savedProfile([], true, first);
  expect(updateProfile(first, { lastUsed: 1 })).toBeTrue();
  const uuid = "12345678-1234-1234-1234-123456789012";
  const shaped = await savedProfile([], true, uuid);
  await expect(c.session_create({ profile: "Travel" })).rejects.toMatchObject({
    code: "invalid_request",
    message: `Saved profile "Travel" is ambiguous. Choose an ID: ${first}, ${second}.`,
  });
  await expect(c.session_create({ profile: uuid })).rejects.toMatchObject({
    code: "permission_denied",
  });
  for (const profile of [first, second, shadow, shaped]) {
    const session = await c.session_create({ profile });
    expect(session.identityId).toBe(profile);
    await c.session_close({ sessionId: session.id });
  }
});

test("login clients SDK and parallel tasks carry profile, private and shared without fallback", async () => {
  await start(false);
  const profile = await savedProfile();
  const session = await openSession(c, { mode: "profile", profile });
  expect(session.mode).toBe("profile");
  await session.complete();
  await (await openSession(c, { profile: "Travel" })).complete();
  await expect(openSession(c, { mode: "shared" })).rejects.toMatchObject(unavailable);
  const results = await runParallel(c, [
    { objective: "Work", mode: "profile", profile, run: (_, s) => s.mode },
    { objective: "Read", mode: "private", run: (_, s) => s.mode },
    { objective: "Shared", mode: "shared", run: () => "unexpected" },
  ]);
  expect(results).toMatchObject([
    { status: "done", value: "profile" },
    { status: "done", value: "private" },
    { status: "failed", error: unavailable },
  ]);
  expect(await human.session_list()).toEqual([]);
});

const sharedLocal = {
  code: "invalid_request",
  message:
    "Shared sessions do not support localOrigins. Use a private session for pages on this machine.",
};

test("login clients MCP publishes both fields and reports unavailable shared login", async () => {
  await start(false);
  const client = new Mcp(
    { name: "agent", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cli, "mcp"],
        env: { BROWZER_SOCKET: service.socketPath },
      }),
    );
    const tool = (await client.listTools()).tools.find((t) => t.name === "session_create");
    expect(tool?.inputSchema.properties).toMatchObject({
      mode: { enum: ["shared", "profile", "private"] },
      profile: { type: "string", description: expect.stringMatching(/name or ID/i) },
    });
    expect(tool?.description).toMatch(/private.*profile.*shared.*hosted.*never grant/i);
    const local = await client.callTool({
      name: "session_create",
      arguments: { mode: "shared", localOrigins: [url] },
    });
    expect(local.structuredContent).toEqual(sharedLocal);
    const create = (mode: string) =>
      client.callTool({ name: "session_create", arguments: { mode } });
    const denied = await create("shared");
    expect(denied).toMatchObject({ isError: true, structuredContent: unavailable });
    expect(denied.content).toEqual([{ type: "text", text: JSON.stringify(unavailable) }]);
    expect(await human.session_list()).toEqual([]);
    expect((await create("private")).structuredContent).toMatchObject({
      result: { mode: "private" },
    });
    const agent = (await human.agents_list()).find(
      (a) => a.id !== c.agentId && a.id !== human.agentId,
    );
    if (!agent) throw Error();
    const identityId = await savedProfile([], true, "Travel", agent.id);
    const opened = await client.callTool({
      name: "session_create",
      arguments: { profile: "Travel" },
    });
    expect(opened.structuredContent).toMatchObject({ result: { mode: "profile", identityId } });
  } finally {
    await client.close();
  }
});

test.skipIf(!Bun.which("python3"))(
  "login clients Python sends mode and profile and preserves the service error",
  async () => {
    await start(false);
    const script = `
import json
from browzer import connect, BrowzerError
with connect("reader") as client:
    assert not hasattr(client, "events_list") and not hasattr(client, "events_subscribe")
    session = client.session_create(mode="private", localOrigins=["${url}"])
    assert session["mode"] == "private" and session["engine"] == "headless"
    try:
        client.session_create(mode="shared", localOrigins=["${url}"])
    except BrowzerError as exc:
        assert dict(code=exc.code, message=exc.message) == ${JSON.stringify(sharedLocal)}
    else:
        raise AssertionError("Expected shared session refusal")
    expected = input()
    assert client.session_create(mode="profile", profile="Travel")["identityId"] == expected
    try:
        client.session_create(mode="shared")
    except BrowzerError as exc:
        print(json.dumps(dict(code=exc.code, message=exc.message)))
`;
    const child = Bun.spawn(["python3", "-B", "-c", script], {
      cwd: join(import.meta.dir, "../../packages/python"),
      env: { BROWZER_SOCKET: service.socketPath },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const reader = async () => (await human.agents_list()).find((a) => a.name === "reader");
      await until(async () => !!(await reader()));
      child.stdin.write(await savedProfile([], true, "Travel", (await reader())?.id));
      child.stdin.write("\n");
    } finally {
      child.stdin.end();
    }
    expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
    expect(await new Response(child.stdout).json()).toEqual(unavailable);
    expect(await human.session_list()).toHaveLength(2);
  },
);

async function command(args: string[], token?: string) {
  const child = Bun.spawn([process.execPath, cli, ...args], {
    env: { HOME: dir, BROWZER_SOCKET: service.socketPath, BROWZER_RESUME_TOKEN: token },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, out, error };
}

test("login CLI explains shared local origins and missing resume credentials", async () => {
  await start();
  const args = { mode: "shared" as const, localOrigins: [url] };
  await expect(c.session_create(args)).rejects.toMatchObject(sharedLocal);
  for (const words of [
    ["session", "start", "--shared", "--local-origin", url, "Read"],
    ["call", "session_create", JSON.stringify(args)],
  ]) {
    const rejected = await command(["--json", ...words]);
    expect(rejected.code).toBe(1);
    expect(JSON.parse(rejected.error)).toEqual({ error: sharedLocal });
  }
  const raw = await command(["--json", "call", "session_create"]);
  const { id } = JSON.parse(raw.out);
  const denied = await command([
    "--session",
    id,
    "call",
    "session_status",
    JSON.stringify({ sessionId: id }),
  ]);
  expect(denied.code).toBe(1);
  expect(denied.error).toMatch(/unauthorized.*30 seconds.*call session_create.*session start/);
});

test("login CLI syntax, helpful profile IDs and no shared fallback", async () => {
  await start(false);
  expect((await command(["session", "start", "--help"])).out).toMatch(
    /--shared.*--profile.*--private.*never grant/s,
  );
  const run = (...args: string[]) => command(["session", "start", ...args]);
  for (const flags of [
    ["--shared", "--private"],
    ["--private", "--profile", "work"],
    ["--profile", "work", "--shared"],
    ["--shared", "--shared"],
  ]) {
    const result = await run(...flags, "Check");
    expect(result.code).toBe(1);
    for (const flag of flags.filter((f) => f.startsWith("--")))
      expect(result.error).toContain(flag);
  }
  for (const args of [[], ["--profile"], ["one", "two"], ["--engine", "bad", "Check"]])
    expect((await run(...args)).code).toBe(1);
  for (const args of [
    ["sessions", "--private"],
    ["session", "open", "Read"],
    ["session", "start", "Read", "--session", "x"],
  ])
    expect((await command(args)).error).toContain("browzer session start");
  expect((await run("--shared", "Check")).error).toContain(
    `${unavailable.code}: ${unavailable.message}`,
  );
  const denied = await run("--shared", "Check", "--json");
  expect(denied.code).toBe(1);
  expect(JSON.parse(denied.error)).toEqual({ error: unavailable });
  const profile = await savedProfile();
  const forbidden = await savedProfile([], false);
  await c.close();
  const list = await command(["session", "start", "--profile", "Unknown", "Check"], c.resumeToken);
  expect(list.code).toBe(1);
  expect(list.error).toMatch(/No saved profile named "Unknown".*Available profiles: "Travel"/);
  expect(list.error).toContain(profile);
  expect(list.error).not.toContain(forbidden);
  expect(await human.session_list()).toEqual([]);
});

test.each([false, true])(
  "login CLI uses names and lists authorized choices on ambiguity (%s)",
  async (ambiguous) => {
    await start();
    const id = await savedProfile();
    const hidden = await savedProfile([], false);
    const denied = await command(["session", "start", "--profile", hidden, "Book", "--json"]);
    expect(JSON.parse(denied.error)).toEqual({ error: { code: "permission_denied" } });
    const other = ambiguous ? await savedProfile() : null;
    await c.close();
    const result = await command(
      ["session", "start", "--profile", " Travel ", "Book"],
      c.resumeToken,
    );
    if (other) {
      expect(result.code).toBe(1);
      expect(result.error).toContain("ambiguous");
      expect(result.error).toContain("Available profiles:");
      expect(result.error).toContain(other);
      expect(result.error).not.toContain(hidden);
    } else {
      expect(result.code).toBe(0);
      expect(await human.session_list()).toMatchObject([{ identityId: id }]);
    }
  },
);

test("login CLI opens only an already granted profile by UUID", async () => {
  await start();
  const profile = await savedProfile();
  const args = ["session", "start", "--profile", profile, "Book"];
  expect((await command(args)).error).toContain("permission_denied");
  await c.close();
  const opened = await command(args, c.resumeToken);
  expect(opened.code).toBe(0);
  expect(opened.out).toMatch(/\(profile, headless\)\nWithin 30 seconds/);
  expect(opened.out).toContain(`taskId ${opened.out.split(" ")[0]} for task_complete`);
  expect(await human.session_list()).toMatchObject([{ identityId: profile, mode: "profile" }]);
  expect((await command(["session", "close", opened.out.split(" ")[0] ?? ""])).code).toBe(0);
});

test("login CLI rotates a private token between processes, respects owner pause and removes it on close", async () => {
  await start();
  const opened = await command([
    "--json",
    "session",
    "start",
    "--private",
    "--engine",
    "hosted",
    "Look",
  ]);
  expect(opened.code).toBe(0);
  const { id, mode, engine, next, taskId } = JSON.parse(opened.out);
  expect(taskId).toBe(id);
  expect(mode).toBe("private");
  expect(engine).toBe("hosted");
  expect(next).toContain(`--session ${id} call tab_create`);
  expect(await human.session_list()).toMatchObject([{ id, engine: "hosted" }]);
  const file = `${service.socketPath}.${id}.resume`;
  const token = () => readFileSync(file, "utf8");
  const old = token();
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(opened.out + opened.error).not.toContain(old);
  const session = { sessionId: id };
  const args = ["--json", "--session", id, "call", "tab_create", JSON.stringify(session)];
  await expect(c.session_resume(session)).rejects.toMatchObject({ code: "session_not_found" });
  expect((await command(args, c.resumeToken)).code).toBe(1);
  chmodSync(file, 0o640);
  expect((await command(args)).error).toContain("unauthorized");
  chmodSync(file, 0o600);
  chmodSync(dir, 0o750);
  expect((await command(args)).error).toContain("unauthorized");
  chmodSync(dir, 0o700);
  const tab = await command(args);
  expect(tab.code).toBe(0);
  expect(JSON.parse(tab.out)).toMatchObject(session);
  expect(token()).not.toBe(old);
  expect(tab.out + tab.error).not.toContain(token());
  expect(statSync(file).mode & 0o777).toBe(0o600);
  await expect(
    connect({ name: "browzer", socketPath: service.socketPath, resumeToken: old }),
  ).rejects.toMatchObject({ code: "unauthorized" });
  await human.session_pause(session);
  const inspect = await command([
    "--json",
    "--session",
    id,
    "call",
    "session_status",
    JSON.stringify(session),
  ]);
  expect(inspect.code).toBe(0);
  expect(JSON.parse(inspect.out).task.state).toBe("paused");
  expect(JSON.parse(inspect.out).next).toMatch(/disconnect.*resume.*owner/i);
  expect((await command(args)).error).toContain("permission_denied");
  await human.session_resume(session);
  const tabId = JSON.parse(tab.out).id;
  const { generation } = await human.takeover({ tabId });
  const close = () => command(["session", "close", id]);
  expect((await close()).error).toContain("not_owner");
  await human.handback({ tabId, generation });
  expect((await close()).code).toBe(0);
  expect(existsSync(file)).toBeFalse();
  expect(await human.session_list()).toEqual([]);
});

test("CLI guides local navigation and keeps hints off plain stdout", async () => {
  await start();
  const local = ["--local-origin", url, "--local-origin", "http://localhost:5173"];
  const { id } = JSON.parse((await command(["--json", "session", "start", "Read", ...local])).out);
  expect(headless.origins).toEqual([url, "http://localhost:5173"]);
  const call = (...args: string[]) => command(["--session", id, "call", ...args]);
  const session = JSON.stringify({ sessionId: id });
  expect((await call("session_status", session)).error).toMatch(/disconnect.*resume.*owner/i);
  expect((await call("tab_list", session)).error).toBe("");
  const tab = JSON.parse(
    (await call("tab_create", JSON.stringify({ sessionId: id }), "--json")).out,
  );
  expect(tab.next).toContain(
    `--session ${id} call action_run '{"tabId":"${tab.id}","generation":${tab.ownership.generation},"action":{"kind":"goto"`,
  );
  const go = (url: string, ...flags: string[]) =>
    call(
      "action_run",
      JSON.stringify({ tabId: tab.id, generation: 0, action: { kind: "goto", url } }),
      ...flags,
    );
  expect((await go("http://localhost:9001/article")).error).toMatch(
    /private session.*--local-origin http:\/\/localhost:9001/,
  );
  const denied = await go("http://localhost:9001/private", "--json");
  expect(JSON.parse(denied.error).hint).toEndWith("--local-origin http://localhost:9001.");
  expect((await go("http://10.0.0.1")).error).toBe("browzer: permission_denied. Do not retry.\n");
  if (!headless.lastPage) throw Error("missing tab");
  spyOn(headless.lastPage.page, "execute").mockResolvedValue(undefined);
  const read = `browzer --session ${id} call action_run '{"tabId":"${tab.id}","generation":0,"action":{"kind":"text"}}'`;
  expect(await go(url)).toEqual({ code: 0, out: "OK\n", error: `${read}\n` });
  expect(JSON.parse((await go(url, "--json")).out)).toEqual({ result: null, next: read });
  expect((await call("action_run", read.split("'")[1] ?? "")).error).toBe("");
  const click = { tabId: tab.id, generation: 0, action: { kind: "click", ref: "book" } };
  const review = JSON.parse((await call("action_run", JSON.stringify(click), "--json")).error);
  expect(review.hint).toContain(
    `--session ${id} call approval_status '{"approvalId":"${review.error.approvalId}","waitMs":30000}'`,
  );
  expect((await call("tab_create", session)).error).toContain(review.hint);
  expect((await command(["session", "close", id])).out).toBe("OK\n");
});

test("login CLI refuses non-files and unsafe token locations", async () => {
  await start();
  const id = crypto.randomUUID();
  const file = `${service.socketPath}.${id}.resume`;
  mkdirSync(file, { mode: 0o700 });
  writeFileSync(`${service.socketPath}.missing.resume`, "", { mode: 0o600 });
  for (const key of [id, "missing", crypto.randomUUID()])
    expect((await command(["session", "close", key])).error).toContain("unauthorized");
  chmodSync(dir, 0o750);
  expect((await command(["session", "start", "Read"])).error).toContain("unauthorized");
  chmodSync(dir, 0o700);
  expect(await human.session_list()).toEqual([]);
});

test.each(["session_close", "task_complete"])(
  "login CLI uses the service default and cleans up after %s",
  async (op) => {
    await start();
    const { id, mode } = JSON.parse((await command(["--json", "session", "start", "Read"])).out);
    expect(mode).toBe("private");
    if (op === "session_close") await human.session_pause({ sessionId: id });
    const input = op === "session_close" ? { sessionId: id } : { taskId: id };
    const result = await command(["--session", id, "call", op, JSON.stringify(input)]);
    expect(result.code).toBe(0);
    expect(readdirSync(dir).some((name) => name.endsWith(".resume"))).toBeFalse();
  },
);

test.each(["headless", "hosted"] as const)(
  "text waits use visible reads in order on %s",
  async (engine) => {
    await start();
    const { id: sessionId } = await c.session_create({ engine });
    const { id: tabId } = await c.tab_create({ sessionId });
    const driver = engine === "hosted" ? desktop : headless;
    const read = spyOn(driver, "read");
    const request = { tabId, generation: 0 };
    const wait = (text: string, timeoutMs?: number) =>
      c.action_run({ ...request, action: { kind: "wait", text, timeoutMs } });
    expect(await c.action_run({ ...request, action: { kind: "wait", ms: 0 } })).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(await wait("isi", 1000)).toEqual({ met: true });
    expect(read).toHaveBeenCalledTimes(1);
    const secret = "Order U2459";
    read.mockResolvedValueOnce("Loading").mockResolvedValueOnce(secret);
    const changed = wait(secret);
    const queued = c.action_run({ ...request, action: { kind: "text" } });
    expect(await changed).toEqual({ met: true });
    expect(await queued).toBe("Visit");
    expect(read).toHaveBeenCalledTimes(4);
    expect(await wait("visit", 40)).toEqual({ met: false });
    await Bun.sleep(300);
    expect(read).toHaveBeenCalledTimes(5);
    const history = await human.events_list({ taskId: sessionId });
    expect(history.filter((e) => e.kind === "wait")).toHaveLength(8);
    expect(JSON.stringify(history)).not.toContain(secret);
    using db = new Database(join(dir, "browzer.sqlite"));
    expect(JSON.stringify(db.query("SELECT * FROM actions").all())).not.toContain(secret);
  },
);

test.each(["headless", "hosted"] as const)("text wait for absence on %s", async (engine) => {
  await start();
  const { id: sessionId } = await c.session_create({ engine });
  const { id: tabId } = await c.tab_create({ sessionId });
  const read = spyOn(engine === "headless" ? headless : desktop, "read");
  const text = "Loading…";
  const wait = (timeoutMs: number, absent = true) =>
    c.action_run({ tabId, generation: 0, action: { kind: "wait", text, timeoutMs, absent } });
  expect(await wait(1000)).toEqual({ met: true });
  expect(read).toHaveBeenCalledTimes(1);
  read.mockResolvedValueOnce("Still Loading…");
  expect(await wait(2000)).toEqual({ met: true });
  expect(read).toHaveBeenCalledTimes(3);
  read.mockResolvedValue(text);
  expect(await wait(60)).toEqual({ met: false });
  expect(await wait(1000, false)).toEqual({ met: true });
  read.mockClear();
  const waiting = wait(30000).catch((e) => e.code);
  await until(() => read.mock.calls.length > 0);
  await human.takeover({ tabId });
  expect(await waiting).toBe("cancelled");
  using db = new Database(join(dir, "browzer.sqlite"));
  expect(JSON.stringify(db.query("SELECT * FROM actions").all())).not.toContain(text);
  expect(JSON.stringify(await human.events_list({ taskId: sessionId }))).not.toContain(text);
});

test("text wait validates mutually exclusive inputs and bounds", async () => {
  await start();
  const { id: sessionId } = await c.session_create();
  const { id: tabId } = await c.tab_create({ sessionId });
  const wait = (args: object) =>
    c.action_run({ tabId, generation: 0, action: { kind: "wait", ...args } as never });
  const text = "x".repeat(1024);
  headless.read = async () => text;
  for (const args of [
    {},
    { text: "" },
    { text: `${text}x` },
    { text, ms: 0 },
    { ms: 50, absent: true },
    { text, absent: "yes" },
    { text, ms: -1 },
    { ms: 0, timeoutMs: 1 },
    { text, timeoutMs: 0 },
    { text, timeoutMs: 1.5 },
    { text, timeoutMs: 30001 },
    { text, url },
  ])
    await expect(wait(args)).rejects.toMatchObject({ code: "invalid_request" });
  expect(await wait({ text, timeoutMs: 30000 })).toEqual({ met: true });
});

test.each(["takeover", "stop", "pause", "close", "abort", "timeout"])(
  "text wait releases a stalled read on %s",
  async (reason) => {
    await start();
    const { id: sessionId } = await c.session_create(hosted);
    const { id: tabId } = await c.tab_create({ sessionId });
    const stalled = Promise.withResolvers<string>();
    const read = spyOn(desktop, "read").mockReturnValueOnce(stalled.promise);
    const controller = new AbortController();
    const action = {
      kind: "wait",
      text: "Visit",
      timeoutMs: reason === "timeout" ? 100 : 30000,
    } as const;
    const waiting = c
      .action_run({ tabId, generation: 0, action }, controller.signal)
      .catch((e) => e.code);
    await until(() => read.mock.calls.length > 0);
    const startTime = performance.now();
    try {
      if (reason === "takeover") {
        const { settled, generation } = await human.takeover({ tabId });
        expect(settled).toBeTrue();
        await expect(c.action_run({ tabId, generation, action })).rejects.toMatchObject({
          code: "not_owner",
        });
        const back = await human.handback({ tabId, generation });
        await expect(
          c.action_run({ tabId, generation: back.generation, action }),
        ).rejects.toMatchObject({ code: "stale_snapshot" });
        await c.action_run({ tabId, generation: back.generation, action: { kind: "snapshot" } });
        expect(await c.action_run({ tabId, generation: back.generation, action })).toEqual({
          met: true,
        });
      } else if (reason === "stop") await c.stop_task({ taskId: sessionId });
      else if (reason === "pause") await c.session_pause({ sessionId });
      else if (reason === "close") await c.tab_close({ tabId });
      else if (reason === "abort") controller.abort();
      expect(await waiting).toEqual(reason === "timeout" ? { met: false } : "cancelled");
      expect(performance.now() - startTime).toBeLessThan(2000);
      if (reason === "pause") {
        await c.session_resume({ sessionId });
        const { generation } = await c.control_status({ tabId });
        expect(await c.action_run({ tabId, generation, action })).toEqual({ met: true });
      }
    } finally {
      stalled.resolve("Visit");
    }
  },
  3500,
);

test.each(["before poll", "during read"])(
  "text wait on a sibling tab keeps reading when approval is requested %s",
  async (stage) => {
    await start();
    const { id: sessionId } = await c.session_create({ ...hosted, localOrigins: [url] });
    const { id: tabId } = await c.tab_create({ sessionId });
    const other = await c.tab_create({ sessionId });
    const read = spyOn(desktop, "read");
    const pending = Promise.withResolvers<string>();
    if (stage === "during read") read.mockReturnValueOnce(pending.promise);
    const waiting = c
      .action_run({
        tabId,
        generation: 0,
        action: { kind: "wait", text: "Booked", timeoutMs: 1500 },
      })
      .catch((e) => e.code);
    await until(() => read.mock.calls.length > 0);
    await expect(
      c.action_run({ tabId: other.id, generation: 0, action: { kind: "click", ref: "book" } }),
    ).rejects.toMatchObject({ code: "approval_required" });
    pending.resolve("Booked");
    // Other tabs stay readable while one tab waits for the owner.
    expect(await waiting).toEqual({ met: stage === "during read" });
    if (stage === "during read") expect(read).toHaveBeenCalledTimes(1);
  },
);

test("text wait obeys the same session pause as a direct read during sibling takeover", async () => {
  await start();
  const { id: sessionId } = await c.session_create();
  const { id: tabId } = await c.tab_create({ sessionId });
  const other = await c.tab_create({ sessionId });
  const read = spyOn(headless, "read").mockResolvedValueOnce("Loading");
  const tab = { tabId, generation: 0 };
  const waiting = c
    .action_run({ ...tab, action: { kind: "wait", text: "Visit", timeoutMs: 1500 } })
    .catch((e) => e.code);
  await until(() => read.mock.calls.length > 0);
  const period = await human.takeover({ tabId: other.id });
  const direct = () => c.action_run({ ...tab, action: { kind: "text" } });
  await expect(direct()).rejects.toMatchObject({ code: "session_paused" });
  expect(await waiting).toBe("session_paused");
  expect(read).toHaveBeenCalledTimes(1);
  await human.handback({ tabId: other.id, generation: period.generation });
  expect(await direct()).toBe("Visit");
});

test("revoking a sign-in stops only its agent’s matching sessions and explains why", async () => {
  await start();
  const db = openStore(join(dir, "browzer.sqlite"));
  try {
    for (const id of ["work", "other"])
      db.identities.create({
        id,
        name: id,
        colour: "blue",
        allowedSites: [url],
        allowedAgents: [],
        lastUsed: null,
        provisional: false,
        profileDir: join(dir, id),
      });
  } finally {
    db.close();
  }
  const grant = (
    agentId: string,
    resources: string[],
    operation: "identity" | "upload" = "identity",
  ) =>
    human.grant_create({
      agentId,
      resources,
      operation,
      expiresAt: Date.now() + 60000,
      reusable: true,
    });
  const work = await grant(c.agentId, ["work"]);
  await grant(c.agentId, ["other"]);
  const target = await c.session_create({ identityId: "work" });
  const other = await c.session_create({ identityId: "other" });
  const temporary = await c.session_create();
  for (const unrelated of [
    await grant(human.agentId, ["work"]),
    await grant(c.agentId, ["work"], "upload"),
  ]) {
    await human.grant_revoke({ grantId: unrelated.id });
    expect((await c.session_status({ sessionId: target.id })).task.state).toBe("running");
  }
  await c.session_pause({ sessionId: target.id });
  await human.grant_revoke({ grantId: work.id });
  expect((await c.session_list()).map((s) => s.id)).toEqual([other.id, temporary.id]);
  expect((await human.tasks_list()).find((t) => t.id === target.id)?.result).toBeUndefined();
  expect((await human.events_list({ taskId: target.id })).at(-1)).toMatchObject({
    state: "cancelled",
    message: "Stopped because sign-in access was revoked.",
  });
  await expect(c.session_create({ identityId: "work" })).rejects.toMatchObject({
    code: "permission_denied",
  });
  await grant(c.agentId, ["work"]);
  const replacement = await c.session_create({ identityId: "work" });
  await human.grant_revoke({ grantId: work.id });
  await c.session_close({ sessionId: replacement.id });
  const login = await human.identity_open({ identityId: "work", url, localOrigins: [url] });
  const access = await grant(human.agentId, ["work"]);
  await human.grant_revoke({ grantId: access.id });
  expect((await human.session_list()).some((s) => s.id === login.session.id)).toBeTrue();
  await human.emergency_stop();
  const draft = await human.identity_open({ identityId: "work", url, localOrigins: [url] });
  await human.session_close({ sessionId: draft.session.id });
  expect(await human.session_list()).toEqual([]);
});

test("the owner sees bounded redacted task objectives and results after completion", async () => {
  await start();
  const limit = "a".repeat(120);
  for (const bad of [`${limit}x`, " \t "]) {
    await expect(c.session_create({ objective: bad })).rejects.toMatchObject({
      code: "invalid_request",
    });
  }
  const { id, task } = await c.session_create({
    objective: "Find\u202ehttps://owner.test/p?q=private",
  });
  expect(task.objective).toBe("Find https://owner.test");
  for (const bad of [`${limit}x`, " \t "]) {
    await expect(c.task_complete({ taskId: id, result: bad })).rejects.toMatchObject({
      code: "invalid_request",
    });
  }
  expect((await c.session_status({ sessionId: id })).task.result).toBeUndefined();
  await c.task_complete({ taskId: id, result: "Found\nhttps://owner.test/private" });
  const result = "Found https://owner.test";
  expect(await human.tasks_list()).toMatchObject([
    { id, state: "completed", objective: task.objective, result },
  ]);
  expect((await human.events_list({ taskId: id })).at(-1)).toMatchObject({
    state: "completed",
    message: result,
  });
  using db = new Database(join(dir, "browzer.sqlite"));
  expect(db.query("SELECT objective, result FROM tasks WHERE id=?").get(id)).toEqual({
    objective: task.objective,
    result,
  });
  const next = await c.session_create({ objective: limit });
  await c.task_complete({ taskId: next.id, result: limit });
  expect((await human.tasks_list()).at(-1)).toMatchObject({ objective: limit, result: limit });
  const bare = await c.session_create();
  await c.task_complete({ taskId: bare.id });
  expect((await human.tasks_list()).at(-1)?.result).toBeUndefined();
});

test("MCP exposes owner-facing objective and result fields", async () => {
  await start();
  const client = new Mcp(
    { name: "notes", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cli, "mcp"],
        env: { BROWZER_SOCKET: join(dir, "browzer.sock") },
      }),
    );
    const { tools } = await client.listTools();
    for (const name of ["session_create", "task_complete"])
      expect(tools.find((t) => t.name === name)?.description).toContain("owner");
    const objective = "Check delivery";
    const result = "Ready on Friday";
    const reply = await client.callTool({ name: "session_create", arguments: { objective } });
    const {
      result: { id: taskId },
    } = reply.structuredContent as { result: { id: string } };
    await client.callTool({ name: "task_complete", arguments: { taskId, result } });
    expect(await human.tasks_list()).toMatchObject([{ id: taskId, objective, result }]);
  } finally {
    await client.close();
  }
});

test("startup removes only finished tasks whose last event is over 30 days old", async () => {
  await start();
  const agent = { id: c.agentId };
  await c.close();
  await human.close();
  await service.close();
  const day = 86400000;
  const old = Date.now() - 31 * day;
  const db = openStore(join(dir, "browzer.sqlite"));
  try {
    for (const state of [
      "completed",
      "failed",
      "cancelled",
      "running",
      "paused",
      "outcome_unknown",
    ] as const) {
      db.tasks.create({ id: state, state, agent });
      db.events.append({ type: "state", taskId: state, state, at: old });
    }
    db.tasks.create({ id: "recent", state: "completed", agent });
    for (const at of [old, Date.now() - 29 * day])
      db.events.append({ type: "state", taskId: "recent", state: "completed", at });
    db.tasks.create({ id: "booking", state: "running", agent });
    db.actions.create({
      id: "buy",
      taskId: "booking",
      consequential: true,
      request: { tabId: "shop", generation: 0, action: { kind: "click", ref: "book" } },
    });
    db.actions.dispatch("buy", old);
    db.tasks.update("booking", "cancelled");
    db.events.append({ type: "state", taskId: "booking", state: "cancelled", at: old });
  } finally {
    db.close();
  }
  const options = { socketPath: join(dir, "browzer.sock"), controlToken: crypto.randomUUID() };
  service = await startService(options);
  human = await connect({ ...options, name: "owner" });
  const tasks = await human.tasks_list();
  expect(tasks.map((t) => t.id).sort()).toEqual([
    "booking",
    "outcome_unknown",
    "paused",
    "recent",
    "running",
  ]);
  expect(tasks.find((t) => t.id === "booking")?.state).toBe("outcome_unknown");
  for (const taskId of ["completed", "failed", "cancelled"])
    expect(await human.events_list({ taskId })).toEqual([]);
  for (const { id: taskId } of tasks)
    expect((await human.events_list({ taskId }))[0]?.at).toBe(old);
});

test("session creation persists the task and session together or neither", async () => {
  await start();
  using db = new Database(`${dir}/browzer.sqlite`);
  const { id } = await c.session_create(hosted);
  const rows = db.query(
    "SELECT tasks.id, sessions.taskId FROM tasks LEFT JOIN sessions ON tasks.id=sessions.taskId",
  );
  expect(rows.all()).toEqual([{ id, taskId: id }]);
  db.run(
    "CREATE TRIGGER reject_session BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'test'); END",
  );
  await expect(c.session_create(hosted)).rejects.toMatchObject({ code: "action_failed" });
  expect(rows.all()).toEqual([{ id, taskId: id }]);
});

test("standalone service never falls back for a hosted request", async () => {
  await start(false);
  expect((await c.status()).hostedAvailable).toBe(false);
  await expect(c.session_create(hosted)).rejects.toMatchObject({ code: "engine_unavailable" });
  await c.session_create();
  expect((await c.session_list()).map((s) => s.engine)).toEqual(["headless"]);
});
test("hosted options are explicit, scoped to live sessions and independent of headless recovery", async () => {
  await start();
  for (const unsupported of [
    { identity: "id" },
    { identityId: "id" },
    { viewport: { width: 4097, height: 600 } },
    { dialogs: "accept" as const },
  ])
    await expect(c.session_create({ ...hosted, ...unsupported })).rejects.toMatchObject({
      code: "invalid_request",
    });
  const { id: sessionId } = await c.session_create({
    engine: "headless",
    viewport: { width: 800, height: 600 },
    dialogs: "accept",
  });
  const { id: tabId } = await c.tab_create({ sessionId });
  expect(await c.diagnostics({ tabId })).toEqual(log("headless"));
  await c.session_close({ sessionId });
  stopHeadless();
  const viewport = { width: 800, height: 600 };
  const s = await c.session_create({
    ...hosted,
    viewport,
    dialogs: "dismiss",
    localOrigins: [url],
  });
  expect(desktop.viewport).toEqual(viewport);
  expect(desktop.origins).toEqual([url]);
  expect((await c.session_list()).map((s) => s.engine)).toEqual(["hosted"]);
  expect(await c.status()).toMatchObject({ engine: "stopped", hostedAvailable: true });
  const t = await c.tab_create({ sessionId: s.id });
  const tab = { tabId: t.id };
  expect(await c.diagnostics(tab)).toEqual(log("hosted"));
  const { generation } = await human.takeover(tab);
  await expect(c.diagnostics(tab)).rejects.toMatchObject({ code: "not_owner" });
  await human.handback({ ...tab, generation });
  expect(await c.diagnostics(tab)).toEqual(log("hosted"));
});
test("default admission preserves balanced capacity and rejects unknown presets", async () => {
  await start();
  expect(await c.status()).toMatchObject({
    preset: "balanced",
    limits: { tasks: 5, pages: 20, screenshots: 2 },
    pressureHolding: false,
  });
  for (const preset of ["turbo", "constructor", ""])
    await expect(startService({ socketPath: service.socketPath, preset })).rejects.toThrow(
      "BROWZER_PRESET must be battery-saver, balanced or performance.",
    );
  const env = { ...process.env, BROWZER_TEST_SERVICE: "1" };
  const child = Bun.spawn([process.execPath, "apps/service/index.ts"], {
    env: { ...env, BROWZER_SOCKET: service.socketPath, BROWZER_PRESET: "turbo" },
    stderr: "pipe",
  });
  expect(await child.exited).toBe(1);
  expect((await new Response(child.stderr).text()).trim()).toBe(
    "BROWZER_PRESET must be battery-saver, balanced or performance.",
  );
});

test.each([
  { preset: "balanced", tasks: 5, pages: 20 },
  { preset: "performance", tasks: 8, pages: 32 },
])("admission picks $preset without sampling Mac load", async ({ preset, tasks, pages }) => {
  const previous = process.env.NODE_ENV;
  const load = spyOn(os, "loadavg").mockReturnValue([150, 150, 150]);
  try {
    process.env.NODE_ENV = "production";
    await start(true, false, 60000, { preset });
    const { id: sessionId } = await c.session_create();
    for (let i = 1; i < tasks; i++) await c.session_create();
    for (let i = 0; i < pages; i++) await c.tab_create({ sessionId });
    expect(await c.status()).toMatchObject({
      preset,
      limits: { tasks, pages },
      counts: { sessions: tasks, tabs: pages },
      pressureHolding: false,
    });
    expect(load).not.toHaveBeenCalled();
  } finally {
    load.mockRestore();
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
});

test("battery-saver pressure samples one-minute load per available core by default", async () => {
  const previous = process.env.BROWZER_PRESET;
  const load = spyOn(os, "loadavg").mockReturnValue([14, 50, 60]);
  const cores = spyOn(os, "availableParallelism").mockReturnValue(10);
  try {
    process.env.BROWZER_PRESET = "battery-saver";
    await start();
    expect(await c.status()).toMatchObject({
      preset: "battery-saver",
      limits: { tasks: 2, pages: 8 },
      pressureHolding: false,
    });
    load.mockReturnValue([15, 0, 0]);
    expect((await c.status()).pressureHolding).toBe(true);
    expect(load).toHaveBeenCalledTimes(2);
    const { id: sessionId } = await c.session_create();
    await c.tab_create({ sessionId });
    await expect(c.session_create()).rejects.toMatchObject(pressure);
    await expect(c.tab_create({ sessionId })).rejects.toMatchObject(pressure);
    load.mockReturnValue([]);
    expect((await c.status()).pressureHolding).toBe(false);
  } finally {
    load.mockRestore();
    cores.mockRestore();
    if (previous === undefined) delete process.env.BROWZER_PRESET;
    else process.env.BROWZER_PRESET = previous;
  }
});

test("only the owner can resize live sessions and pages without interrupting work", async () => {
  await start(true, false, 60000, { sampleLoad: () => 0 });
  const low = { preset: "battery-saver" } as const;
  await expect(c.service_preset(low)).rejects.toMatchObject({ code: "unauthorized" });
  for (const input of [{ preset: "turbo" }, {}, { ...low, tasks: 50 }])
    await expect(human.service_preset(input as never)).rejects.toMatchObject({
      code: "invalid_request",
    });
  const { id: sessionId } = await c.session_create(hosted);
  const page = () => c.tab_create({ sessionId });
  const { id: tabId } = await page();
  const other = await c.session_create();
  const sessions = [];
  for (let i = 2; i < 5; i++) sessions.push(await c.session_create());
  for (let i = 1; i < 20; i++) await page();
  const full = async (limit: number) => {
    await expect(c.session_create()).rejects.toMatchObject({
      code: "busy",
      capacity: { resource: "sessions", limit },
    });
    await expect(page()).rejects.toMatchObject({ code: "busy" });
  };
  await full(5);
  expect(await human.service_preset(low)).toBeNull();
  expect(await c.status()).toMatchObject({
    ...low,
    limits: { tasks: 2, pages: 8, screenshots: 2 },
    counts: { sessions: 5, tabs: 20 },
  });
  await full(2);
  expect((await c.session_list()).map((s) => s.task.state)).toEqual(Array(5).fill("running"));
  expect(await c.action_run({ tabId, generation: 0, action: { kind: "text" } })).toBe("Visit");
  await human.service_preset({ preset: "performance" });
  expect(await c.status()).toMatchObject({
    preset: "performance",
    limits: { tasks: 8, pages: 32 },
  });
  for (let i = 5; i < 8; i++) sessions.push(await c.session_create());
  for (let i = 20; i < 32; i++) await page();
  await full(8);
  await human.service_preset(low);
  for (const s of sessions) await c.session_close({ sessionId: s.id });
  for (const t of (await c.tab_list({ sessionId })).slice(8)) await c.tab_close({ tabId: t.id });
  await full(2);
  await c.session_close({ sessionId: other.id });
  await c.tab_close({ tabId });
  await c.session_create();
  await page();
  await full(2);
});

test("live preset changes switch Mac load sampling on and off", async () => {
  const load = spyOn(os, "loadavg").mockReturnValue([2 * os.availableParallelism(), 0, 0]);
  try {
    await start();
    await human.service_preset({ preset: "battery-saver" });
    expect((await c.status()).pressureHolding).toBeTrue();
    await human.service_preset({ preset: "balanced" });
    expect((await c.status()).pressureHolding).toBeFalse();
    expect(load).toHaveBeenCalledTimes(1);
  } finally {
    load.mockRestore();
  }
});

test("explicit admission limits override each preset resource independently", async () => {
  await start(true, false, 60000, { preset: "performance", limits: { tasks: 1, pages: 2 } });
  expect(await c.status()).toMatchObject({
    preset: "performance",
    limits: { tasks: 1, pages: 2, screenshots: 2 },
  });
  const { id: sessionId } = await c.session_create();
  await expect(c.session_create()).rejects.toMatchObject({
    code: "busy",
    capacity: { resource: "sessions", limit: 1 },
  });
  await c.tab_create({ sessionId });
  await c.tab_create({ sessionId });
  await expect(c.tab_create({ sessionId })).rejects.toMatchObject({ code: "busy" });
});

const pressure = {
  code: "busy",
  message: "Browzer is holding new agent work while this Mac is busy. Try again in a minute.",
};
test("pressure holds only new work until load clears, with update holds taking priority", async () => {
  let load = 1.49;
  const sampleLoad = mock(() => load);
  await start(true, false, 60000, { sampleLoad });
  const { id: sessionId } = await c.session_create();
  const { id: tabId } = await c.tab_create({ sessionId });
  expect((await c.status()).pressureHolding).toBe(false);
  load = 1.5;
  await expect(c.session_create(hosted)).rejects.toMatchObject(pressure);
  expect(sampleLoad).toHaveBeenCalledTimes(4);
  load = 1.49;
  expect((await c.status()).pressureHolding).toBe(true);
  load = 1.01;
  await expect(c.tab_create({ sessionId })).rejects.toMatchObject(pressure);
  await human.service_hold({ hold: true });
  const update = {
    code: "busy",
    message: "Browzer is restarting for an update. Try again in a minute.",
  };
  await expect(c.session_create()).rejects.toMatchObject(update);
  await expect(c.tab_create({ sessionId })).rejects.toMatchObject(update);
  expect(await c.action_run({ tabId, generation: 0, action: { kind: "text" } })).toBe("Visit");
  expect(sampleLoad).toHaveBeenCalledTimes(6);
  await human.service_hold({ hold: false });
  await expect(c.session_create(hosted)).rejects.toMatchObject(pressure);
  load = 1;
  await c.session_create(hosted);
  load = 1.01;
  await c.tab_create({ sessionId });
  expect((await c.status()).pressureHolding).toBe(false);
});

test.each(["battery-saver", "balanced", "performance"])(
  "injected pressure preserves one session and page with concurrent opens on %s",
  async (preset) => {
    const sampleLoad = mock(() => 3);
    await start(true, false, 60000, { preset, sampleLoad });
    expect((await c.status()).pressureHolding).toBe(true);
    expect(sampleLoad).toHaveBeenCalledTimes(1);
    const [first, second] = await Promise.allSettled([c.session_create(), c.session_create()]);
    expect(second).toMatchObject({ status: "rejected", reason: pressure });
    if (first.status === "rejected") throw first.reason;
    const sessionId = first.value.id;
    const page = () => c.tab_create({ sessionId });
    const [opened, refused] = await Promise.allSettled([page(), page()]);
    expect(refused).toMatchObject({ status: "rejected", reason: pressure });
    if (opened.status === "rejected") throw opened.reason;
    await c.tab_close({ tabId: opened.value.id });
    await page();
    await c.session_close({ sessionId });
    const next = await c.session_create(hosted);
    await c.tab_create({ sessionId: next.id });
  },
);

test("mixed engines share admission and release slots after hosted loss", async () => {
  await start();
  const { limits } = await c.status();
  const { id: sessionId } = await c.session_create();
  const { id: tabId } = await c.tab_create({ sessionId });
  const s = await c.session_create(hosted);
  for (let i = 2; i < limits.tasks; i++) await c.session_create(hosted);
  for (let i = 1; i < limits.pages; i++) await c.tab_create({ sessionId: s.id });
  await expect(c.tab_create({ sessionId })).rejects.toMatchObject({ code: "busy" });
  await expect(c.session_create()).rejects.toMatchObject({ code: "busy" });
  await expect(c.session_create(hosted)).rejects.toMatchObject({
    code: "busy",
    capacity: { resource: "sessions", limit: limits.tasks },
  });
  await expect(c.tab_create({ sessionId: s.id })).rejects.toMatchObject({ code: "busy" });
  desktop.disconnect();
  await until(async () => (await c.session_list()).length === 1);
  expect((await c.status()).hostedAvailable).toBe(false);
  await expect(c.session_create(hosted)).rejects.toMatchObject({ code: "engine_unavailable" });
  expect(await c.action_run({ tabId, generation: 0, action: { kind: "text" } })).toBe("Visit");
  for (let i = 1; i < limits.pages; i++) await c.tab_create({ sessionId });
  for (let i = 1; i < limits.tasks; i++) await c.session_create();
  expect((await human.tasks_list()).find((t) => t.id === s.id)?.state).toBe("failed");
});

async function booking(decision: "approve_once" | "reject" = "approve_once") {
  await start();
  const { id: sessionId } = await c.session_create({ ...hosted, localOrigins: [url] });
  const { id: tabId } = await c.tab_create({ sessionId });
  const click = () =>
    c.action_run({ tabId, generation: 0, action: { kind: "click", ref: "book" } });
  await expect(click()).rejects.toMatchObject({ code: "approval_required" });
  const approval = await c.approval_request({ sessionId });
  await human.approval_decide({ ...approval, decision });
  const status = async () => (await c.approval_status(approval)).status;
  const { expiresAt } = await c.approval_status(approval);
  return { click, status, expiresAt, approval, sessionId };
}

test("booking approval is consumed throughout an attempt spanning expiry", async () => {
  const { click, status, expiresAt } = await booking();
  const started = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  desktop.prepareClick = () => {
    started.resolve();
    return ready.promise;
  };
  const clock = spyOn(Date, "now").mockReturnValue(expiresAt - 1);
  const attempt = click();
  try {
    await started.promise;
    const before = await status();
    clock.mockReturnValue(expiresAt + 1);
    const after = await status();
    ready.resolve();
    await attempt;
    expect(desktop.clicks).toBe(1);
    expect([before, after, await status()]).toEqual(["consumed", "consumed", "consumed"]);
  } finally {
    ready.resolve();
    clock.mockRestore();
  }
});

test("booking approval is consumed when preparation finds the target unavailable", async () => {
  const { click, status, approval, sessionId } = await booking();
  desktop.prepareClick = async () => {
    throw new Refusal("denied", "Target unavailable");
  };
  await expect(click()).rejects.toMatchObject({ code: "permission_denied" });
  const after = await status();
  await expect(click()).rejects.toMatchObject({ code: "approval_required" });
  expect(await c.approval_request({ sessionId })).not.toEqual(approval);
  expect(desktop.clicks).toBe(0);
  expect(after).toBe("consumed");
});

test("booking approval is consumed after a successful click", async () => {
  const { click, status, approval } = await booking();
  expect(await c.approval_status(approval)).not.toHaveProperty("reason");
  await click();
  expect(await status()).toBe("consumed");
  expect(await c.approval_status(approval)).not.toHaveProperty("reason");
  expect(desktop.clicks).toBe(1);
});

for (const reason of ["expired", "rejected"]) {
  test(`booking approval ${reason} before retry cannot authorize a press`, async () => {
    const { click, status, expiresAt, approval } = await booking(
      reason === "rejected" ? "reject" : "approve_once",
    );
    const clock = spyOn(Date, "now");
    try {
      if (reason === "expired") clock.mockReturnValue(expiresAt + 1);
      expect(await status()).toBe("denied");
      if (reason === "expired")
        expect(await c.approval_status(approval)).not.toHaveProperty("reason");
      await expect(click()).rejects.toMatchObject({
        code: reason === "expired" ? "approval_required" : "permission_denied",
      });
      expect(desktop.clicks).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });
}

test("a new grant cannot bypass a changed booking destination on retry", async () => {
  const { click, status, approval, sessionId } = await booking();
  const page = desktop.lastPage?.page;
  if (!page) throw Error("Missing booking page");
  const facts = await page.inspectClick(0, "book");
  page.inspectClick = async () => ({ ...facts, destination: `${url}/other` });
  await human.grant_create({
    agentId: c.agentId,
    operation: "purchase",
    resources: [url],
    expiresAt: Date.now() + 60000,
    reusable: false,
  });
  await expect(click()).rejects.toMatchObject({ code: "approval_required" });
  expect(await c.approval_request({ sessionId })).not.toEqual(approval);
  expect(await status()).toBe("denied");
  expect(await human.grants_list()).toHaveLength(1);
  expect(desktop.clicks).toBe(0);
});

test("always allow then approve once consumes the approval on a successful submit", async () => {
  await start();
  const { id: sessionId } = await c.session_create({ ...hosted, localOrigins: [url] });
  const { id: tabId } = await c.tab_create({ sessionId });
  const click = () =>
    c.action_run({ tabId, generation: 0, action: { kind: "click", ref: "submit" } });
  await expect(click()).rejects.toMatchObject({ code: "approval_required" });
  const approval = await c.approval_request({ sessionId });
  await human.grant_create({
    agentId: c.agentId,
    operation: "submit",
    resources: [url],
    reusable: true,
    expiresAt: Date.now() + 60000,
  });
  expect((await c.approval_status(approval)).status).toBe("pending");
  await human.approval_decide({ ...approval, decision: "approve_once" });
  await click();
  expect(desktop.clicks).toBe(1);
  expect((await c.approval_status(approval)).status).toBe("consumed");
});

test.each([false, true])(
  "hosted takeover and one-shot approval with loss during dispatch %s",
  async (loss) => {
    await start();
    const { id: sessionId } = await c.session_create({ ...hosted, localOrigins: [url] });
    const { id: tabId } = await c.tab_create({ sessionId });
    const { generation } = await human.takeover({ tabId });
    const action = { kind: "click", ref: "book" } as const;
    await expect(c.action_run({ tabId, generation, action })).rejects.toMatchObject({
      code: "not_owner",
    });
    const back = await human.handback({ tabId, generation });
    const byTab = { tabId, generation: back.generation };
    const click = () => c.action_run({ ...byTab, action });
    await expect(click()).rejects.toMatchObject({ code: "stale_snapshot" });
    await c.action_run({ ...byTab, action: { kind: "snapshot" } });
    await expect(click()).rejects.toMatchObject({
      code: "approval_required",
      approvalId: expect.any(String),
    });
    const approval = await c.approval_request({ sessionId });
    await human.approval_decide({ ...approval, decision: "approve_once" });
    desktop.loseOnClick = loss;
    if (loss) {
      await expect(click()).rejects.toMatchObject({ code: "outcome_unknown" });
      expect((await human.tasks_list()).find((t) => t.id === sessionId)?.state).toBe(
        "outcome_unknown",
      );
    } else {
      await click();
      expect((await c.approval_status(approval)).status).toBe("consumed");
      await expect(click()).rejects.toMatchObject({ code: "approval_required" });
    }
    expect(desktop.clicks).toBe(1);
    expect(headless.clicks).toBe(0);
  },
);

test("loss while opening never publishes a failed session", async () => {
  await start();
  const open = desktop.session.bind(desktop);
  desktop.session = async (origins, lost) => {
    const driver = await open(origins, lost);
    desktop.disconnect();
    return driver;
  };
  await expect(c.session_create(hosted)).rejects.toMatchObject({ code: "engine_unavailable" });
  expect(await c.session_list()).toEqual([]);
  expect(await human.tasks_list()).toEqual([]);
  await c.session_create();
});

test("CLI and MCP select hosted and MCP returns diagnostics for both engines", async () => {
  await start();
  const env = { BROWZER_SOCKET: `${dir}/browzer.sock` };
  const proc = Bun.spawn(
    [process.execPath, cli, "--json", "call", "session_create", JSON.stringify(hosted)],
    { env, stdout: "pipe" },
  );
  expect(await proc.exited).toBe(0);
  const session = await new Response(proc.stdout).json();
  expect(session.engine).toBe("hosted");
  expect(await human.session_list()).toMatchObject([{ id: session.id, engine: "hosted" }]);
  const client = new Mcp(
    { name: "test", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  const call = async (name: string, args: object) =>
    (await client.callTool({ name, arguments: { ...args } })).structuredContent as {
      result: { id: string };
    };
  try {
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], env }),
    );
    const tools = (await client.listTools()).tools;
    expect(JSON.stringify(tools)).not.toMatch(
      /events_list|events_subscribe|actionOrigin|consequence"|reviewDecision|savedName/,
    );
    const description = tools.find((t) => t.name === "session_create")?.description;
    expect(description).toMatch(/headless.*hostedAvailable.*dismiss.*identity.*viewport/i);
    expect(description).not.toMatch(/omit[^.]*viewport/);
    expect(description).not.toContain("In-app diagnostics are unavailable");
    for (const engine of ["hosted", "headless"]) {
      const { result } = await call("session_create", { engine });
      expect(result).toMatchObject({ engine });
      const sessionId = result.id;
      const {
        result: { id: tabId },
      } = await call("tab_create", { sessionId });
      expect(
        await call("action_run", { tabId, generation: 0, action: { kind: "wait", text: "Visit" } }),
      ).toMatchObject({ result: { met: true } });
      const run = (action: object) => call("action_run", { tabId, generation: 0, action });
      expect(await run({ kind: "wait", text: "Loading", absent: true })).toMatchObject({
        result: { met: true },
      });
      const denied = await run({ kind: "goto", url: `${url}/secret?key=hidden-value` });
      expect(denied).toMatchObject({
        code: "permission_denied",
        message: expect.stringMatching(/refused goto.*private session.*localOrigins/),
      });
      expect(JSON.stringify(denied)).not.toMatch(/127.0.0.1|secret|hidden-value/);
      const response = await call("diagnostics", { tabId });
      expect(response).toMatchObject({ result: log(engine) });
    }
    await human.emergency_stop();
    expect(await call("status", {})).toMatchObject({ result: { emergencyStopped: true } });
    const error = {
      code: "emergency_stopped",
      message: expect.stringMatching(/Stop retrying and tell your user/),
    };
    expect(await call("session_create", {})).toMatchObject(error);
    const refused = Bun.spawn([process.execPath, cli, "--json", "call", "session_create"], {
      env,
      stderr: "pipe",
    });
    expect(await refused.exited).toBe(1);
    expect(await new Response(refused.stderr).json()).toMatchObject({ error });
  } finally {
    await client.close();
  }
});

async function sample(name = "invoice.pdf", configured = true, idleNow = Date.now) {
  await start(true, configured, 60000, { idleNow });
  const { id: sessionId } = await c.session_create({ localOrigins: [url] });
  const { id: tabId } = await c.tab_create({ sessionId });
  const downloadId = crypto.randomUUID();
  const request = { tabId, generation: 0, downloadId };
  const file = { guid: crypto.randomUUID(), origin: "https://store.example", name, bytes: 8 };
  headless.files.set(downloadId, file);
  const path = join(browser.directory, file.guid);
  writeFileSync(path, "invoice\n");
  const browzer = join(dir, "Browzer");
  const send = (approvalId?: string) => c.download_export({ ...request, approvalId });
  const ask = async () => {
    await expect(send()).rejects.toMatchObject({ code: "approval_required" });
    return (await c.approval_request({ sessionId })).approvalId;
  };
  const approve = async () => {
    const approvalId = await ask();
    await human.approval_decide({ approvalId, decision: "approve_once" });
    return approvalId;
  };
  return { send, ask, approve, request, file, path, browzer, sessionId, tabId };
}

test.each(["pending", "approved"])(
  "download export survives disconnect while %s",
  async (status) => {
    const { sessionId, ask, approve, send, browzer } = await sample();
    const approvalId = status === "pending" ? await ask() : await approve();
    c = await c.reconnect();
    if (status === "pending") await human.approval_decide({ approvalId, decision: "approve_once" });
    expect((await c.approval_status({ approvalId })).status).toBe("approved");
    c = await c.reconnect();
    await c.session_resume({ sessionId });
    const saved = await send(approvalId);
    expect(saved.path).toBe(join(browzer, "invoice.pdf"));
    expect(readFileSync(saved.path, "utf8")).toBe("invoice\n");
  },
);

test("download export is cancelled by an owner pause between commands", async () => {
  const { sessionId, ask, send, browzer } = await sample();
  const approvalId = await ask();
  c = await c.reconnect();
  expect((await c.approval_status({ approvalId })).status).toBe("pending");
  await human.session_pause({ sessionId });
  expect(await c.approval_status({ approvalId })).toMatchObject({
    status: "denied",
    reason: "cancelled",
  });
  await human.session_resume({ sessionId });
  await expect(send(approvalId)).rejects.toMatchObject({ code: "permission_denied" });
  expect(existsSync(browzer)).toBeFalse();
});

test("download export removes a partial file on disconnect during publication", async () => {
  const { sessionId, approve, send, browzer, path } = await sample();
  const approvalId = await approve();
  const source = fs.createReadStream(path);
  source._read = () => {};
  source.push(Buffer.from("inv"));
  const read = spyOn(fs, "createReadStream").mockReturnValueOnce(source);
  try {
    const done = send(approvalId).catch((error) => error.code);
    await until(
      () =>
        existsSync(browzer) &&
        readdirSync(browzer).some(
          (name) => name.startsWith(".") && statSync(join(browzer, name)).size === 3,
        ),
    );
    await c.close();
    expect(await done).toBe("cancelled");
    const events = async () =>
      (await human.events_list({ taskId: sessionId })).filter(
        (e) => e.operation === "download_export",
      );
    await until(async () => (await events()).length > 0);
    expect(await events()).toMatchObject([{ approvalId, outcome: "cancelled" }]);
    expect(readdirSync(browzer)).toEqual([]);
  } finally {
    source.destroy();
    read.mockRestore();
  }
});

test("download export binds one approved PDF and records the published basename", async () => {
  const { send, ask, request, file, browzer, path, sessionId } = await sample();
  const approvalId = await ask();
  expect(existsSync(browzer)).toBeFalse();
  const [a] = await human.approvals_list();
  expect(a?.review).toMatchObject({
    operation: "download_export",
    request,
    actionLabel: file.name,
    details: "8 bytes",
    destination: file.origin,
    grantableOrigin: null,
  });
  expect(JSON.stringify(a)).not.toContain(file.guid);
  await expect(c.approval_decide({ approvalId, decision: "approve_once" })).rejects.toMatchObject({
    code: "unauthorized",
  });
  await human.approval_decide({ approvalId, decision: "approve_once" });
  await expect(send(crypto.randomUUID())).rejects.toMatchObject({ code: "permission_denied" });
  mkdirSync(browzer);
  writeFileSync(join(browzer, file.name), "existing");
  const result = await send(approvalId);
  expect(result).toEqual({
    path: join(browzer, "invoice (2).pdf"),
    name: "invoice (2).pdf",
    bytes: 8,
  });
  expect(readFileSync(result.path, "utf8")).toBe("invoice\n");
  expect(statSync(result.path).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(browzer, file.name), "utf8")).toBe("existing");
  expect((await c.approval_status({ approvalId })).status).toBe("consumed");
  await expect(send(approvalId)).rejects.toMatchObject({ code: "permission_denied" });
  const events = await human.events_list({ taskId: sessionId });
  expect(events.filter((e) => e.operation === "download_export")).toMatchObject([
    { approvalId, outcome: "completed", savedName: "invoice (2).pdf" },
  ]);
  expect(JSON.stringify(events)).not.toMatch(/agent-task-|Browzer\//);
  await c.session_close({ sessionId });
  expect(existsSync(path)).toBeFalse();
  expect(existsSync(result.path)).toBeTrue();
});

test.each([
  ["../x\\ .CoM1.CSV ", "download.csv"],
  ["..\\.\u202eRe\u0000sume\u0301.€?:<|>*\u2028.PDF", "Resumé_€______.pdf"],
  [`${"📑".repeat(50)}.pdf`, `${"📑".repeat(39)}.pdf`],
  ["sales.csv", "sales.csv"],
  ["../sub/final.v2.csv", "final_v2.csv"],
  [".pdf", "download.pdf"],
])("download export safe name %s", async (raw, expected) => {
  const { send, approve, browzer, sessionId } = await sample(raw);
  expect((await send(await approve())).name).toBe(expected);
  expect((await human.events_list({ taskId: sessionId })).at(-1)?.savedName).toBe(expected);
  expect(readdirSync(browzer)).toEqual([expected]);
  expect(statSync(browzer).mode & 0o777).toBe(0o700);
});

test.each(["rejected", "expired", "cancelled"])(
  "CLI never clicks when review is %s",
  async (reason) => {
    await start(true, false, reason === "expired" ? 100 : 60000);
    const { id } = JSON.parse(
      (await command(["--json", "session", "start", "--local-origin", url, "Book"])).out,
    );
    const run = (...args: string[]) => command(["--session", id, ...args]);
    const tab = await run("--json", "call", "tab_create", JSON.stringify({ sessionId: id }));
    const pending = run("click", "book");
    if (reason !== "expired") {
      await until(async () => (await human.approvals_list()).length === 1);
      const [review] = await human.approvals_list();
      if (!review) throw Error("Missing review");
      if (reason === "rejected")
        await human.approval_decide({ approvalId: review.id, decision: "reject" });
      else await human.takeover({ tabId: JSON.parse(tab.out).id });
    }
    const { code, error } = await pending;
    expect(code).toBe(1);
    expect(error).toContain("Waiting for the owner's review");
    expect(headless.clicks).toBe(0);
    const events = await human.events_list({ taskId: id });
    expect(events.some((e) => e.reviewDecision === reason)).toBeTrue();
    expect(events.filter((e) => e.kind === "click" && e.outcome === "completed")).toHaveLength(0);
  },
);

const typeRefusal =
  "This file type cannot be exported. Allowed: pdf, txt, csv, json, xml, md, png, jpg, jpeg, gif, webp, zip, docx, xlsx, pptx.";

test("CLI exports the reviewed file once and explains manual export retries", async () => {
  await start(true, true);
  const { id } = JSON.parse((await command(["--json", "session", "start", "Save invoice"])).out);
  const run = (...args: string[]) => command(["--session", id, ...args]);
  const created = await run("--json", "call", "tab_create", JSON.stringify({ sessionId: id }));
  const { id: tabId } = JSON.parse(created.out);
  const downloadId = crypto.randomUUID();
  const request = { tabId, generation: 0, downloadId };
  const file = { guid: crypto.randomUUID(), origin: url, name: "private.bin", bytes: 8 };
  headless.files.set(downloadId, file);
  writeFileSync(join(browser.directory, file.guid), "invoice\n");
  expect(await run("export", downloadId)).toEqual({
    code: 1,
    out: "",
    error: `browzer: ${typeRefusal}\n`,
  });
  expect(await human.approvals_list()).toEqual([]);
  file.name = "invoice.pdf";
  const manual = await run("call", "download_export", JSON.stringify(request), "--json");
  expect(manual.code).toBe(1);
  const {
    error: { approvalId },
    hint,
  } = JSON.parse(manual.error);
  expect(hint).toEndWith(
    `If approved, repeat once with "approvalId":"${approvalId}" added: browzer --session ${id} call download_export '${JSON.stringify({ ...request, approvalId })}'`,
  );
  await human.approval_decide({ approvalId, decision: "reject" });
  for (const decision of ["reject", "approve_once"] as const) {
    const pending = run("--tab", tabId, "export", downloadId);
    await until(async () => (await human.approvals_list()).length === 1);
    const [review] = await human.approvals_list();
    if (!review) throw Error("Missing review");
    expect(review.review.request).toEqual(request);
    await human.approval_decide({ approvalId: review.id, decision });
    const { out, error, code } = await pending;
    expect(error).toContain("Waiting for the owner's review (up to 30 seconds)…");
    const folder = join(dir, "Browzer");
    if (decision === "reject") {
      expect(code).toBe(1);
      expect(error).toContain("The owner refused. Do not retry.");
      expect(existsSync(folder)).toBeFalse();
    } else {
      expect(code).toBe(0);
      expect(out).toBe(`${join(folder, file.name)}\n${file.name} 8 bytes\n`);
      expect(readdirSync(folder)).toEqual([file.name]);
    }
  }
  const events = await human.events_list({ taskId: id });
  expect(
    events.filter((e) => e.operation === "download_export" && e.outcome === "completed"),
  ).toHaveLength(1);
});

test("download export refuses missing, unsupported, empty, oversize, linked or changed files", async () => {
  const { file, path, request, send, approve, browzer } = await sample();
  const denied = { code: "permission_denied", message: "permission_denied" };
  headless.files.delete(request.downloadId);
  await expect(send()).rejects.toMatchObject(denied);
  headless.files.set(request.downloadId, file);
  for (const name of ["private.bin", "invoice.pdf.command", "payload.dmg", "unnamed"]) {
    file.name = name;
    await expect(send()).rejects.toMatchObject({
      code: "permission_denied",
      message: typeRefusal,
    });
  }
  expect(await human.approvals_list()).toEqual([]);
  file.name = "invoice.pdf";
  for (const bytes of [0, 100 * 1024 ** 2 + 1]) {
    file.bytes = bytes;
    truncateSync(path, bytes);
    await expect(send()).rejects.toMatchObject(denied);
  }
  file.bytes = 8;
  truncateSync(path, 8);
  const approvalId = await approve();
  await expect(send()).rejects.toMatchObject({ code: "permission_denied" });
  file.name = "else.pdf";
  await expect(send(approvalId)).rejects.toMatchObject({ code: "permission_denied" });
  file.name = "invoice.pdf";
  truncateSync(path, 9);
  await expect(send(approvalId)).rejects.toMatchObject({ code: "permission_denied" });
  rmSync(path);
  const target = join(dir, "private");
  writeFileSync(target, "invoice\n");
  symlinkSync(target, path);
  await expect(send(approvalId)).rejects.toMatchObject({ code: "permission_denied" });
  expect(existsSync(browzer)).toBeFalse();
});

test("download export does not label unexpected filename errors as type refusals", async () => {
  const { send } = await sample();
  const filename = spyOn(downloads, "filename").mockImplementationOnce(() => {
    throw Error("Unexpected failure");
  });
  try {
    await expect(send()).rejects.toMatchObject({ code: "action_failed" });
  } finally {
    filename.mockRestore();
  }
});

test("download export requires desktop destination, owned tab and generation, and rejects foreign IDs in private and shared sessions", async () => {
  const { request, send } = await sample("sales.csv", false);
  await expect(send()).rejects.toMatchObject({ code: "permission_denied" });
  await expect(human.download_export(request)).rejects.toMatchObject({ code: "tab_not_found" });
  for (const mode of ["private", "shared"] as const) {
    const other = await c.session_create({ ...hosted, mode });
    const { id: tabId } = await c.tab_create({ sessionId: other.id });
    const lookup = spyOn(desktop.files, "get");
    await expect(c.download_export({ ...request, tabId })).rejects.toMatchObject({
      code: "permission_denied",
    });
    expect(lookup).toHaveBeenCalledTimes(1);
    lookup.mockRestore();
  }
  await expect(c.download_export({ ...request, generation: 1 })).rejects.toMatchObject({
    code: "stale_snapshot",
  });
});

async function sharedDownloadTab() {
  const create = Runtime.createSession;
  const capture = spyOn(Runtime, "createSession").mockImplementation(async (...args) => {
    browser = await create(...args);
    return browser;
  });
  const { id: sessionId } = await c
    .session_create({ mode: "shared" })
    .finally(() => capture.mockRestore());
  const { id: tabId } = await c.tab_create({ sessionId });
  return { sessionId, tabId };
}

test("shared diagnostics strip ordinary evidence even when the driver supplies it", async () => {
  await start();
  const { tabId } = await sharedDownloadTab();
  const page = desktop.lastPage?.page;
  if (!page) throw Error("Missing page");
  const files = [
    { name: "invoice.pdf", bytes: 8, state: "completed" as const, downloadId: crypto.randomUUID() },
  ];
  page.diagnostics = async () => ({ ...log("hosted"), errors: ["private"], downloads: files });
  expect(await c.diagnostics({ tabId })).toEqual({
    console: [],
    errors: [],
    network: [],
    downloads: files,
  });
  page.diagnostics = async () => undefined;
  await expect(browser.diagnostics(tabId)).rejects.toThrow(
    "Shared sessions show download records only",
  );
});

test.each(["retry", "publication"])(
  "shared download export rechecks site approval at %s",
  async (stage) => {
    await start(true, true);
    const { sessionId, tabId } = await sharedDownloadTab();
    const downloadId = crypto.randomUUID();
    const origin = "https://192.0.2.1";
    const file = {
      origin,
      guid: crypto.randomUUID(),
      name: "invoice.pdf",
      bytes: 8,
      directory: dir,
    };
    desktop.files.set(downloadId, file);
    writeFileSync(join(dir, file.guid), "invoice\n");
    const send = (approvalId?: string) =>
      c.download_export({ tabId, generation: 0, downloadId, approvalId });
    const approved = [`${origin}:8443`];
    Object.defineProperty(browser, "allowedOrigins", { get: () => approved });
    const denied = { code: "permission_denied" };
    await expect(send()).rejects.toMatchObject(denied);
    approved.push(origin);
    await expect(send()).rejects.toMatchObject({ code: "approval_required" });
    const { approvalId } = await c.approval_request({ sessionId });
    await human.approval_decide({ approvalId, decision: "approve_once" });
    const publish = downloads.publish;
    const save = spyOn(downloads, "publish").mockImplementation(async (...args) => {
      if (stage === "publication") approved.pop();
      return publish(...args);
    });
    try {
      if (stage === "retry") approved.pop();
      await expect(send(approvalId)).rejects.toMatchObject(denied);
      expect(save).toHaveBeenCalledTimes(stage === "retry" ? 0 : 1);
      expect(existsSync(join(dir, "Browzer", file.name))).toBeFalse();
    } finally {
      save.mockRestore();
    }
  },
);

test.each(["symlink", "file", "full"])(
  "download export refuses unsafe or full Browzer folder %s",
  async (kind) => {
    const { send, approve, browzer } = await sample();
    const approvalId = await approve();
    if (kind === "symlink") symlinkSync(dir, browzer);
    else if (kind === "file") writeFileSync(browzer, "keep");
    else {
      mkdirSync(browzer);
      for (let i = 1; i <= 100; i++)
        writeFileSync(join(browzer, i === 1 ? "invoice.pdf" : `invoice (${i}).pdf`), "keep");
    }
    await expect(send(approvalId)).rejects.toMatchObject({
      code: kind === "full" ? "action_failed" : "permission_denied",
    });
    if (kind === "full") expect(readdirSync(browzer)).toHaveLength(100);
    expect(existsSync(join(dir, "invoice.pdf"))).toBeFalse();
  },
);

test.each(["takeover", "pause", "close", "stop", "session", "reject", "expire", "pending pause"])(
  "download export invalidation on %s",
  async (method) => {
    const { send, ask, approve, tabId, sessionId, browzer } = await sample();
    const approvalId =
      method === "reject" || method === "pending pause" ? await ask() : await approve();
    const now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(
      () => now + (method === "expire" ? 60001 : 0),
    );
    try {
      if (method === "takeover") {
        const { generation } = await human.takeover({ tabId });
        await expect(send(approvalId)).rejects.toMatchObject({ code: "not_owner" });
        await human.handback({ tabId, generation });
      } else if (method.endsWith("pause")) {
        await c.session_pause({ sessionId });
        await expect(send(approvalId)).rejects.toMatchObject({ code: "session_paused" });
        await c.session_resume({ sessionId });
      } else if (method === "stop") await c.stop_task({ taskId: sessionId });
      else if (method === "close") await c.tab_close({ tabId });
      else if (method === "session") await c.session_close({ sessionId });
      else if (method === "reject") await human.approval_decide({ approvalId, decision: "reject" });
      expect((await c.approval_status({ approvalId })).status).toBe("denied");
      const events = await human.events_list({ taskId: sessionId });
      expect(events.flatMap((e) => e.reviewDecision ?? [])).toEqual([
        method === "reject" ? "rejected" : method === "pending pause" ? "cancelled" : "allowed",
      ]);
      await expect(send(approvalId)).rejects.toMatchObject({
        code:
          method === "takeover"
            ? "stale_snapshot"
            : ["close", "stop", "session"].includes(method)
              ? "tab_not_found"
              : "permission_denied",
      });
      expect(existsSync(browzer)).toBeFalse();
      if (method.endsWith("pause")) {
        const next = await ask();
        expect(next).not.toBe(approvalId);
      }
    } finally {
      clock.mockRestore();
    }
  },
);

test("download export ties the approval to identity, tab, origin, size, download and exact request", async () => {
  const { send, approve, request, file, path, sessionId } = await sample();
  const { id: tabId } = await c.tab_create({ sessionId });
  const id = crypto.randomUUID();
  headless.files.set(id, file);
  const approvalId = await approve();
  const denied = { code: "permission_denied" };
  await expect(c.download_export({ ...request, approvalId, downloadId: id })).rejects.toMatchObject(
    denied,
  );
  await expect(c.download_export({ ...request, approvalId, tabId })).rejects.toMatchObject(denied);
  file.origin = "https://other.example";
  await expect(send(approvalId)).rejects.toMatchObject(denied);
  file.origin = "https://store.example";
  file.bytes = 9;
  truncateSync(path, 9);
  await expect(send(approvalId)).rejects.toMatchObject(denied);
  file.bytes = 8;
  truncateSync(path, 8);
  const results = await Promise.allSettled([send(approvalId), send(approvalId)]);
  expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
});

test("download export never accepts a private path or a reusable grant", async () => {
  const { file, request, send } = await sample();
  const guid = file.guid;
  file.guid = `./${guid}`;
  await expect(send()).rejects.toMatchObject({ code: "permission_denied" });
  file.guid = guid;
  await expect(c.download_export({ ...request, path: "/tmp/path" } as never)).rejects.toMatchObject(
    { code: "invalid_request" },
  );
  await expect(
    human.grant_create({
      agentId: c.agentId,
      operation: "download_export",
      resources: [file.origin],
      reusable: true,
      expiresAt: Date.now() + 10000,
    } as never),
  ).rejects.toMatchObject({ code: "invalid_request" });
});

test.each(["pause", "takeover", "stop", "close", "evict", "abort", "changed", "generation"])(
  "download export fails closed before publication on %s",
  async (kind) => {
    const { request, path, approve, browzer, tabId, sessionId } = await sample();
    const approvalId = await approve();
    const original = downloads.publish;
    const controller = new AbortController();
    const gate = Promise.withResolvers<void>();
    const publish = spyOn(downloads, "publish").mockImplementationOnce(async (...args) => {
      await gate.promise;
      return original(...args);
    });
    try {
      const done = c
        .download_export({ ...request, approvalId }, controller.signal)
        .catch((e) => e.code);
      await until(() => publish.mock.calls.length === 1);
      if (kind === "pause") await human.session_pause({ sessionId });
      if (kind === "takeover")
        await human.takeover({ tabId: (await c.tab_create({ sessionId })).id });
      if (kind === "stop") await human.stop_task({ taskId: sessionId });
      if (kind === "close") await c.tab_close({ tabId });
      if (kind === "generation") browser.transfer(tabId, { id: c.agentId });
      if (kind === "evict") headless.files.delete(request.downloadId);
      if (kind === "changed") truncateSync(path, 4);
      if (kind === "abort") {
        controller.abort();
        await c.status();
      }
      gate.resolve();
      expect(await done).toBe(
        ["evict", "changed"].includes(kind) ? "permission_denied" : "cancelled",
      );
      expect(!existsSync(browzer) || readdirSync(browzer).length === 0).toBeTrue();
      expect((await c.approval_status({ approvalId })).status).toBe("consumed");
    } finally {
      gate.resolve();
      publish.mockRestore();
    }
  },
);

test("download export waits for action completion and cannot skip an approval", async () => {
  const { send, request, tabId, approve } = await sample();
  const gate = Promise.withResolvers<string>();
  const read = spyOn(headless, "read").mockReturnValueOnce(gate.promise);
  const pending = c.action_run({ tabId, generation: 0, action: { kind: "text" } });
  await until(() => !!read.mock.calls.length);
  try {
    await expect(send()).rejects.toMatchObject({ code: "permission_denied" });
  } finally {
    gate.resolve("Done");
    await pending;
  }
  const approvalId = await approve();
  await expect(c.download_export({ ...request, downloadId: "path" })).rejects.toMatchObject({
    code: "invalid_request",
  });
  expect(await send(approvalId)).toMatchObject({ bytes: 8 });
});

test("download export allows only the specified extensions and realistic file sizes", async () => {
  await start();
  expect(downloads.filename("../sub/final.v2.csv")).toBe("final_v2.csv");
  for (const ext of "pdf txt csv json xml md png jpg jpeg gif webp zip docx xlsx pptx".split(" "))
    expect(downloads.filename(`report.${ext.toUpperCase()}`)).toBe(`report.${ext}`);
  for (const name of ["a.pkg", "sample.JS", "invoice.pdf.app", "pdf", "data.pdf\u202e.exe"])
    expect(() => downloads.filename(name)).toThrow();
  const file = join(dir, "data");
  writeFileSync(file, "1");
  downloads.verify(file, 1);
  truncateSync(file, 100 * 1024 ** 2);
  downloads.verify(file, 100 * 1024 ** 2);
});

test("download export uses exclusive staging and keeps a bounded collision suffix", async () => {
  const { file, browzer, path } = await sample();
  mkdirSync(browzer);
  const id = crypto.randomUUID(),
    existing = join(browzer, `.${id}`);
  writeFileSync(existing, "keep");
  const name = `${"📑".repeat(39)}.pdf`;
  const save = () =>
    downloads.publish(dir, path, name, file.bytes, new AbortController().signal, () => {});
  const uuid = spyOn(crypto, "randomUUID").mockReturnValueOnce(id);
  try {
    await expect(save()).rejects.toMatchObject({ code: "EEXIST" });
  } finally {
    uuid.mockRestore();
  }
  expect(readFileSync(existing, "utf8")).toBe("keep");
  expect((await save()).name).toBe(name);
  expect((await save()).name).toBe(`${"📑".repeat(38)} (2).pdf`);
});

test("download export rechecks approval expiry at consumption", async () => {
  const { send, approve, browzer, sessionId } = await sample();
  const id = await approve();
  const now = Date.now();
  const clock = spyOn(Date, "now")
    .mockReturnValueOnce(now)
    .mockReturnValue(now + 61000);
  try {
    await expect(send(id)).rejects.toMatchObject({ code: "permission_denied" });
    expect((await human.events_list({ taskId: sessionId })).at(-1)).toMatchObject({
      operation: "approval_denied",
      approvalId: id,
    });
    expect((await c.approval_status({ approvalId: id })).status).toBe("denied");
    expect(existsSync(browzer)).toBeFalse();
  } finally {
    clock.mockRestore();
  }
});

test("download export rejection preserves the previous click refusal", async () => {
  const { tabId, sessionId, ask } = await sample();
  const click = () =>
    c.action_run({ tabId, generation: 0, action: { kind: "click", ref: "book" } });
  await expect(click()).rejects.toMatchObject({ code: "approval_required" });
  await human.approval_decide({ ...(await c.approval_request({ sessionId })), decision: "reject" });
  await human.approval_decide({ approvalId: await ask(), decision: "reject" });
  await expect(click()).rejects.toMatchObject({ code: "permission_denied" });
  await expect(click()).rejects.toMatchObject({ code: "approval_required" });
});

async function pendingClick(approvalMs?: number) {
  await start(true, false, approvalMs);
  const { id: sessionId } = await c.session_create({ localOrigins: [url] });
  const { id: tabId } = await c.tab_create({ sessionId });
  const other = await c.tab_create({ sessionId });
  await expect(
    c.action_run({ tabId, generation: 0, action: { kind: "click", ref: "book" } }),
  ).rejects.toMatchObject({ code: "approval_required" });
  return { ...(await c.approval_request({ sessionId })), sessionId, tabId: other.id };
}

test.each(["approve_once", "reject", "close", "expire"] as const)(
  "approval wait wakes on %s",
  async (reason) => {
    const { approvalId, sessionId, tabId } = await pendingClick(
      reason === "expire" ? 400 : undefined,
    );
    const query = { approvalId, waitMs: 30000 };
    const original = await c.approval_status({ approvalId });
    expect(original.status).toBe("pending");
    expect(original.expiresAt).toBeGreaterThan(Date.now());
    const abort = AbortSignal.timeout(2500);
    const first = c.approval_status(query, abort);
    const second = c.approval_status(query, abort);
    expect(
      await c.action_run({ tabId, generation: 0, action: { kind: "snapshot" } }),
    ).toMatchObject({
      text: "Book",
    });
    expect(await c.diagnostics({ tabId })).toEqual(log("headless"));
    if (reason === "close") await c.session_close({ sessionId });
    else if (reason !== "expire") await human.approval_decide({ approvalId, decision: reason });
    const expected = {
      ...original,
      status: reason === "approve_once" ? "approved" : "denied",
      ...(reason !== "approve_once" && {
        reason: ({ reject: "rejected", close: "cancelled", expire: "expired" } as const)[reason],
      }),
    } as const;
    expect(await first).toEqual(expected);
    expect(await second).toEqual(expected);
    expect(await c.approval_status(query, abort)).toEqual(expected);
    const decisions = {
      approve_once: "allowed",
      reject: "rejected",
      close: "cancelled",
      expire: "expired",
    } as const;
    const events = await human.events_list({ taskId: sessionId });
    expect(events.flatMap((e) => e.reviewDecision ?? [])).toEqual([decisions[reason]]);
  },
);

test("approval wait limits, isolation, timeout, cancellation and control changes", async () => {
  const { approvalId, tabId } = await pendingClick();
  const query = { approvalId, waitMs: 30000 };
  for (const waitMs of [-1, 30001, 0.5])
    await expect(c.approval_status({ approvalId, waitMs })).rejects.toMatchObject({
      code: "invalid_request",
    });
  await expect(human.approval_status(query)).rejects.toMatchObject({ code: "permission_denied" });
  const timers = spyOn(globalThis, "setTimeout");
  try {
    const normal = await c.approval_status({ approvalId });
    expect(timers).toHaveBeenCalledWith(expect.any(Function), 10000);
    timers.mockClear();
    expect(await c.approval_status({ approvalId, waitMs: 0 })).toEqual(normal);
    expect(timers).toHaveBeenCalledWith(expect.any(Function), 40000);
    const begin = performance.now();
    expect(await c.approval_status({ approvalId, waitMs: 80 })).toEqual(normal);
    expect(performance.now() - begin).toBeGreaterThanOrEqual(65);
  } finally {
    timers.mockRestore();
  }
  const controller = new AbortController();
  const waiting = c.approval_status(query, controller.signal).catch((e) => e.code);
  await c.status();
  controller.abort();
  expect(await waiting).toBe("cancelled");
  expect((await c.approval_status({ approvalId })).status).toBe("pending");
  const control = c.control_status({ tabId, waitMs: 2000, afterGeneration: 0 });
  await c.status();
  await human.approval_decide({ approvalId, decision: "reject" });
  const taken = await human.takeover({ tabId });
  expect((await control).generation).toBe(taken.generation);
});

test("approval wait ignores a newer pending review in the same session", async () => {
  const { approvalId, tabId, sessionId } = await pendingClick();
  await human.approval_decide({ approvalId, decision: "reject" });
  await expect(
    c.action_run({ tabId, generation: 0, action: { kind: "click", ref: "new" } }),
  ).rejects.toMatchObject({ code: "approval_required" });
  const old = await c.approval_status({ approvalId, waitMs: 30000 }, AbortSignal.timeout(1000));
  expect(old).toMatchObject({ status: "denied", reason: "rejected" });
  expect(await human.approvals_list()).toHaveLength(1);
  const next = await c.approval_request({ sessionId });
  await human.takeover({ tabId });
  expect((await c.approval_status(next)).reason).toBe("cancelled");
  expect(await c.approval_status({ approvalId })).toEqual(old);
});

describe("owner step details", () => {
  const secret = "canary-private";
  const request = `http://canary-user:canary-pass@127.0.0.1:9000/canary-path?q=${secret}#canary-fragment`;

  test.each(["private", "shared"] as const)(
    "owner summary fields stay private in %s sessions",
    async (mode) => {
      await start();
      const { id: taskId } = await c.session_create({ ...hosted, mode });
      const { id: tabId } = await c.tab_create({ sessionId: taskId });
      const page = desktop.lastPage?.page;
      if (!page) throw Error("Missing page");
      const info = await page.inspectClick(0, "book");
      const destination = "https://1.1.1.1/pay";
      const run = () =>
        c.action_run({ tabId, generation: 0, action: { kind: "click", ref: "book" } });
      for (const site of [request, "null", "ftp://private.example"]) {
        page.inspectClick = async () => ({ ...info, site, submits: false, destination });
        await expect(run()).rejects.toMatchObject({ code: "approval_required" });
        const approval = await c.approval_request({ sessionId: taskId });
        await human.approval_decide({ ...approval, decision: "approve_once" });
        expect(await run()).toBeNull();
        const keys = Object.keys(await c.approval_status(approval));
        expect(keys.sort()).toEqual(["expiresAt", "id", "status"]);
      }
      const events = await human.events_list({ taskId });
      const effects = events.filter((e) => e.consequence || e.actionOrigin);
      expect(effects.map((e) => e.actionOrigin)).toEqual([url, undefined, undefined]);
      for (const e of effects)
        expect(e).toMatchObject({ outcome: "completed", consequence: "purchase" });
      expect(events.flatMap((e) => e.reviewDecision ?? [])).toEqual(Array(3).fill("allowed"));
      const error = { code: "unauthorized" };
      await expect(c.events_list({ taskId })).rejects.toMatchObject(error);
      await expect(c.events_subscribe({ taskId }).next()).rejects.toMatchObject(error);
      const replies = [
        await c.session_list(),
        await c.session_status({ sessionId: taskId }),
        await c.tab_list({ sessionId: taskId }),
        await c.status(),
      ];
      expect(JSON.stringify(replies)).not.toMatch(
        /actionOrigin|consequence"|reviewDecision|savedName/,
      );
      for (const method of ["events_list", "events_subscribe"]) {
        const proc = Bun.spawn(
          [process.execPath, cli, "--json", "call", method, JSON.stringify({ taskId })],
          { env: { BROWZER_SOCKET: service.socketPath }, stderr: "pipe", stdout: "pipe" },
        );
        expect(await proc.exited).toBe(1);
        expect(await new Response(proc.stderr).json()).toMatchObject({ error });
        expect(await new Response(proc.stdout).text()).toBe("");
      }
    },
  );

  async function task(label = "Checkout") {
    const { id: taskId } = await c.session_create({ localOrigins: [url] });
    const { id: tabId } = await c.tab_create({ sessionId: taskId });
    if (!headless.lastPage) throw Error("Missing fake page");
    const { page, receive } = headless.lastPage;
    const facts = formatReview(
      {
        ...(await page.inspectClick(0, "book")),
        area: false,
        summary: "canary-details",
        payload: "",
      },
      label,
      [secret],
      () => "canary-fingerprint",
    );
    page.inspectClick = async () => ({ ...facts, site: url });
    const run = (action: Action) => c.action_run({ tabId, generation: 0, action });
    const click = () => run({ kind: "click", ref: "button" });
    async function review(decision: "approve_once" | "reject" = "approve_once") {
      await expect(click()).rejects.toMatchObject({ code: "approval_required" });
      const approval = await c.approval_request({ sessionId: taskId });
      const card = (await human.approvals_list()).find((a) => a.id === approval.approvalId);
      expect(card?.review.actionLabel).toBe(facts.name.slice(0, 160));
      await human.approval_decide({ ...approval, decision });
      return approval;
    }
    function navigate(origin: string, finish?: () => void) {
      page.execute = async () => {
        receive({ type: "navigation", origin });
        finish?.();
        return undefined;
      };
      return run({ kind: "goto", url: request });
    }
    async function check(expected: ({ host: string } | { controlLabel: string })[] = []) {
      // Check the stored JSON too: protocol parsing can discard an undeclared field.
      using db = new Database(join(dir, "browzer.sqlite"), { readonly: true });
      const rows = db
        .query<{ event: string }, [string]>(
          "SELECT event FROM events WHERE taskId=? ORDER BY at, id",
        )
        .all(taskId);
      expect(JSON.stringify(rows)).not.toContain("canary-");
      const events = rows.map(({ event }) => JSON.parse(event) as TaskEvent);
      expect(await human.events_list({ taskId })).toEqual(events);
      const annotated = events.filter((e) => "host" in e || "controlLabel" in e);
      for (const e of annotated) {
        expect(e).toMatchObject({ operation: "action_run", tabId, outcome: "completed" });
        expect(e.kind).toBe("host" in e ? "goto" : "click");
      }
      expect(
        annotated.map((e) => ({
          ...("host" in e && { host: e.host }),
          ...("controlLabel" in e && { controlLabel: e.controlLabel }),
        })),
      ).toEqual(expected);
    }
    return { taskId, tabId, page, receive, run, click, review, navigate, check };
  }

  test("pending verification retains only the masked purchase label", async () => {
    await start();
    const { click, review, taskId } = await task(`Buy for ${secret}`);
    await review();
    headless.loseOnClick = true;
    await expect(click()).rejects.toMatchObject({ code: "outcome_unknown" });
    const payload = await human.status();
    expect(payload.verifications).toMatchObject([{ taskId, description: "Buy for …" }]);
    expect(JSON.stringify(payload)).not.toContain(secret);
    using db = new Database(join(dir, "browzer.sqlite"), { readonly: true });
    for (const table of ["actions", "approvals", "events"])
      expect(JSON.stringify(db.query(`SELECT * FROM ${table}`).all())).not.toContain(secret);
  });

  test("masking provenance stays on the private driver path", async () => {
    await start();
    const t = await task(`Checkout ${secret}`);
    expect(await t.page.inspectClick(0, "button")).toMatchObject({
      name: "Checkout …",
      nameMasked: true,
    });
    await expect(t.click()).rejects.toMatchObject({ code: "approval_required" });
    const approval = await c.approval_request({ sessionId: t.taskId });
    const [card] = await human.approvals_list();
    if (!card) throw Error("Missing approval card");
    expect(card.review.actionLabel).toBe("Checkout …");
    expect(JSON.stringify(card)).not.toContain("nameMasked");
    expect(await c.approval_status(approval)).toEqual({
      id: approval.approvalId,
      status: "pending",
      expiresAt: card.expiresAt,
    });
    await human.approval_decide({ ...approval, decision: "approve_once" });
    expect(await t.click()).toBeNull();
    const snapshot = await t.run({ kind: "snapshot" });
    const diagnostics = await c.diagnostics({ tabId: t.tabId });
    expect(JSON.stringify([snapshot, diagnostics])).not.toMatch(/nameMasked|controlLabel|"host"/);
  });

  test("only the final HTTP host survives redirects in stored and live outcomes", async () => {
    await start();
    const t = await task();
    const stream = human.events_subscribe({ taskId: t.taskId }, AbortSignal.timeout(5000));
    const first = stream.next();
    await human.status();
    await t.navigate("https://shop.example:8443");
    expect((await first).value).toMatchObject({ kind: "goto" });
    expect((await stream.next()).value).toMatchObject({
      outcome: "completed",
      host: "shop.example",
    });
    await stream.return?.();
    await t.check([{ host: "shop.example" }]);
  });

  test("failed and non-HTTP navigations add no host", async () => {
    await start();
    const t = await task();
    await expect(
      t.navigate("https://failed.example", () => {
        throw new Refusal("denied", "canary-error");
      }),
    ).rejects.toMatchObject({ code: "permission_denied" });
    await t.navigate("null");
    await t.check();
  });

  test("a final host fits up to 253 characters without truncating the site identity", async () => {
    await start();
    const t = await task();
    const host = [...Array(3).fill("a".repeat(63)), "b".repeat(61)].join(".");
    await t.navigate(`https://${host}`);
    await t.navigate(`https://${host}b`);
    await t.check([{ host }]);
  });

  for (const [name, label, expected] of [
    ["plain", "Checkout", "Checkout"],
    ["controls and bidi", "  Check\u202eou\u0001t   now  ", "Checkout now"],
    ["long", "Checkout ".padEnd(100, "a"), "Checkout ".padEnd(80, "a")],
    ["literal ellipsis", "Checkout …", "Checkout …"],
    ["masked", `Checkout ${secret}`, undefined],
    ["empty", "   ", undefined],
  ] as const) {
    test(`approved click records only safe reviewed text (${name})`, async () => {
      await start();
      const t = await task(label);
      await t.review();
      await t.check();
      await t.click();
      await t.check(expected ? [{ controlLabel: expected }] : []);
    });
  }

  test.each(["denied", "expired", "failed", "granted", "ordinary"])(
    "Checkout stays generic when %s",
    async (mode) => {
      await start();
      const t = await task();
      if (mode === "granted" || mode === "ordinary") {
        if (mode === "granted") {
          await human.grant_create({
            operation: "purchase",
            resources: [url],
            agentId: c.agentId,
            expiresAt: Date.now() + 60000,
            reusable: true,
          });
        } else {
          const info = await t.page.inspectClick(0, "button");
          t.page.inspectClick = async () => ({ ...info, link: true, submits: false });
        }
        await t.click();
      } else {
        const approval = await t.review(mode === "denied" ? "reject" : "approve_once");
        if (mode === "failed")
          headless.prepareClick = async () => {
            throw new Refusal("denied", "failed");
          };
        const { expiresAt } = await c.approval_status(approval);
        const clock = spyOn(Date, "now");
        try {
          if (mode === "expired") clock.mockReturnValue(expiresAt + 1);
          await expect(t.click()).rejects.toMatchObject({
            code: mode === "expired" ? "approval_required" : "permission_denied",
          });
        } finally {
          clock.mockRestore();
        }
      }
      await t.check();
    },
  );

  test("suggested upload is private to the next owner chooser on that tab", async () => {
    await start();
    const t = await task();
    const { tabId, taskId } = t;
    const other = await c.tab_create({ sessionId: taskId });
    const ask = { tabId, reason: "Attach invoice", suggestedFile: "canary-invoice.pdf" };
    const fileOrigin = "https://billing.example";
    const request = { id: "one", multiple: false, extensions: ["pdf"], fileOrigin };
    const choose = async (receive: typeof t.receive) => {
      const stream = human.events_subscribe({ taskId }, AbortSignal.timeout(3000));
      const first = stream.next();
      await human.status();
      receive({ type: "chooser", request });
      const event = (await first).value;
      await stream.return?.();
      return event;
    };
    await c.handoff_request(ask);
    await human.takeover({ tabId: other.id });
    if (!headless.lastPage) throw Error("Missing second page");
    expect(await choose(headless.lastPage.receive)).not.toHaveProperty("suggestedFile");
    const { generation } = await human.takeover({ tabId });
    await expect(c.handoff_request(ask)).rejects.toMatchObject({ code: "not_owner" });
    expect(await choose(t.receive)).toMatchObject({ fileOrigin, suggestedFile: ask.suggestedFile });
    expect(await choose(t.receive)).not.toHaveProperty("suggestedFile");
    await human.handback({ tabId, generation });
    await c.handoff_request(ask);
    const next = await human.takeover({ tabId });
    await human.handback({ tabId, generation: next.generation });
    await human.takeover({ tabId });
    expect(await choose(t.receive)).not.toHaveProperty("suggestedFile");
    await t.check();
  });

  test("cancelling while queued never delivers a file, and a new selection still works", async () => {
    await start();
    const { tabId, page } = await task();
    const { generation } = await human.takeover({ tabId });
    const send = spyOn(page, "answerFiles");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    page.humanInput = async () => {
      entered.resolve();
      await release.promise;
      return undefined;
    };
    const move = browser.humanInput(tabId, { kind: "move", x: 1, y: 1 }, generation);
    await entered.promise;
    const cancel = new AbortController();
    const pending = browser.answerFiles(
      tabId,
      "old",
      [import.meta.path],
      generation,
      cancel.signal,
    );
    cancel.abort();
    release.resolve();
    await move;
    await expect(pending).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    await browser.answerFiles(tabId, "new", [import.meta.path], generation);
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("only the owner can deliver the confirmed snapshot of a suggested upload", async () => {
    await start();
    const { confirmUpload } = await import("../../apps/desktop/upload");
    const t = await task();
    const tabId = t.tabId;
    const suggestedFile = "canary-survey.txt";
    writeFileSync(join(dir, suggestedFile), "sample");
    await c.handoff_request({ tabId, reason: "Attach survey", suggestedFile });
    const { generation } = await human.takeover({ tabId });
    const request = { id: "survey", multiple: false, extensions: ["txt"], fileOrigin: url };
    t.receive({ type: "chooser", request });
    const approved = await confirmUpload(dir, suggestedFile, url, async () => true);
    if (!approved) throw Error("Expected owner confirmation");
    const answer = { tabId, generation, requestId: request.id, ...approved };
    const send = spyOn(t.page, "answerFiles");
    await expect(c.files_answer(answer)).rejects.toMatchObject({ code: "unauthorized" });
    await expect(
      human.files_answer({ ...answer, generation: generation - 1 }),
    ).rejects.toMatchObject({
      code: "stale_snapshot",
    });
    expect(send).not.toHaveBeenCalled();
    const copies = () =>
      readdirSync(browser.directory).filter((file) => file.startsWith("upload-"));
    send.mockRejectedValueOnce(new Refusal("stale", "Chooser closed"));
    await expect(human.files_answer(answer)).rejects.toMatchObject({ code: "stale_snapshot" });
    expect(copies()).toEqual([]);
    send.mockClear();
    await human.files_answer(answer);
    const staged = send.mock.calls[0]?.[2]?.[0];
    if (!staged) throw Error("Missing staged file");
    expect(staged).toStartWith(browser.directory);
    expect(staged).toEndWith(suggestedFile);
    expect(readFileSync(staged, "utf8")).toBe("sample");
    await t.check();
  });

  test("private fill and owner file choice add no field values or filenames to history", async () => {
    await start();
    const t = await task();
    await t.run({ kind: "fill", ref: "canary-field", value: secret });
    const { generation } = await human.takeover({ tabId: t.tabId });
    const id = crypto.randomUUID();
    t.receive({ type: "chooser", request: { id, multiple: false, extensions: [".pdf"] } });
    const paths = [join(dir, "canary-invoice.pdf")];
    const answer = spyOn(t.page, "answerFiles");
    await human.files_answer({ tabId: t.tabId, requestId: id, generation, paths });
    expect(answer.mock.calls[0]?.[2]).toEqual(paths);
    await t.check();
  });

  for (const kind of ["goto", "click"]) {
    test.each(["takeover", "generation change"])(
      `late ${kind} after %s stays generic`,
      async (mode) => {
        await start();
        const t = await task();
        const change = () =>
          browser.transfer(t.tabId, mode === "takeover" ? "human" : { id: c.agentId });
        if (kind === "goto") await t.navigate("https://shop.example", change);
        else {
          await t.review();
          const activate = t.page.activate;
          t.page.activate = async (...args) => {
            const result = await activate(...args);
            change();
            return result;
          };
          await t.click();
        }
        expect((await c.control_status({ tabId: t.tabId })).generation).toBeGreaterThan(0);
        const events = await human.events_list({ taskId: t.taskId });
        expect(events.some((e) => e.actionOrigin || e.consequence)).toBeFalse();
        await t.check();
      },
    );
  }

  test("interleaved reviews and destinations stay with their own task and tab", async () => {
    await start();
    const a = await task();
    const b = await task("Book visit");
    await a.navigate("https://shop.example");
    await b.navigate("https://clinic.example");
    await a.review();
    await b.review();
    await b.click();
    await a.click();
    await a.check([{ host: "shop.example" }, { controlLabel: "Checkout" }]);
    await b.check([{ host: "clinic.example" }, { controlLabel: "Book visit" }]);
  });

  test("only the owner can list and subscribe to either agent's events", async () => {
    await start();
    const other = await connect({ socketPath: join(dir, "browzer.sock"), name: "other" });
    try {
      for (const client of [c, other]) {
        const { id: taskId } = await client.session_create();
        const denied = { code: "unauthorized" };
        await expect(c.events_list({ taskId })).rejects.toMatchObject(denied);
        await expect(c.events_subscribe({ taskId }).next()).rejects.toMatchObject(denied);
        const stream = human.events_subscribe({ taskId });
        const next = stream.next();
        await human.status();
        await client.task_progress({ taskId, message: "Checking delivery" });
        expect((await next).value).toMatchObject({ taskId, operation: "task_progress" });
        expect((await human.events_list({ taskId })).at(-1)?.message).toBe("Checking delivery");
        await stream.return?.();
      }
    } finally {
      await other.close();
    }
  });
});

describe("submit service", () => {
  async function field() {
    await start();
    const { id: sessionId } = await c.session_create({ ...hosted, localOrigins: [url] });
    const { id: tabId } = await c.tab_create({ sessionId });
    const submit = (generation = 0) =>
      c.action_run({ tabId, generation, action: { kind: "submit", ref: "book" } });
    return { sessionId, tabId, submit };
  }

  test("refuses the wrong generation and refuses the agent during takeover", async () => {
    const { tabId, submit } = await field();
    await expect(submit(1)).rejects.toMatchObject({ code: "stale_snapshot" });
    const { generation } = await human.takeover({ tabId });
    await expect(submit(generation)).rejects.toMatchObject({ code: "not_owner" });
    const back = await human.handback({ tabId, generation });
    await expect(submit(back.generation)).rejects.toMatchObject({ code: "stale_snapshot" });
    expect(desktop.clicks).toBe(0);
  });

  for (const available of [true, false]) {
    test(`a purchase approval covers one submit attempt when available=${available}`, async () => {
      const { submit, sessionId } = await field();
      await expect(submit()).rejects.toMatchObject({ code: "approval_required" });
      const approval = await c.approval_request({ sessionId });
      const [pending] = await human.approvals_list();
      expect(pending?.review).toMatchObject({
        operation: "purchase",
        request: { action: { kind: "submit", ref: "book" } },
      });
      await human.approval_decide({ ...approval, decision: "approve_once" });
      if (available) expect(await submit()).toBeNull();
      else {
        desktop.prepareClick = async () => {
          throw new Refusal("denied", "Target unavailable");
        };
        await expect(submit()).rejects.toMatchObject({ code: "permission_denied" });
      }
      expect((await c.approval_status(approval)).status).toBe("consumed");
      await expect(submit()).rejects.toMatchObject({ code: "approval_required" });
      expect(await c.approval_request({ sessionId })).not.toEqual(approval);
      expect(desktop.clicks).toBe(available ? 1 : 0);
    });
  }
});

async function restart() {
  const socketPath = service.socketPath;
  await c.close();
  await human.close();
  await service.close();
  const options = { socketPath, controlToken: crypto.randomUUID() };
  service = await startService(options);
  human = await connect({ ...options, name: "desktop" });
  c = await connect({ socketPath, name: "agent" });
}

describe("pending verification", () => {
  const otherSite = "http://127.0.0.1:9001";
  const blocked = {
    code: "pending_verification",
    message: `An earlier purchase on ${url} may or may not have gone through. The owner must check it before this can be tried again. Do not retry; tell your user.`,
  };
  const review = { code: "approval_required" };
  async function shop(client = c, site = url) {
    const { id: sessionId } = await client.session_create({ localOrigins: [site] });
    const { id: tabId } = await client.tab_create({ sessionId });
    if (!headless.lastPage) throw Error("Missing page");
    const { page } = headless.lastPage;
    const facts = await page.inspectClick(0, "book");
    page.inspectClick = async (_, ref) => ({
      ...facts,
      site,
      url: site,
      destination: site,
      link: ref === "link",
      nameConsequence: ref === "send" ? "send" : "purchase",
    });
    const run = (action: Action) => client.action_run({ tabId, generation: 0, action });
    const buy = () => run({ kind: "click", ref: "buy" });
    return { run, buy, sessionId };
  }

  async function uncertain() {
    const { sessionId, click } = await booking();
    desktop.loseOnClick = true;
    await expect(click()).rejects.toMatchObject({ code: "outcome_unknown" });
    const records = (await human.status()).verifications;
    expect(records).toMatchObject([
      {
        id: expect.any(String),
        taskId: sessionId,
        agentId: c.agentId,
        site: url,
        operation: "purchase",
        description: "Book visit",
        at: expect.any(Number),
      },
    ]);
    if (!records?.[0]) throw Error("Missing verification");
    return records[0];
  }

  test("only the same site and class are blocked, across agents and grants", async () => {
    await uncertain();
    const { buy, run } = await shop();
    await expect(buy()).rejects.toMatchObject(blocked);
    expect((await c.status()).verifications).toBeUndefined();
    const other = await connect({ socketPath: service.socketPath, name: "second" });
    try {
      const second = await shop(other);
      expect((await other.status()).verifications).toBeUndefined();
      await expect(second.buy()).rejects.toMatchObject(blocked);
      await human.grant_create({
        operation: "purchase",
        agentId: other.agentId,
        resources: [url],
        expiresAt: Date.now() + 60000,
        reusable: false,
      });
      await expect(second.buy()).rejects.toMatchObject(blocked);
      expect(await human.grants_list()).toHaveLength(1);
      expect(await human.approvals_list()).toEqual([]);
      expect(headless.clicks).toBe(0);
      await run({ kind: "goto", url: `${url}/history` });
      expect(await run({ kind: "text" })).toBe("Visit");
      await run({ kind: "click", ref: "link" });
      expect(headless.clicks).toBe(1);
      await expect(run({ kind: "click", ref: "send" })).rejects.toMatchObject(review);
      await expect((await shop(c, otherSite)).buy()).rejects.toMatchObject(review);
      expect((await human.approvals_list()).map((a) => a.review.operation)).toEqual([
        "send",
        "purchase",
      ]);
    } finally {
      await other.close();
    }
  });

  test.each(["happened", "did_not_happen", "dismiss"] as const)(
    "only the owner can resolve after restart (%s)",
    async (resolution) => {
      const record = await uncertain();
      await restart();
      const { buy } = await shop();
      expect((await human.status()).verifications).toEqual([record]);
      const input = { id: record.id, resolution };
      await expect(c.verification_resolve(input)).rejects.toMatchObject({ code: "unauthorized" });
      await expect(buy()).rejects.toMatchObject(blocked);
      await expect(
        human.verification_resolve({ ...input, id: crypto.randomUUID() }),
      ).rejects.toMatchObject({ code: "invalid_request" });
      await human.verification_resolve(input);
      await expect(human.verification_resolve(input)).rejects.toMatchObject({
        code: "invalid_request",
      });
      expect((await human.status()).verifications).toEqual([]);
      const history = await human.events_list({ taskId: record.taskId });
      expect(history.at(-1)).toMatchObject({
        operation: "verification_resolve",
        actionId: record.id,
        message: {
          happened: "The owner confirmed it went through.",
          did_not_happen: "The owner confirmed it did not go through.",
          dismiss: "The owner dismissed verification.",
        }[resolution],
      });
      await expect(buy()).rejects.toMatchObject(review);
      await restart();
      expect((await human.status()).verifications).toEqual([]);
    },
  );

  test("a purchase from a blank popup uses its web destination, never its private path", async () => {
    await start();
    const { buy, sessionId } = await shop();
    const page = headless.lastPage?.page;
    if (!page) throw Error("Missing page");
    const facts = await page.inspectClick(0, "buy");
    page.inspectClick = async () => ({
      ...facts,
      site: "null",
      url: "about:blank",
      destination: `${url}/private`,
    });
    await expect(buy()).rejects.toMatchObject(review);
    await human.approval_decide({
      ...(await c.approval_request({ sessionId })),
      decision: "approve_once",
    });
    headless.loseOnClick = true;
    await expect(buy()).rejects.toMatchObject({ code: "outcome_unknown" });
    expect((await human.status()).verifications).toMatchObject([{ site: url }]);
    await expect((await shop()).buy()).rejects.toMatchObject(blocked);
  });

  test("emergency stop wins and resuming retains the block", async () => {
    await uncertain();
    const { buy } = await shop();
    await human.emergency_stop();
    await expect(buy()).rejects.toMatchObject({ code: "emergency_stopped" });
    await human.emergency_resume();
    await expect((await shop()).buy()).rejects.toMatchObject(blocked);
  });

  test("a granted click rechecks before dispatch when another result is lost during preparation", async () => {
    const { click } = await booking();
    const { buy } = await shop();
    await human.grant_create({
      operation: "purchase",
      agentId: c.agentId,
      resources: [url],
      expiresAt: Date.now() + 60000,
      reusable: true,
    });
    headless.prepareClick = async () => {
      desktop.loseOnClick = true;
      await expect(click()).rejects.toMatchObject({ code: "outcome_unknown" });
    };
    await expect(buy()).rejects.toMatchObject(blocked);
    expect(headless.clicks).toBe(0);
  });

  test("a failed durable write stops a purchase before the driver can press", async () => {
    const { click } = await booking();
    using db = new Database(join(dir, "browzer.sqlite"));
    db.run(
      "CREATE TRIGGER skip_stage BEFORE UPDATE OF verification ON actions WHEN NEW.verification IS NOT NULL BEGIN SELECT RAISE(IGNORE); END",
    );
    await expect(click()).rejects.toMatchObject({ code: "action_failed" });
    expect(desktop.clicks).toBe(0);
    expect((await human.status()).verifications).toEqual([]);
  });

  test("a confirmed purchase creates no verification, including after restart", async () => {
    const { click } = await booking();
    await click();
    expect(desktop.clicks).toBe(1);
    expect((await human.status()).verifications).toEqual([]);
    using db = new Database(join(dir, "browzer.sqlite"), { readonly: true });
    expect(db.query("SELECT id FROM actions WHERE verification IS NOT NULL").all()).toEqual([]);
    await restart();
    expect((await human.status()).verifications).toEqual([]);
    await expect((await shop()).buy()).rejects.toMatchObject(review);
  });
});

describe("emergency stop", () => {
  const stopped = {
    code: "emergency_stopped",
    message:
      "The owner has stopped all agents. Work resumes when the owner allows it. Stop retrying and tell your user.",
  };

  async function work() {
    const { id: sessionId } = await c.session_create({ objective: "Check visit times" });
    const { id: tabId } = await c.tab_create({ sessionId });
    const page = { tabId, generation: 0 };
    expect(await c.action_run({ ...page, action: { kind: "text" } })).toBe("Visit");
    return { sessionId, page };
  }

  test("only the owner can stop or resume, including after reconnect and restart", async () => {
    await start();
    const unauthorized = { code: "unauthorized" };
    await expect(c.emergency_stop()).rejects.toMatchObject(unauthorized);
    expect((await c.status()).emergencyStopped).toBeFalse();
    const { sessionId, page } = await work();
    const { tabId } = page;
    const taskId = sessionId;
    await human.emergency_stop();
    expect(await human.tasks_list()).toMatchObject([{ id: taskId, state: "cancelled" }]);
    await expect(c.emergency_resume()).rejects.toMatchObject(unauthorized);
    for (const request of [
      () => c.session_create(),
      () => c.session_create(hosted),
      () => c.session_resume({ sessionId }),
      () => c.tab_create({ sessionId }),
      () => c.action_run({ ...page, action: { kind: "snapshot" } }),
      () => c.download_export({ ...page, downloadId: crypto.randomUUID() }),
      () => c.handoff_request({ tabId, reason: "Choose a time" }),
      () => c.task_progress({ taskId, message: "Checking" }),
      () => c.task_complete({ taskId }),
    ])
      await expect(request()).rejects.toMatchObject(stopped);
    await expect(c.session_pause({ sessionId })).rejects.toMatchObject({
      code: "session_not_found",
    });
    await expect(c.approval_request({ sessionId })).rejects.toMatchObject({
      code: "session_not_found",
    });
    await expect(c.tab_close({ tabId: "" })).rejects.toMatchObject({ code: "invalid_request" });
    expect(await c.tab_close({ tabId })).toBeNull();
    expect(await c.session_close({ sessionId })).toBeNull();
    expect(await c.stop_task({ taskId })).toBeNull();
    expect(await c.stop_all()).toBeNull();
    const id = c.agentId;
    c = await c.reconnect();
    expect(c.agentId).toBe(id);
    expect((await c.status()).emergencyStopped).toBeTrue();
    await expect(c.emergency_resume()).rejects.toMatchObject(unauthorized);
    await expect(c.session_create()).rejects.toMatchObject(stopped);
    await restart();
    expect((await c.status()).emergencyStopped).toBeTrue();
    await expect(c.session_create()).rejects.toMatchObject(stopped);
    await human.emergency_resume();
    expect((await c.status()).emergencyStopped).toBeFalse();
    expect(await c.session_list()).toEqual([]);
    expect(await human.tasks_list()).toMatchObject([{ id: taskId, state: "cancelled" }]);
    await expect(c.session_close({ sessionId })).rejects.toMatchObject({
      code: "session_not_found",
    });
    await work();
    await restart();
    expect((await c.status()).emergencyStopped).toBeFalse();
    await work();
  });

  test("the stop is durable and blocks work before the first session finishes closing", async () => {
    await start();
    await work();
    const close = browser.close.bind(browser);
    const closing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    browser.close = () => {
      closing.resolve();
      return Promise.all([close(), release.promise]).then(() => {});
    };
    const stop = human.emergency_stop();
    await closing.promise;
    try {
      using db = new Database(join(dir, "browzer.sqlite"), { readonly: true });
      expect(db.query("SELECT value FROM settings WHERE key='emergencyStopped'").get()).toEqual({
        value: "true",
      });
      await expect(c.session_create()).rejects.toMatchObject(stopped);
    } finally {
      release.resolve();
      await stop;
    }
  });

  test("a failed setting write never lets work proceed or prevents immediate cancellation", async () => {
    await start();
    await work();
    using db = new Database(join(dir, "browzer.sqlite"));
    db.run(
      "CREATE TRIGGER no_stop BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT, 'busy'); END",
    );
    await expect(human.emergency_stop()).rejects.toMatchObject({ code: "action_failed" });
    expect(await c.session_list()).toEqual([]);
    await expect(c.session_create()).rejects.toMatchObject(stopped);
    db.run("DROP TRIGGER no_stop");
    await human.emergency_stop();
    db.run(
      "CREATE TRIGGER no_resume BEFORE UPDATE ON settings BEGIN SELECT RAISE(ABORT, 'busy'); END",
    );
    await expect(human.emergency_resume()).rejects.toMatchObject({ code: "action_failed" });
    await expect(c.session_create()).rejects.toMatchObject(stopped);
    db.run("DROP TRIGGER no_resume");
    await human.emergency_resume();
    await work();
  });

  test("startup finishes an interrupted stop and retains uncertainty after dispatch", async () => {
    await start();
    await human.emergency_stop();
    // Reconstruct the durable records just after the setting was saved, before cancellation.
    const db = openStore(join(dir, "browzer.sqlite"));
    try {
      for (const id of ["reading", "booking"])
        db.tasks.create({ id, state: "running", agent: { id: c.agentId } });
      db.actions.create({
        id: "book",
        taskId: "booking",
        consequential: true,
        request: { tabId: "visit", generation: 0, action: { kind: "click", ref: "book" } },
      });
      expect(db.actions.dispatch("book")).toBeTrue();
    } finally {
      db.close();
    }
    await restart();
    expect(await c.session_list()).toEqual([]);
    await expect(c.session_create()).rejects.toMatchObject(stopped);
    expect(await human.tasks_list()).toMatchObject([
      { id: "reading", state: "cancelled" },
      { id: "booking", state: "outcome_unknown" },
    ]);
  });

  test("an approved click stopped after dispatch stays unknown even on a late reply", async () => {
    const { sessionId, click, status } = await booking();
    const page = desktop.lastPage?.page;
    if (!page) throw Error("Missing booking page");
    const dispatched = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    page.activate = async (_, _ref, _expected, before) => {
      before?.();
      dispatched.resolve();
      await reply.promise;
      return null;
    };
    const result = click().catch((error) => error.code);
    await dispatched.promise;
    try {
      await human.emergency_stop();
      expect(await status()).toBe("consumed");
    } finally {
      reply.resolve();
    }
    expect(await result).toBe("outcome_unknown");
    expect(await human.tasks_list()).toMatchObject([{ id: sessionId, state: "outcome_unknown" }]);
    expect((await human.events_list({ taskId: sessionId })).at(-1)?.outcome).toBe(
      "outcome_unknown",
    );
    await restart();
    expect((await human.tasks_list())[0]?.state).toBe("outcome_unknown");
    const db = openStore(join(dir, "browzer.sqlite"));
    try {
      expect(db.actions.list().at(-1)?.outcome).toMatchObject({ code: "outcome_unknown" });
    } finally {
      db.close();
    }
  });

  test("the owner can always stop even at the subscription limit", async () => {
    await start();
    const subscriptions = Array.from({ length: 64 }, () => human.events_subscribe());
    const pending = subscriptions.map((s) => s.next().catch(() => {}));
    await expect(human.status()).rejects.toMatchObject({ code: "busy" });
    await human.emergency_stop();
    expect((await c.status()).emergencyStopped).toBeTrue();
    await human.close();
    await Promise.all(pending);
  });
});

describe("observed actions", () => {
  const view = {
    url,
    id: "new-snapshot-id",
    title: "Private confirmation",
    text: "Booked",
    truncated: false,
    elements: [{ ref: "new", tag: "button", label: "Details", testId: null }],
  };
  async function prepare() {
    const { id: sessionId } = await c.session_create({ localOrigins: [url] });
    const { id: tabId } = await c.tab_create({ sessionId });
    if (!headless.lastPage) throw Error("No page");
    const { page, receive } = headless.lastPage;
    const inspect = page.inspectClick;
    page.inspectClick = async (...args) => ({ ...(await inspect(...args)), nameMasked: false });
    const reads = mock(async () => view);
    page.execute = async (_, action) => {
      if (action.kind === "snapshot") return reads();
      if (action.kind === "goto") receive({ type: "navigation", origin: url });
      if (action.kind === "text") return "done";
    };
    const tab = { tabId, generation: 0 };
    const run = (action: Action, signal?: AbortSignal) =>
      c.action_run({ ...tab, action, observe: "snapshot" }, signal);
    const action = { kind: "click", ref: "book" } as const;
    async function approve() {
      await expect(c.action_run({ ...tab, action })).rejects.toMatchObject({
        code: "approval_required",
      });
      const approval = await c.approval_request({ sessionId });
      await human.approval_decide({ ...approval, decision: "approve_once" });
      return approval;
    }
    return { tab, sessionId, run, action, page, reads, approve };
  }
  const withheld = (observationError: ErrorCode) => ({
    actionResult: null,
    observation: null,
    observationError,
  });

  test("snapshot ids and content stay out of requests, approvals and events", async () => {
    await start();
    const { tab, action, approve } = await prepare();
    const since = "private-snapshot-id";
    const read = await c.action_run({ ...tab, action: { kind: "snapshot", since } });
    expect(read).toEqual(view);
    await approve();
    expect(await c.action_run({ ...tab, action, observe: "snapshot", since })).toEqual({
      actionResult: null,
      observation: view,
    });
    using db = new Database(join(dir, "browzer.sqlite"), { readonly: true });
    for (const table of ["actions", "approvals", "events"])
      expect(JSON.stringify(db.query(`SELECT * FROM ${table}`).all())).not.toMatch(
        /since|private-snapshot-id|new-snapshot-id|Private confirmation|Booked/,
      );
  });

  test("navigation, fill and approved click keep one sanitized action each", async () => {
    await start();
    const { tab, sessionId, run, action, reads, approve } = await prepare();
    await expect(run({ kind: "text" })).rejects.toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("not reads"),
    });
    const success = { actionResult: null, observation: view };
    expect(await run({ kind: "goto", url: `${url}/private?q=secret` })).toEqual(success);
    expect(await run({ kind: "fill", ref: "new", value: "secret" })).toEqual(success);
    const approval = await approve();
    expect(await run(action)).toEqual(success);
    expect(reads).toHaveBeenCalledTimes(3);
    expect((await c.approval_status(approval)).status).toBe("consumed");
    const events = await human.events_list({ taskId: sessionId });
    expect(events.filter((e) => e.outcome === "completed").map((e) => e.kind)).toEqual([
      "goto",
      "fill",
      "click",
    ]);
    expect(events.find((e) => e.kind === "click" && e.outcome === "completed")?.controlLabel).toBe(
      "Book visit",
    );
    using db = new Database(join(dir, "browzer.sqlite"), { readonly: true });
    const rows = db
      .query<{ request: string }, []>("SELECT request FROM actions ORDER BY rowid")
      .all();
    expect(rows.map((r) => JSON.parse(r.request))).toEqual([
      { ...tab, action: { kind: "goto", url } },
      { ...tab, action: { kind: "fill", ref: "new", value: "" } },
      { ...tab, action },
      { ...tab, action },
    ]);
    for (const table of ["actions", "events", "approvals"])
      expect(JSON.stringify(db.query(`SELECT * FROM ${table}`).all())).not.toMatch(
        /observe|Private confirmation|secret/,
      );
  });

  test("a busy connection can see durable completion while the same tab queues behind the read", async () => {
    await start();
    const { tab, sessionId, run, action, reads, approve } = await prepare();
    await approve();
    const blocked = Promise.withResolvers<typeof view>();
    reads.mockReturnValueOnce(blocked.promise);
    const clicked = run(action);
    await until(() => reads.mock.calls.length === 1);
    const queued = c.action_run({ ...tab, action: { kind: "text" } });
    try {
      const events = await human.events_list({ taskId: sessionId });
      expect(events.filter((e) => e.outcome === "completed")).toHaveLength(1);
      using db = new Database(join(dir, "browzer.sqlite"), { readonly: true });
      expect(
        db
          .query(
            "SELECT outcome,verification FROM actions WHERE consequential=1 ORDER BY rowid DESC LIMIT 1",
          )
          .get(),
      ).toEqual({ outcome: '"completed"', verification: null });
      expect((await c.session_status({ sessionId })).task.state).toBe("running");
      blocked.reject(new Refusal("stale", "private driver detail"));
      expect(await clicked).toEqual(withheld("stale_snapshot"));
      expect(await queued).toBe("done");
      expect(headless.clicks).toBe(1);
      expect((await human.status()).verifications).toEqual([]);
    } finally {
      blocked.resolve(view);
    }
  });

  for (const [reason, code] of [
    ["takeover", "not_owner"],
    ["generation", "not_owner"],
    ["sibling", "session_paused"],
    ["pause", "session_paused"],
    ["emergency", "emergency_stopped"],
    ["stop", "cancelled"],
    ["abort", "cancelled"],
    ["timeout", "timeout"],
    ["engine", "cancelled"],
  ] as const) {
    test(`withholds the snapshot on ${reason}, retaining the completed action`, async () => {
      await start();
      const { tab, sessionId, run, action, reads, approve } = await prepare();
      await approve();
      const stalled = Promise.withResolvers<typeof view>();
      reads.mockReturnValueOnce(stalled.promise);
      const controller = new AbortController();
      const timers = spyOn(globalThis, "setTimeout");
      try {
        const clicked = run(action, controller.signal);
        await until(() => reads.mock.calls.length === 1);
        const expiry = timers.mock.calls.find(([, ms]) => ms === 10000)?.[0];
        expect(timers).toHaveBeenCalledWith(expect.any(Function), 45000);
        if (reason === "timeout") {
          if (typeof expiry !== "function") throw Error("Missing original service deadline");
          expiry();
        }
        if (reason === "abort") controller.abort();
        if (reason === "takeover") await human.takeover({ tabId: tab.tabId });
        if (reason === "generation") browser.transfer(tab.tabId, { id: c.agentId });
        if (reason === "sibling")
          await human.takeover({ tabId: (await c.tab_create({ sessionId })).id });
        if (reason === "pause") await c.session_pause({ sessionId });
        if (reason === "emergency") await human.emergency_stop();
        if (reason === "stop") await c.stop_task({ taskId: sessionId });
        if (reason === "engine") headless.disconnect();
        await c.status();
        stalled.resolve(view);
        expect(await clicked).toEqual(withheld(code));
        expect(headless.clicks).toBe(1);
        const events = await human.events_list({ taskId: sessionId });
        expect(events.filter((e) => e.outcome === "completed")).toHaveLength(1);
        expect((await human.status()).verifications).toEqual([]);
      } finally {
        timers.mockRestore();
        stalled.resolve(view);
      }
    });
  }

  for (const reason of ["takeover", "cancel"]) {
    test(`${reason} during cleanup withholds a completed observation`, async () => {
      await start();
      const { tab, run, action, page, reads, approve } = await prepare();
      await approve();
      const controller = new AbortController();
      const inspect = page.inspectClick;
      page.inspectClick = async (...args) => {
        args[2]?.defer(async () => {
          if (reason === "takeover") browser.transfer(tab.tabId, "human");
          else {
            controller.abort();
            await c.status();
          }
        });
        return inspect(...args);
      };
      expect(await run(action, controller.signal)).toEqual(
        withheld(reason === "takeover" ? "not_owner" : "cancelled"),
      );
      expect(reads).toHaveBeenCalledTimes(1);
    });
  }

  for (const timing of ["before", "during"] as const) {
    test(`a purchase becomes pending verification ${timing} observation`, async () => {
      const other = await booking();
      const { run, action, page, reads, approve } = await prepare();
      await approve();
      const lose = async () => {
        desktop.loseOnClick = true;
        await expect(other.click()).rejects.toMatchObject({ code: "outcome_unknown" });
      };
      if (timing === "before") {
        const activate = page.activate;
        page.activate = async (...args) => {
          const result = await activate(...args);
          await lose();
          return result;
        };
      } else
        reads.mockImplementationOnce(async () => {
          await lose();
          return view;
        });
      expect(await run(action)).toEqual(withheld("pending_verification"));
      expect(reads).toHaveBeenCalledTimes(timing === "before" ? 0 : 1);
      expect(headless.clicks).toBe(1);
      await expect(run(action)).rejects.toMatchObject({ code: "pending_verification" });
      expect(headless.clicks).toBe(1);
    });
  }
});

test("MCP publishes observe and reports a completed action separately from its read", async () => {
  await start();
  const client = new Mcp(
    { name: "forms", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cli, "mcp"],
        env: { BROWZER_SOCKET: service.socketPath },
      }),
    );
    const tool = (await client.listTools()).tools.find((t) => t.name === "action_run");
    expect(tool?.inputSchema.properties?.observe).toMatchObject({ const: "snapshot" });
    expect(tool?.description).toMatch(
      /observe.*fresh refs.*navigation, scroll, click or submit.*waits up to 3 seconds.*wait with text/,
    );
    expect(tool?.description).toContain("retry only the snapshot");
    expect(JSON.stringify(tool?.outputSchema)).toContain("observationError");
    const create = async (name: string, args: object) => {
      const response = await client.callTool({ name, arguments: { ...args } });
      return (response.structuredContent as { result: { id: string } }).result.id;
    };
    const sessionId = await create("session_create", hosted);
    const tabId = await create("tab_create", { sessionId });
    const run = (action: Action) =>
      client.callTool({
        name: "action_run",
        arguments: {
          tabId,
          generation: 0,
          action,
          observe: "snapshot",
        },
      });
    expect((await run({ kind: "wait", ms: 1 })).structuredContent).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("not reads"),
    });
    const action = { kind: "fill", ref: "field", value: "boots" } as const;
    expect((await run(action)).structuredContent).toMatchObject({
      result: { actionResult: null, observation: { title: "Visit" } },
      truncated: false,
    });
    const page = desktop.lastPage?.page;
    if (!page) throw Error("Missing hosted page");
    const execute = page.execute;
    page.execute = async (...args) => {
      if (args[1].kind === "snapshot") throw Error("private");
      return execute(...args);
    };
    const response = await run(action);
    expect(response.isError).toBeFalsy();
    expect(response.structuredContent).toEqual({
      result: { actionResult: null, observation: null, observationError: "action_failed" },
    });
  } finally {
    await client.close();
  }
});

describe("idle sessions", () => {
  const minute = 60000;
  let now = 0;
  const idleNow = () => now;
  const setup = (tasks = 1) =>
    start(true, false, 60000, { idleNow, limits: { tasks }, sampleLoad: () => 0 });
  const busy = () =>
    expect(c.session_create()).rejects.toMatchObject({
      code: "busy",
      capacity: { resource: "sessions", limit: 1 },
    });
  const last = async (taskId: string) => (await human.events_list({ taskId })).at(-1);

  test("only the longest idle eligible session makes room, with private feedback", async () => {
    await setup(3);
    const first = await c.session_create();
    now += minute;
    const { id: sessionId } = await c.session_create();
    const { id: tabId } = await c.tab_create({ sessionId });
    now += minute;
    const third = await c.session_create(hosted);
    now += minute;
    await c.session_status({ sessionId: first.id });
    now += 15 * minute;
    await human.tab_list({ sessionId });
    const other = await connect({ socketPath: service.socketPath, name: "other" });
    try {
      await other.session_create();
      await expect(other.session_status({ sessionId })).rejects.toThrow("session_not_found");
      await expect(other.control_status({ tabId })).rejects.toThrow("tab_not_found");
    } finally {
      await other.close();
    }
    expect((await c.session_list()).map((s) => s.id)).toEqual([first.id, third.id]);
    const message =
      "This session was closed after being idle. Private browsing data was discarded. Do not retry this call. Start a new session.";
    const missing = { code: "session_not_found", message };
    await expect(c.session_status({ sessionId })).rejects.toMatchObject(missing);
    const gone = { code: "tab_not_found", message };
    await expect(c.control_status({ tabId })).rejects.toMatchObject(gone);
    c = await c.reconnect();
    await expect(c.session_status({ sessionId })).rejects.toThrow("session_not_found");
    expect(await last(sessionId)).toMatchObject({
      state: "cancelled",
      message: "Closed after being idle to make room for another agent.",
    });
  });

  test("14 minutes is too early and both reads and sibling tab requests restart the clock", async () => {
    await setup();
    const { id: sessionId } = await c.session_create();
    const { id: tabId } = await c.tab_create({ sessionId });
    await c.tab_create({ sessionId });
    for (const read of [
      () => c.session_status({ sessionId }),
      () => c.tab_list({ sessionId }),
      () => c.control_status({ tabId }),
    ]) {
      now += 14 * minute;
      await busy();
      await read();
    }
    now += 14 * minute;
    await busy();
    now += minute;
    const invalid = { localOrigins: ["https://example.org"] };
    await expect(c.session_create(invalid)).rejects.toThrow("invalid_request");
    expect(await c.session_list()).toHaveLength(1);
    await c.session_create({ localOrigins: [url] });
  });

  test("free capacity leaves sessions alone until six hours, even across session_list", async () => {
    await setup(3);
    const first = await c.session_create({ mode: "shared" });
    now += 360 * minute - 1;
    const other = await c.session_create();
    await service.sweepIdle();
    expect(await c.session_list()).toHaveLength(2);
    now++;
    await service.sweepIdle();
    expect(await c.session_list()).toMatchObject([{ id: other.id }]);
    await expect(c.session_status({ sessionId: first.id })).rejects.toMatchObject({
      message:
        "This session was closed after being idle. Do not retry this call. Start a new session.",
    });
    expect(await last(first.id)).toMatchObject({
      state: "cancelled",
      message: "Closed after being idle.",
    });
  });

  test("owner sign-in stays open even after the owner hands back the tab", async () => {
    await setup();
    const identityId = await savedProfile();
    const { tab } = await human.identity_open({ identityId, url, localOrigins: [url] });
    await human.handback({ tabId: tab.id, generation: tab.ownership.generation });
    now += 360 * minute;
    await service.sweepIdle();
    await busy();
  });

  test("failure during idle cleanup returns busy and frees the admission reservation", async () => {
    await setup();
    await c.session_create();
    const close = browser.close.bind(browser);
    spyOn(browser, "close").mockImplementationOnce(async () => {
      await close();
      throw Error("cleanup failed");
    });
    now += 15 * minute;
    await busy();
    await c.session_create();
    now += 15 * minute;
    await c.session_create();
  });

  test("disconnect grace keeps a paused session and emergency stop retains its own reason", async () => {
    await setup();
    const { id: sessionId } = await c.session_create();
    now += 360 * minute;
    await c.close();
    await service.sweepIdle();
    await expect(human.session_create()).rejects.toMatchObject({ code: "busy" });
    const { socketPath } = service;
    c = await connect({ socketPath, name: "agent", resumeToken: c.resumeToken });
    expect(await c.session_status({ sessionId })).toMatchObject({ task: { state: "paused" } });
    now += 360 * minute;
    await human.emergency_stop();
    await service.sweepIdle();
    await expect(c.session_create()).rejects.toMatchObject({ code: "emergency_stopped" });
    expect(await last(sessionId)).toMatchObject({ state: "cancelled" });
    expect(await last(sessionId)).not.toHaveProperty("message");
  });

  test("an action and a download remain protected until each finishes", async () => {
    const { tabId, approve, send } = await sample("invoice.pdf", true, idleNow);
    headless.read = async () => {
      now += 360 * minute;
      await service.sweepIdle();
      return "Done";
    };
    const action = { kind: "text" } as const;
    expect(await c.action_run({ tabId, generation: 0, action })).toBe("Done");
    const approvalId = await approve();
    const original = downloads.publish;
    const publish = spyOn(downloads, "publish").mockImplementationOnce(async (...args) => {
      now += 360 * minute;
      await service.sweepIdle();
      return original(...args);
    });
    try {
      expect((await send(approvalId)).bytes).toBe(8);
    } finally {
      publish.mockRestore();
    }
    await c.approval_status({ approvalId });
    await service.sweepIdle();
    expect(await c.session_list()).toHaveLength(1);
    now += 360 * minute;
    await service.sweepIdle();
    await expect(c.approval_status({ approvalId })).rejects.toThrow("closed after being idle");
  });

  test.each(["pause", "takeover", "watch", "site", "pending", "approved"])(
    "protects %s under pressure and at the ceiling",
    async (kind) => {
      await setup();
      const { id: sessionId } = await c.session_create(
        kind === "site" ? { mode: "shared" } : { localOrigins: [url] },
      );
      await c.tab_create({ sessionId });
      const { id: tabId } = await c.tab_create({ sessionId });
      if (kind === "pause") await human.session_pause({ sessionId });
      else if (kind === "takeover") await human.takeover({ tabId });
      else if (kind === "watch") await human.preview_subscribe({ tabId });
      else {
        const action: Action =
          kind === "site"
            ? { kind: "goto", url: "https://1.1.1.1/" }
            : { kind: "click", ref: "book" };
        await expect(c.action_run({ tabId, generation: 0, action })).rejects.toMatchObject({
          code: "approval_required",
        });
        if (kind === "approved")
          await human.approval_decide({
            ...(await c.approval_request({ sessionId })),
            decision: "approve_once",
          });
      }
      now += 360 * minute;
      await service.sweepIdle();
      await busy();
      expect(await c.session_list()).toMatchObject([{ id: sessionId }]);
    },
  );
});
