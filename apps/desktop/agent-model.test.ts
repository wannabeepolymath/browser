import { expect, spyOn, test } from "bun:test";
import { homedir } from "node:os";
import { BrowzerError, type Client } from "@browzer/sdk";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as model from "./agent-model";
import { activation, activity, group, labels, pending, point, reviewText } from "./agent-model";
import {
  action,
  agentAction,
  promptDelay,
  remote,
  takeoverReady,
  takeoverTarget,
  verificationTarget,
} from "./contract";
import { Control, Preview } from "./control";
import { resolve } from "./model";

for (const status of ["connected", "external", "starting", "disconnected"]) {
  test(`emergency stop while ${status}`, async () => {
    const calls: string[] = [];
    const control = new Control("", () => {}, "/unused");
    const client = {
      emergency_stop: async () => calls.push("persistent"),
      emergency_resume: async () => calls.push("resume"),
      stop_all: async () => calls.push("once"),
    };
    Object.assign(control, { status, client, refresh: () => {} });
    await control.stopAll();
    expect(calls).toEqual(
      status === "connected" ? ["persistent"] : status === "external" ? ["once"] : [],
    );
    expect(await control.act(["emergency_resume"])).toBe(status === "connected");
    expect(calls.includes("resume")).toBe(status === "connected");
    expect((await centreHtml(control)).includes("Stop all agents")).toBe(status === "connected");
    if (status === "connected") {
      Object.assign(client, {
        emergency_stop: async () => {
          throw Error();
        },
      });
      await expect(control.stopAll()).rejects.toThrow("Could not stop all agents");
    }
  });
}

test("restart checks keep admission held until cancellation on the same service", async () => {
  const control = new Control("", () => {}, "/unused");
  const calls: boolean[] = [];
  let sessions = 1;
  const client = {
    service_hold: async ({ hold }: { hold: boolean }) => {
      calls.push(hold);
      return { sessions };
    },
  };
  expect(await control.canRestart()).toBeFalse();
  Object.assign(control, { status: "external", client });
  expect(await control.canRestart()).toBeFalse();
  await control.cancelRestart();
  Object.assign(control, { status: "connected" });
  expect(await control.canRestart()).toBeFalse();
  sessions = 0;
  expect(await control.canRestart()).toBeTrue();
  await control.cancelRestart();
  expect(calls).toEqual([true, true, false]);
  const pending = control.canRestart();
  Object.assign(control, { client: undefined });
  expect(await pending).toBeFalse();
});

test("only the current desktop service can acknowledge a capacity change", async () => {
  const control = new Control("", () => {}, "/unused");
  const calls: string[] = [];
  const client = {
    async service_preset({ preset }: { preset: string }) {
      calls.push(preset);
      if (preset === "performance") throw Error();
    },
  };
  expect(action.safeParse(["agentPreset", "battery-saver"]).success).toBeTrue();
  expect(action.safeParse(["agentPreset", "turbo"]).success).toBeFalse();
  Object.assign(control, { status: "external", client });
  expect(await control.setPreset("balanced")).toBeFalse();
  expect(calls).toEqual([]);
  Object.assign(control, { status: "connected" });
  expect(await control.setPreset("performance")).toBeFalse();
  expect(control.state(false).presetFailed).toBeTrue();
  expect(await control.setPreset("battery-saver")).toBeTrue();
  expect(control.state(false).presetFailed).toBeFalsy();
  const pending = control.setPreset("balanced");
  Object.assign(control, { client: undefined });
  expect(await pending).toBeFalse();
  expect(await control.setPreset("balanced")).toBeFalse();
  expect(calls).toEqual(["performance", "battery-saver", "balanced"]);
});

test("usage only reaches the connected desktop service", async () => {
  const control = new Control("", () => {}, "/unused");
  const read = () => control.act(["usage", { days: 7 }]);
  const client = { agent_usage: async ({ days }: { days: number }) => (days === 7 ? [] : false) };
  Object.assign(control, { status: "external", client });
  expect(await read()).toBeFalse();
  Object.assign(control, { status: "connected" });
  expect(await read()).toEqual([]);
  Object.assign(control, { client: undefined });
  expect(await read()).toBeFalse();
});

test("takeover shortcut requires the focused window’s ready live agent preview", () => {
  const owner = {};
  const view = { owner, tabId: "tab", generation: null };
  expect(takeoverTarget(view, owner, "tab")).toBeTrue();
  expect(takeoverTarget(undefined, owner, "tab")).toBeFalse();
  expect(takeoverTarget(view, {}, "tab")).toBeFalse();
  expect(takeoverTarget(view, owner, "other")).toBeFalse();
  expect(takeoverTarget({ ...view, generation: 2 }, owner, "tab")).toBeFalse();
  expect(takeoverReady("Live", null, false, false)).toBeTrue();
  expect(takeoverReady("Connecting…", null, false, false)).toBeFalse();
  expect(takeoverReady("Live", 1, false, false)).toBeFalse();
  expect(takeoverReady("Live", null, true, false)).toBeFalse();
  expect(takeoverReady("Live", null, false, true)).toBeFalse();
});

test("pointer uses the image inside the margins and expires against the dispatch clock", () => {
  for (const size of [200, 500, 1000]) {
    const box = { offsetLeft: 10, offsetTop: 20, offsetWidth: size, offsetHeight: size / 2 };
    const mark = (x: number, y: number, now = 5) =>
      model.pointerMark(box, { width: 800, height: 400 }, { x, y, timestamp: 5 }, now);
    expect(mark(400, 100)).toEqual({ left: 10 + size / 2, top: 20 + size / 8, duration: 900 });
    expect(mark(0, 0, 904)?.duration).toBe(1);
    expect(mark(0, 0, 905)).toBeUndefined();
    for (const bad of [mark(-1, 0), mark(0, -1), mark(800, 0), mark(0, 400)])
      expect(bad).toBeUndefined();
  }
});

test("preview input carries its original control period and maps the displayed image", () => {
  const box = { left: 40, top: 20, width: 320, height: 200 };
  expect(point(box, 1280, 800, 120, 170)).toEqual({ x: 320, y: 600 });
  expect(point(box, 1280, 800, 39, 170)).toBeNull();
  expect(point(box, 1280, 800, 120, 220)).toBeNull();
  const tabId = crypto.randomUUID();
  const input = { kind: "text" as const, text: "Ada" };
  const data = { tabId, generation: 7, input };
  expect(remote.parse(["human_input", data])).toEqual(["human_input", data]);
  expect(remote.safeParse(["human_input", { tabId, input }]).success).toBeFalse();
  expect(remote.safeParse(["handback", { tabId }]).success).toBeFalse();
  expect(remote.safeParse(["handback", { tabId, generation: 7 }]).success).toBeTrue();
});

test("file choice and cancellation accept no renderer path, and selection stays scoped", () => {
  const period = { tabId: crypto.randomUUID(), generation: 2 };
  const request = { ...period, requestId: crypto.randomUUID(), paths: null };
  const pickFiles = { ...period, requestId: request.requestId };
  expect(remote.safeParse(["files_choose", pickFiles]).success).toBeTrue();
  expect(
    remote.safeParse(["files_choose", { ...pickFiles, paths: ["/tmp/private"] }]).success,
  ).toBeFalse();
  expect(remote.safeParse(["files_choose", period]).success).toBeFalse();
  expect(remote.safeParse(["files_answer", request]).success).toBeTrue();
  expect(
    remote.safeParse(["files_answer", { ...request, paths: ["/tmp/private"] }]).success,
  ).toBeFalse();
  const pick = (index: number, menuId?: string) =>
    remote.safeParse([
      "human_input",
      { ...period, input: { kind: "select", x: 75, y: 80, index, menuId } },
    ]).success;
  expect(pick(2)).toBeFalse();
  expect(pick(2, "current-menu")).toBeTrue();
  expect(pick(-1, "current-menu")).toBeFalse();
});

test("preview waits for teardown, ignores stale frames and releases a pending subscription", async () => {
  const preview = new Preview();
  const calls: string[] = [];
  const frames: number[] = [];
  const first = Promise.withResolvers<{ subscriptionId: string }>();
  const second = Promise.withResolvers<void>();
  let emit: Parameters<Client["onPreview"]>[0] = () => {};
  const client: Pick<Client, "onPreview" | "preview_subscribe" | "preview_unsubscribe"> = {
    onPreview(handler) {
      emit = handler;
      return () => calls.push("off");
    },
    async preview_subscribe({ tabId }) {
      calls.push(tabId);
      if (tabId === "one") return first.promise;
      second.resolve();
      return { subscriptionId: "new" };
    },
    async preview_unsubscribe({ subscriptionId }) {
      calls.push(`end ${subscriptionId}`);
      return null;
    },
  };
  const owner = {};
  const open = (id: string) =>
    preview.open(client, owner, id, (frame) => {
      if (typeof frame !== "string" && "timestamp" in frame) frames.push(frame.timestamp);
    });
  const frame = (tabId: string, subscriptionId: string, timestamp: number) =>
    emit({
      tabId,
      subscriptionId,
      timestamp,
      base64: "/9j/",
      viewportWidth: 800,
      viewportHeight: 600,
    });
  open("one");
  await Promise.resolve();
  const early = frame("one", "old", 1);
  open("two");
  expect(calls).toEqual(["one"]);
  first.resolve({ subscriptionId: "old" });
  await early;
  await second.promise;
  preview.stop({});
  await frame("one", "new", 2);
  await frame("two", "old", 3);
  await frame("two", "new", 4);
  await preview.stop(owner);
  await frame("two", "new", 5);
  expect(frames).toEqual([4]);
  expect(calls).toEqual(["one", "end old", "off", "two", "end new", "off"]);
});

test("preview reports capacity refusal without exposing diagnostic details", async () => {
  const preview = new Preview();
  const result = Promise.withResolvers<unknown>();
  preview.open(
    {
      onPreview: () => () => {},
      preview_subscribe: async () => {
        throw Error("private diagnostic");
      },
      preview_unsubscribe: async () => null,
    },
    {},
    "one",
    result.resolve,
  );
  expect(await result.promise).toBe("unavailable");
});

test("agent page and task states distinguish interruption, failure and a known outcome", () => {
  expect(resolve("browzer://agents", "DuckDuckGo")).toBe("browzer://agents/");
  expect(labels.waiting_approval).toBe("Needs you");
  expect(labels.paused).toBe("Paused");
  expect(labels.recovering).toBe("Recovering");
  expect(labels.outcome_unknown).toBe("Outcome unknown");
  expect(group("outcome_unknown")).toBe("Failed");
  expect(group("completed")).toBe("Finished");
  expect(group("waiting_website")).toBe("Running");
  expect(group("waiting_auth")).toBe("Waiting on you");
  expect(
    activity({ type: "state", state: "running", at: 100, taskId: "id", message: "<b>waiting</b>" }),
  ).toBe("<b>waiting</b>");
});

test("timeline distinguishes unavailable history from empty history and recovers on retry", async () => {
  const control = new Control("", () => {}, "/unused");
  const taskId = crypto.randomUUID();
  const rows = [
    { type: "state", state: "running", at: 100, taskId, message: "Checking hours" } as const,
  ];
  const client = { events_list: async () => rows };
  Object.assign(control, { status: "disconnected", client });
  expect(await control.timeline(taskId)).toBeNull();
  Object.assign(control, { status: "connected", client: undefined });
  expect(await control.timeline(taskId)).toBeNull();
  Object.assign(control, { client: { events_list: async () => Promise.reject(Error("busy")) } });
  expect(await control.timeline(taskId)).toBeNull();
  Object.assign(control, { client });
  expect(await control.timeline(taskId)).toEqual(rows);
  rows.length = 0;
  expect(await control.timeline(taskId)).toEqual([]);
});

test("the activity timeline distinguishes agent changes from task actions", () => {
  const change = { agentId: "helper", at: 100 };
  for (const operation of ["connected", "disconnected", "reconnected"] as const) {
    const event = { ...change, type: "connection", connectionId: "c", operation } as const;
    expect(activity(event)).toBe(`Agent ${operation}`);
  }
  for (const operation of ["created", "revoked", "expired", "consumed"] as const) {
    const event = { ...change, type: "grant", grantId: "g", operation } as const;
    expect(activity(event)).toBe(`Permission ${operation === "consumed" ? "used" : operation}`);
  }
  expect(
    activity({
      type: "state",
      at: 100,
      taskId: "shopping",
      state: "running",
      operation: "action_run",
      kind: "goto",
      outcome: "completed",
    }),
  ).toBe("Opened a page");
});

test("only an undecided approval strictly before expiry can be acted on", () => {
  const expiresAt = 100;
  expect(pending({ status: "pending", expiresAt }, 99)).toBeTrue();
  expect(pending({ status: "pending", expiresAt }, 100)).toBeFalse();
  for (const status of ["denied", "approved", "consumed"] as const)
    expect(pending({ status, expiresAt }, 99)).toBeFalse();
});

test("only deliberate pointer presses or keyboard activations after arming count", () => {
  expect(promptDelay).toBe(500);
  expect(activation(false, 1, true)).toBeFalse();
  expect(activation(false, 0, false)).toBeFalse();
  expect(activation(true, 1, false)).toBeFalse();
  expect(activation(true, 1, true)).toBeTrue();
  expect(activation(true, 0, false)).toBeTrue();
});

test("agent IPC accepts only the scoped operations, ids and grant fields", () => {
  const id = crypto.randomUUID();
  const grant = ["grant", id, "identity", "work", false];
  for (const good of [
    grant,
    ["always_allow", id],
    ["grant", id, "identity", "work", true],
    ["sign_in", "Survey team", "https://accounts.example.org/login"],
    ["save_sign_in", id],
    ["cancel_sign_in", id],
    ["pause", id],
    ["resume", id],
    ["stop", id],
    ["approve_once", id],
    ["reject", id],
    ["revoke", id],
    ["replace"],
    ["restart"],
    ["refresh"],
    ["emergency_stop"],
    ["emergency_resume"],
    ["usage", { days: 1 }],
    ["usage", { days: 7 }],
  ])
    expect(agentAction.safeParse(good).success).toBeTrue();
  for (const bad of [
    ["usage", { days: 30 }],
    ["usage", { days: 1, agentId: id }],
    ["pause"],
    ["resume", 12],
    ["approve_once", "arbitrary"],
    ["reject", id, "extra"],
    ["always_allow", id, "https://other.test"],
    ["grant", id, "upload", "/work/report.txt", false],
    ["grant", id, "send", "resource", true],
    ["grant", id, "upload", " ", false],
    ["grant", id, "identity", "resource", "yes"],
    ["sign_in", " ", "https://example.org"],
    ["sign_in", "Work", "file:///private"],
    ["sign_in", "Work", "https://user:password@example.org/"],
    ["save_sign_in", "arbitrary"],
    [...grant, Infinity],
    ["restart", 1],
    ["emergency_resume", id],
    ["replace", id],
    ["action_run", id],
    ["hello", {}],
  ])
    expect(agentAction.safeParse(bad).success).toBeFalse();
});

test("review text and binding stay intact, including unexpected, page-controlled content", () => {
  const text = "<img src=x>\nOrder detail";
  const digest = "c".repeat(64);
  expect(reviewText(JSON.stringify([text, digest]))).toEqual({ text, digest });
  for (const details of [
    text,
    JSON.stringify([text, "other"]),
    JSON.stringify([text, digest, "additional"]),
  ])
    expect(reviewText(details)).toEqual({ text: details, digest: null });
});

async function connected(engine?: string, downloads?: string) {
  const control = new Control("", () => {}, undefined, downloads);
  const tabId = crypto.randomUUID();
  const owner = {};
  const generation = 7;
  const agent = { id: crypto.randomUUID(), name: "Survey" };
  const task = {
    agent,
    state: "human_controlled",
    id: crypto.randomUUID(),
    currentOrigin: "https://survey.test",
  };
  let checks = 0,
    closed = false;
  const notices: unknown[] = [];
  const ownership = { controller: "human", generation };
  const list = async () => [];
  const client = {
    close: () => {
      closed = true;
    },
    onPreview: () => () => {},
    preview_subscribe: async () => ({ subscriptionId: "stream" }),
    preview_unsubscribe: list,
    status: async () => ({ pid: 1, ...(engine && { engine }) }),
    approvals_list: list,
    grants_list: list,
    identity_list: list,
    agents_list: async () => [agent],
    session_list: async () => [task],
    tasks_list: async () => [task],
    events_list: async () => [{ operation: "tab_create", tabId, at: 1 }],
    tab_list: async () => {
      checks++;
      return [{ id: tabId, ownership }];
    },
    takeover: async () => ({ ...ownership, settled: true }),
    handback: async () => null,
    human_input: async () => null,
    files_answer: async () => null,
  };
  Object.assign(control, { client, status: "connected" });
  const refresh = async () => {
    await control.act(["refresh"]);
    await Bun.sleep(0);
  };
  await refresh();
  control.watch(owner, tabId, (v) => notices.push(v));
  await control.remote(owner, ["takeover", { tabId }]);
  return {
    control,
    client,
    owner,
    ownership,
    notices,
    period: { tabId, generation },
    refresh,
    closed: () => closed,
    checks: () => checks,
  };
}

const busy = async () => {
  throw new BrowzerError("busy");
};
test("a refused handback, key or file cancellation rechecks control without replay", async () => {
  for (const op of ["handback", "human_input", "files_answer"] as const) {
    const { control, owner, client, period, checks, notices } = await connected();
    const request = { ...period, requestId: crypto.randomUUID(), paths: null };
    const key = { ...period, input: { kind: "keyDown" as const, key: "Enter" } };
    let calls = 0;
    client[op] = async () => {
      calls++;
      return busy();
    };
    const attempt = () =>
      op === "handback"
        ? control.remote(owner, [op, period])
        : op === "human_input"
          ? control.remote(owner, [op, key])
          : control.remote(owner, [op, request]);
    await attempt();
    await Bun.sleep(0);
    expect(checks()).toBeGreaterThan(0);
    expect(notices).not.toContain("released");
    expect(calls).toBe(1);
    client[op] = async () => null;
    expect(await attempt()).toBe(op === "human_input" ? null : true);
    await control.close();
  }
});

test("a changed owner or stale generation ends input, a busy ownership check does not", async () => {
  for (const stale of [true, false]) {
    const { control, client, owner, period, ownership, notices, refresh } = await connected();
    const input = () =>
      control.remote(owner, ["human_input", { ...period, input: { kind: "text", text: "Ada" } }]);
    expect(await input()).toBeNull();
    const original = client.tab_list;
    client.tab_list = busy;
    await refresh();
    expect(notices).not.toContain("released");
    client.tab_list = original;
    if (stale) {
      client.human_input = async () => {
        throw new BrowzerError("stale_snapshot");
      };
      await input();
    } else {
      ownership.generation++;
      await refresh();
    }
    expect(notices).toContain("released");
    client.human_input = async () => null;
    expect(await input()).toBeFalse();
    await control.close();
  }
});

test("a busy refresh preserves the last state and retries without ending the service", async () => {
  const { control, client, refresh, closed } = await connected();
  const good = client.tasks_list;
  client.tasks_list = busy;
  await refresh();
  expect(closed()).toBeFalse();
  expect(control.state(true).centre?.cards).toHaveLength(1);
  expect(control.state(true).centre).toMatchObject({ stale: true });
  client.tasks_list = good;
  for (let n = 0; n < 100 && control.state(true).centre?.stale; n++) await Bun.sleep(20);
  expect(control.state(true).centre).toMatchObject({ stale: false });
  await control.close();
  expect(closed()).toBeTrue();
});

test("slow pointer moves keep only the latest and never delay or overtake a press", async () => {
  const slow = Promise.withResolvers<void>();
  const calls: string[] = [];
  const send = model.forwardInput(async (input) => {
    calls.push(input.kind === "move" ? String(input.x) : input.kind);
    await slow.promise;
  });
  for (let x = 0; x < 128; x++) send({ kind: "move", x, y: 4 });
  expect(calls).toEqual(["0"]);
  slow.resolve();
  await Bun.sleep(0);
  expect(calls).toEqual(["0", "127"]);
  for (const kind of ["move", "move", "down", "up"] as const) send({ kind, x: 4, y: 5 });
  send({ kind: "text", text: "A" });
  send({ kind: "keyDown", key: "Enter" });
  await Bun.sleep(0);
  expect(calls.slice(2)).toEqual(["4", "down", "up", "text", "keyDown"]);
});

test("blur, unmount and handback release held presses once, before changing control", async () => {
  for (const end of ["blur", "unmount", "handback"]) {
    const { control, client, owner, period } = await connected();
    const calls: string[] = [];
    Object.assign(client, {
      human_input: async ({
        input,
        generation,
      }: {
        input: { kind: string };
        generation: number;
      }) => {
        calls.push(input.kind + generation);
        return null;
      },
      handback: async () => {
        calls.push("handback");
      },
    });
    for (const key of ["Control", "Shift"])
      await control.remote(owner, ["human_input", { ...period, input: { kind: "keyDown", key } }]);
    await control.remote(owner, [
      "human_input",
      { ...period, input: { kind: "keyUp", key: "Control" } },
    ]);
    await control.remote(owner, [
      "human_input",
      { ...period, input: { kind: "down", button: "left", x: 12, y: 25 } },
    ]);
    await control.preview.release({});
    expect(calls).toHaveLength(4);
    if (end === "blur") await control.preview.release(owner);
    if (end === "unmount") await control.preview.stop(owner);
    if (end === "handback") await control.remote(owner, ["handback", period]);
    await control.preview.stop();
    expect(calls.slice(4, 6).sort()).toEqual(["keyUp7", "up7"]);
    expect(calls.slice(6)).toEqual(end === "handback" ? ["handback"] : []);
    await control.close();
  }
});

test("the held tab can be handed back with its exact generation after preview closes", async () => {
  const { control, owner, period, refresh } = await connected();
  await refresh();
  await control.preview.stop(owner);
  expect(control.state(true).centre?.held[period.tabId]).toBe(period.generation);
  expect(
    await control.remote(owner, [
      "human_input",
      { ...period, input: { kind: "text", text: "late" } },
    ]),
  ).toBeFalse();
  expect(await control.remote(owner, ["handback", { ...period, generation: 6 }])).toBeFalse();
  expect(await control.remote(owner, ["handback", period])).toBeTrue();
  expect(await control.remote(owner, ["handback", period])).toBeFalse();
  await control.close();
});

test("always allow uses only the current review's eligible site, agent and operation", async () => {
  const { control, client, refresh } = await connected();
  const id = crypto.randomUUID(),
    agentId = crypto.randomUUID();
  const origin = "https://survey.test";
  const review = {
    agentId,
    request: { tabId: "tab", generation: 0 },
    taskId: crypto.randomUUID(),
    operation: "submit",
    destination: `${origin}/send`,
    actionLabel: "Always allow https://other.test",
    grantableOrigin: null as string | null,
    details: "Survey",
  };
  const created: unknown[] = [];
  const expiresAt = Date.now() + 30000;
  Object.assign(client, {
    approvals_list: async () => [{ id, review, status: "pending", expiresAt }],
    grant_create: async (request: unknown) => created.push(request),
  });
  const allow = () => control.act(["always_allow", id]);
  await refresh();
  expect(await allow()).toBeFalse();
  review.grantableOrigin = origin;
  review.operation = "purchase";
  await refresh();
  expect(await allow()).toBeFalse();
  expect(created).toHaveLength(0);
  review.operation = "submit";
  await refresh();
  const start = Date.now();
  expect(await allow()).toBeTrue();
  expect(await allow()).toBeFalse();
  expect(created).toHaveLength(1);
  expect(created[0]).toEqual({
    agentId,
    operation: "submit",
    resources: [origin],
    reusable: true,
    expiresAt: expect.any(Number),
  });
  const end = (created[0] as { expiresAt: number }).expiresAt;
  expect(end - start).toBeGreaterThanOrEqual(8 * 3600000);
  expect(end - Date.now()).toBeLessThanOrEqual(8 * 3600000);
  await control.close();
});

test("a superseded menu offers the latest choices without replaying the old choice", async () => {
  const { control, client, period, owner, notices } = await connected();
  const calls: string[] = [];
  const fresh = [
    { menuId: "new", label: "Plant survey", value: "plants", disabled: false, selected: false },
  ];
  Object.assign(client, {
    human_input: async ({ input }: { input: { kind: string; menuId?: string } }) => {
      calls.push(input.kind);
      if (input.kind === "options") return fresh;
      if (input.menuId !== "new") throw new BrowzerError("stale_snapshot");
      return null;
    },
  });
  const choose = (menuId: string) =>
    control.remote(owner, [
      "human_input",
      { ...period, input: { kind: "select", x: 73, y: 24, index: 0, menuId } },
    ]);
  expect(await choose("old")).toEqual(fresh);
  expect(calls).toEqual(["select", "options"]);
  expect(notices).not.toContain("released");
  expect(await choose("new")).toBeNull();
  await control.close();
});

test("after restart only agent takeovers appear in tasks and the waiting count", async () => {
  const { control, client, refresh } = await connected();
  const [task] = await client.tasks_list();
  if (!task) throw Error("Expected the live agent");
  Object.assign(client, {
    agentId: "new-desktop",
    tasks_list: async () => [
      { ...task, humanSignIn: false },
      { ...task, id: "draft", agent: { id: "previous-desktop" }, humanSignIn: true },
    ],
  });
  await refresh();
  expect(control.state(true).centre?.cards.map((t) => t.id)).toEqual([task.id]);
  expect(control.state(true).waiting).toBe(1);
  await control.close();
});

test("duplicate sign-in names reach the form separately from other failures", async () => {
  const { control, client } = await connected();
  for (const [message, result] of [
    ["A saved sign-in already uses that name. Choose another name.", "invalid_request"],
    ["Invalid URL", false],
  ] as const) {
    Object.assign(client, {
      identity_create: async () => {
        throw Object.assign(new BrowzerError("invalid_request"), { message });
      },
    });
    expect(await control.act(["sign_in", "Station", "https://station.test/login"])).toBe(result);
  }
  await control.close();
});

test("cancel closes a provisional sign-in, save commits before close and stop drops the draft", async () => {
  for (const outcome of ["cancel_sign_in", "save_sign_in", "stop"] as const) {
    const { control, client, refresh } = await connected();
    const session = { id: crypto.randomUUID() },
      calls: string[] = [];
    let live = true;
    Object.assign(client, {
      identity_create: async () => ({ id: "draft" }),
      identity_open: async () => ({
        session,
        tab: { id: "login", ownership: { controller: "human", generation: 1 } },
      }),
      session_list: async () => (live ? [session] : []),
      session_close: async () => {
        calls.push("close");
        live = false;
      },
      identity_save: async () => calls.push("save"),
      identity_delete: async () => calls.push("delete"),
    });
    expect(await control.act(["sign_in", "Station", "https://station.test/login"])).toBeTrue();
    await refresh();
    expect(control.state(true).centre?.signIn).toMatchObject({
      name: "Station",
      origin: "https://station.test",
    });
    if (outcome === "stop") live = false;
    else expect(await control.act([outcome, session.id])).toBeTrue();
    await refresh();
    expect(control.state(true).centre?.signIn).toBeNull();
    expect(calls).toEqual(
      outcome === "save_sign_in" ? ["save", "close"] : outcome === "stop" ? [] : ["close"],
    );
    await control.close();
  }
});

test("a refused handback with a closed preview keeps the retry visible through a busy refresh", async () => {
  const { control, owner, period, client, refresh } = await connected();
  await refresh();
  await control.preview.stop(owner);
  const good = client.tasks_list;
  const back = () => control.remote(owner, ["handback", period]);
  client.handback = busy;
  client.tasks_list = busy;
  expect(await back()).toBeFalse();
  await Bun.sleep(0);
  try {
    expect(control.state(true).centre?.stale).toBeTrue();
    expect(control.state(true).centre?.held[period.tabId]).toBe(period.generation);
    client.tasks_list = good;
    await refresh();
    client.handback = async () => null;
    expect(await back()).toBeTrue();
    expect(await back()).toBeFalse();
  } finally {
    await control.close();
  }
});

test("folder choice cannot inject paths or finish after the owner returns control", async () => {
  const { control, client, period, owner } = await connected();
  try {
    const view = control.preview.current;
    if (!view) throw Error("missing preview");
    const data = { ...period, requestId: crypto.randomUUID() };
    const suggested = ["files_suggested", data] as const;
    expect(remote.safeParse(suggested).success).toBeTrue();
    for (const extra of [{ paths: ["/secret"] }, { fileId: "other" }, { suggestedFile: "other" }])
      expect(remote.safeParse(["files_suggested", { ...data, ...extra }]).success).toBeFalse();
    const answer = spyOn(client, "files_answer");
    const approved = { paths: ["/notes/report.pdf"], fileId: "version" };
    const pick = async () => approved;
    view.file = { ...data, multiple: false, extensions: [], suggestedFile: "report.pdf" };
    expect(await control.remote(owner, [...suggested], pick)).toBeFalse();
    view.file.fileOrigin = "https://billing.example";
    const gate = Promise.withResolvers<typeof approved>();
    const pending = control.remote(owner, [...suggested], () => gate.promise);
    view.generation = null;
    gate.resolve(approved);
    expect(await pending).toBeFalse();
    expect(answer).not.toHaveBeenCalled();
    view.generation = data.generation;
    expect(await control.remote(owner, [...suggested], pick)).toBeTrue();
    expect(answer).toHaveBeenCalledWith({ ...data, ...approved });
  } finally {
    await control.close();
  }
});

test("a lost upload result retires the chooser without encouraging a retry", async () => {
  const { control, client, period, owner } = await connected();
  try {
    const view = control.preview.current;
    if (!view) throw Error("missing preview");
    const data = { ...period, requestId: crypto.randomUUID() };
    view.file = {
      ...data,
      multiple: false,
      extensions: [],
      suggestedFile: "report.pdf",
      fileOrigin: "https://billing.example",
    };
    const send = spyOn(client, "files_answer").mockRejectedValueOnce(
      new BrowzerError("outcome_unknown"),
    );
    const answer = () =>
      control.remote(owner, ["files_suggested", data], async () => ({
        paths: ["/notes/report.pdf"],
        fileId: "version",
      }));
    expect(await answer()).toBe("outcome_unknown");
    expect(view.file).toBeUndefined();
    expect(await answer()).toBeFalse();
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    await control.close();
  }
});

test("only the active chooser can open a dialog or receive its result", async () => {
  const { control, client, period, owner } = await connected();
  const view = control.preview.current;
  if (!view) throw Error("missing preview");
  const data = { ...period, requestId: crypto.randomUUID() };
  const file = { ...data, multiple: true, extensions: ["txt"] };
  view.file = file;
  const calls: unknown[] = [];
  Object.assign(client, { files_answer: async (a: unknown) => calls.push(a) });
  const gate = Promise.withResolvers<string[]>();
  let opened = 0;
  const choose = (req = data) =>
    control.remote(owner, ["files_choose", req], async (current) => {
      expect(current).toEqual(file);
      opened++;
      return gate.promise;
    });
  expect(await choose({ ...data, requestId: crypto.randomUUID() })).toBeFalse();
  expect(await choose({ ...data, generation: 8 })).toBeFalse();
  const old = choose();
  expect(await choose()).toBeFalse();
  expect(opened).toBe(1);
  view.file = { ...file, requestId: crypto.randomUUID() };
  gate.resolve(["/tmp/one.txt", "/tmp/two.txt"]);
  expect(await old).toBeFalse();
  expect(calls).toHaveLength(0);
  view.file = file;
  expect(await choose()).toBeTrue();
  expect(calls).toEqual([{ ...data, paths: await gate.promise }]);
  expect(await choose()).toBeFalse();
  view.file = file;
  expect(await control.remote(owner, ["files_choose", data], async () => null)).toBeTrue();
  expect(calls.at(-1)).toEqual({ ...data, paths: null });
  view.file = file;
  const pending = choose();
  await control.preview.stop(owner);
  expect(await pending).toBeFalse();
  expect(calls).toHaveLength(2);
  await control.close();
});

async function centreHtml(control: Control) {
  Object.assign(globalThis, { window: { browzer: {} } });
  try {
    const { Agents } = await import("./agents");
    return renderToStaticMarkup(createElement(Agents, { state: control.state(true) }));
  } finally {
    Reflect.deleteProperty(globalThis, "window");
  }
}

test("pending verification is counted and only the record ID is accepted to open the site", async () => {
  const { control, client, refresh } = await connected();
  try {
    const agentId = (await client.agents_list())[0]?.id;
    const id = crypto.randomUUID();
    const record = {
      id,
      agentId,
      site: "https://shop.test",
      taskId: crypto.randomUUID(),
      operation: "purchase",
      description: "Buy <tea>",
      at: Date.now(),
    };
    const calls: unknown[] = [];
    const before = control.state(false).waiting;
    Object.assign(client, {
      status: async () => ({ pid: 1, verifications: calls.length ? [] : [record] }),
      verification_resolve: async (choice: unknown) => calls.push(choice),
    });
    await refresh();
    expect(control.state(false).waiting).toBe(before + 1);
    const markup = await centreHtml(control);
    for (const label of [
      "Needs you",
      "Pending verification",
      "A purchase may have gone through.",
      record.site,
      "Survey",
      "Buy &lt;tea&gt;",
      "Open site",
      "It went through",
      "It did not",
      "Dismiss",
    ])
      expect(markup).toContain(label);
    const state = control.state(true);
    expect(verificationTarget("browzer://agents/", state, id)).toBe(record.site);
    expect(verificationTarget("browzer://new/", state, id)).toBeUndefined();
    expect(verificationTarget("browzer://agents/", state, crypto.randomUUID())).toBeUndefined();
    expect(action.safeParse(["verification_open", id]).success).toBeTrue();
    expect(action.safeParse(["verification_open", record.site]).success).toBeFalse();
    expect(
      agentAction.safeParse(["verification_resolve", { id, resolution: "approve" }]).success,
    ).toBeFalse();
    const choice = { id, resolution: "did_not_happen" } as const;
    const request = agentAction.parse(["verification_resolve", choice]);
    expect(await control.act(request)).toBeTrue();
    await refresh();
    expect(calls).toEqual([choice]);
    expect(control.state(false).waiting).toBe(before);
    expect(await centreHtml(control)).not.toContain("Pending verification");
    record.site = "file:///private";
    expect(verificationTarget("browzer://agents/", state, id)).toBeUndefined();
  } finally {
    await control.close();
  }
});

test("emergency controls stay available with no agents and follow service status", async () => {
  const { control, client, refresh } = await connected();
  try {
    let stopped = false;
    Object.assign(control, { seen: false });
    Object.assign(client, {
      agents_list: async () => [],
      tasks_list: async () => [],
      session_list: async () => [],
      status: async () => ({ pid: 1, emergencyStopped: stopped }),
      emergency_stop: async () => {
        stopped = true;
      },
      emergency_resume: async () => {
        stopped = false;
      },
    });
    await refresh();
    expect(await centreHtml(control)).toContain("Stop all agents");
    await control.stopAll();
    await Bun.sleep(0);
    expect(control.state(false).visible).toBeTrue();
    const banner = await centreHtml(control);
    expect(banner).toContain("All agents are stopped");
    expect(banner).toContain("Resume");
    expect(banner).not.toContain("Stop all agents");
    Object.assign(control, { status: "disconnected" });
    expect(await centreHtml(control)).not.toContain("All agents are stopped");
    Object.assign(control, { status: "connected" });
    expect(await control.act(["emergency_resume"])).toBeTrue();
    await Bun.sleep(0);
    expect(await centreHtml(control)).toContain("Stop all agents");
  } finally {
    await control.close();
  }
});

test("revoke warns only about tasks using this agent’s sign-in", async () => {
  const { control, client, refresh } = await connected();
  try {
    const [task] = await client.tasks_list();
    if (!task) throw Error("Missing task");
    const grant = {
      id: "g",
      agentId: task.agent.id,
      operation: "identity",
      resources: ["work"],
      expiresAt: Date.now() + 60000,
    };
    Object.assign(client, {
      grants_list: async () => [grant],
      identity_list: async () => [
        { id: "work", name: "Office", allowedSites: ["https://survey.test"] },
      ],
      session_list: async () => [{ id: task.id, identityId: "work" }],
    });
    await refresh();
    expect(await centreHtml(control)).toContain("Revoking will stop 1 task.");
    grant.resources = ["other"];
    await refresh();
    expect(await centreHtml(control)).not.toContain("Revoking will stop");
    grant.resources = ["work"];
    grant.operation = "upload";
    await refresh();
    expect(await centreHtml(control)).not.toContain("Revoking will stop");
    grant.operation = "identity";
    grant.agentId = crypto.randomUUID();
    await refresh();
    expect(await centreHtml(control)).not.toContain("Revoking will stop");
    grant.agentId = task.agent.id;
    Object.assign(client, { session_list: async () => [] });
    await refresh();
    expect(await centreHtml(control)).not.toContain("Revoking will stop");
  } finally {
    await control.close();
  }
});

test("task cards keep the objective and show the agent result on completion", async () => {
  const { control, client, refresh } = await connected();
  try {
    const [task] = await client.tasks_list();
    if (!task) throw Error("Missing task");
    Object.assign(task, { objective: "Verify <receipt>", state: "running" });
    await refresh();
    expect(await centreHtml(control)).toContain("Verify &lt;receipt&gt;");
    expect(await centreHtml(control)).not.toContain("Result from agent");
    Object.assign(task, { state: "completed", result: "Received <one>" });
    Object.assign(client, { session_list: async () => [] });
    await refresh();
    const html = await centreHtml(control);
    expect(html).toContain("Verify &lt;receipt&gt;");
    expect(html).toContain("Result from agent");
    expect(html).toContain("Received &lt;one&gt;");
    expect(
      activity({
        type: "state",
        taskId: task.id,
        state: "completed",
        at: 1,
        message: "Received <one>",
      }),
    ).toContain("Result from agent");
  } finally {
    await control.close();
  }
});

test("task rows identify in-app sessions and leave headless details for the activity log", async () => {
  const { control, client, refresh } = await connected();
  try {
    const [task] = await client.tasks_list();
    if (!task) throw Error("Missing task");
    const card = () => control.state(true).centre?.cards[0];
    for (const [engine, label] of [
      ["headless", "Headless"],
      ["hosted", "In app"],
    ] as const) {
      if (engine === "hosted") task.id = crypto.randomUUID();
      Object.assign(client, { session_list: async () => [{ id: task.id, engine }] });
      await refresh();
      expect(card()?.engine).toBe(engine);
      expect((await centreHtml(control)).includes(label)).toBe(engine === "hosted");
    }
    task.state = "completed";
    Object.assign(client, { session_list: async () => [] });
    await refresh();
    expect(card()?.engine).toBeUndefined();
    const html = await centreHtml(control);
    expect(html).toContain("Done");
    expect(html).not.toMatch(/Headless|In app/);
  } finally {
    await control.close();
  }
});

test("the agent browser banner follows status and live events without inventing agent activity", async () => {
  const { control, client } = await connected("stopped");
  const emit = async (type: string, state: string) => {
    Object.assign(client, {
      async *events_subscribe() {
        yield { type, state, at: 1 };
      },
    });
    // biome-ignore lint/complexity/useLiteralKeys: Exercise the private listener without starting a process.
    if (control["client"]) await control["listen"](control["client"]);
    return centreHtml(control);
  };
  expect(await centreHtml(control)).toContain("The agent browser stopped.");
  expect(await emit("future", "failed")).toContain("The agent browser stopped.");
  expect(await emit("engine", "starting")).toContain("Starting the agent browser…");
  expect(await emit("engine", "failed")).toContain("Restart service");
  expect(await emit("engine", "running")).not.toContain("agent browser");
  expect(control.state(true).centre?.changes).toEqual([]);
  await control.close();
});

test("older services look normal, a failed launch during sign-in offers a working restart", async () => {
  const { control, client, closed, refresh } = await connected();
  const html = await centreHtml(control);
  expect(html).not.toContain("agent browser");
  expect(html).toContain("Survey");
  expect(await control.act(["restart"])).toBeFalse();
  let started = false;
  control.start = async () => {
    started = true;
  };
  Object.assign(client, {
    identity_create: async () => ({ id: "draft" }),
    identity_delete: async () => null,
    identity_open: async () => {
      throw Object.assign(new BrowzerError("busy"), { code: "engine_unavailable" });
    },
  });
  await control.act(["sign_in", "Station", "https://station.test/login"]);
  await refresh();
  const failed = await centreHtml(control);
  expect(failed).toContain("The agent browser could not start.");
  expect(failed).toContain("Restart service");
  expect(await control.act(["restart"])).toBeTrue();
  expect(closed() && started).toBeTrue();
  await control.close();
});

async function draft() {
  const ctx = await connected();
  const { control, client, refresh } = ctx;
  const session = { id: crypto.randomUUID() };
  const tab = { id: crypto.randomUUID(), ownership: { controller: "human", generation: 1 } };
  Object.assign(client, {
    identity_create: async () => ({ id: "draft" }),
    identity_open: async () => ({ session, tab }),
    session_list: async () => [session],
    tab_list: async () => [tab],
  });
  await control.act(["sign_in", "Station", "https://station.test/login"]);
  await refresh();
  control.watch(ctx.owner, tab.id, () => {});
  return { ...ctx, session };
}

test("a saved sign-in retries only closing when the service is busy", async () => {
  const { control, client, session, refresh } = await draft();
  const calls: string[] = [];
  Object.assign(client, {
    identity_save: async () => calls.push("save"),
    session_close: async () => {
      calls.push("close");
      if (calls.length === 2) throw new BrowzerError("busy");
      Object.assign(client, { session_list: async () => [] });
    },
  });
  expect(await centreHtml(control)).toContain("Cancel sign-in");
  await control.act(["save_sign_in", session.id]);
  await refresh();
  const html = await centreHtml(control);
  expect(html).toContain("Sign-in saved");
  expect(html).toContain("Close sign-in");
  expect(html).not.toMatch(/Cancel sign-in|Save sign-in|discards it/);
  expect(await control.act(["save_sign_in", session.id])).toBeTrue();
  expect(calls).toEqual(["save", "close", "close"]);
  await control.close();
});

test("a missed sign-in closure lets the rest of the centre refresh, unlike a busy lookup", async () => {
  const { control, client, refresh } = await draft();
  client.tab_list = busy;
  await refresh();
  expect(control.state(true).centre?.stale).toBeTrue();
  expect(control.state(true).centre?.signIn).toBeTruthy();
  Object.assign(client, {
    session_list: async () => [],
    agents_list: async () => [{ id: "next", name: "New agent" }],
    tab_list: async () => {
      throw new BrowzerError("session_not_found");
    },
  });
  await refresh();
  expect(control.state(true).centre).toMatchObject({
    stale: false,
    signIn: null,
    agents: [{ id: "next", name: "New agent" }],
  });
  expect(control.preview.current).toBeUndefined();
  client.agents_list = async () => [];
  await refresh();
  expect(control.state(true).centre?.agents).toHaveLength(0);
  await control.close();
});

test("a reopened review follows the matching task goal and live grants, including revocation", async () => {
  const { control, client, refresh } = await connected(undefined, "/Volumes/Archive");
  const [task] = await client.tasks_list();
  if (!task) throw Error("Missing task");
  const origin = "https://survey.test",
    expiresAt = Date.now() + 60000;
  const review = {
    agentId: task.agent.id,
    taskId: task.id,
    request: { tabId: "tab", generation: 0 },
    operation: "submit",
    details: "Notes",
    destination: origin,
    grantableOrigin: origin,
  };
  const grant = {
    id: "g",
    agentId: task.agent.id,
    operation: "submit",
    resources: [origin],
    reusable: true,
    expiresAt,
  };
  let grants = [grant],
    created = 0;
  Object.assign(client, {
    approvals_list: async () => [{ id: "r", status: "pending", review, expiresAt }],
    grants_list: async () => grants,
    grant_create: async () => created++,
  });
  await refresh();
  const html = await centreHtml(control);
  expect(html).toContain("Permission granted.");
  expect(html).toContain("From the page");
  expect(html).not.toContain("/Volumes/Archive");
  expect(html).not.toContain("Always allow");
  expect(html).not.toContain("Agent’s stated goal");
  Object.assign(task, { objective: "Submit <survey>", state: "waiting_approval" });
  await refresh();
  expect(await centreHtml(control)).toContain("Agent’s stated goal · <bdi>Submit &lt;survey&gt;");
  review.taskId = crypto.randomUUID();
  await refresh();
  expect(await centreHtml(control)).not.toContain("Agent’s stated goal");
  expect(await control.act(["always_allow", "r"])).toBeFalse();
  expect(created).toBe(0);
  for (const other of [
    { agentId: crypto.randomUUID() },
    { operation: "send" },
    { resources: [`${origin}.example`] },
    { expiresAt: Date.now() },
  ]) {
    grants = [{ ...grant, ...other }];
    await refresh();
    expect(await centreHtml(control)).toContain("Always allow");
  }
  grants = [];
  await refresh();
  expect(await control.act(["always_allow", "r"])).toBeTrue();
  expect(created).toBe(1);
  await control.close();
});

test("deleting a saved sign-in reports a busy hold and succeeds once released", async () => {
  const { control, client, refresh } = await connected();
  const id = crypto.randomUUID();
  let held = true,
    saved = true;
  Object.assign(client, {
    identity_list: async () =>
      saved ? [{ id, name: "Station", allowedSites: ["https://station.test"] }] : [],
    identity_delete: async ({ identityId }: { identityId: string }) => {
      expect(identityId).toBe(id);
      if (held) throw new BrowzerError("busy");
      saved = false;
    },
  });
  await refresh();
  expect(await centreHtml(control)).toContain(">Delete<");
  const remove = (target: string) => control.act(agentAction.parse(["delete_identity", target]));
  expect(await remove(crypto.randomUUID())).toBeFalse();
  expect(await remove(id)).toBe("busy");
  await refresh();
  expect(control.state(true).centre?.identities).toHaveLength(1);
  held = false;
  expect(await remove(id)).toBeTrue();
  await refresh();
  expect(control.state(true).centre?.identities).toHaveLength(0);
  await control.close();
});

test("task summaries pair actions, ignore routine state changes and keep eight newest entries", () => {
  const recent: model.Card["recent"] = [];
  const base = { type: "state", taskId: "t", at: 1, state: "running" } as const;
  model.recordActivity(recent, base);
  model.recordActivity(recent, { ...base, operation: "tab_create", human: true });
  model.recordActivity(recent, {
    ...base,
    state: "paused",
    operation: "task_progress",
    message: "hidden",
  });
  expect(recent).toEqual([]);
  const click = { ...base, operation: "action_run", actionId: "a", kind: "click" };
  model.recordActivity(recent, click);
  model.recordActivity(recent, { ...click, outcome: "approval_required" });
  expect(recent).toEqual([]);
  model.recordActivity(recent, { ...click, outcome: "outcome_unknown" });
  expect(recent[0]?.text).toContain("result unknown");
  for (const [kind, label] of Object.entries({
    goto: "Opened a page",
    back: "Went back",
    forward: "Went forward",
    reload: "Reloaded the page",
    snapshot: "Checked the page",
    text: "Read the page",
    click: "Clicked an element",
    hover: "Hovered over an element",
    fill: "Filled in a field",
    select: "Chose an option",
    paste: "Pasted into a field",
    scroll: "Scrolled the page",
    wait: "Finished waiting",
    screenshot: "Took a screenshot",
  })) {
    const e = { ...base, operation: "action_run", actionId: kind, kind };
    model.recordActivity(recent, e);
    if (kind === "goto") expect(recent[0]?.text).toBe("Opening a page");
    model.recordActivity(recent, { ...e, outcome: "completed" });
    model.recordActivity(recent, base);
    expect(recent[0]?.text).toBe(label);
    expect(recent.filter((row) => row.actionId === kind)).toHaveLength(1);
  }
  expect(recent).toHaveLength(8);
  expect(recent.at(-1)?.text).toBe("Clicked an element");
  for (const [operation, label] of Object.entries({
    tab_create: "Opened a tab",
    tab_close: "Closed a tab",
    approval_request: "Asked for approval",
    approval_approved: "Approval granted",
    approval_denied: "Approval declined or expired",
    handoff_request: "Asked you to take over",
    takeover: "You took control",
    handback: "Returned control to the agent",
  })) {
    model.recordActivity(recent, { ...base, operation, message: "private reason" });
    expect(recent[0]?.text).toBe(label);
  }
  expect(JSON.stringify(recent)).not.toContain("private reason");
});

async function activityStream() {
  const { control, client, period, refresh } = await connected();
  const [task] = await client.tasks_list();
  if (!task) throw Error("missing task");
  const base = { type: "state", taskId: task.id, at: 2, state: "running" } as const;
  const rows: (Record<string, unknown> & { at: number })[] = [
    { ...base, at: 1, operation: "tab_create", tabId: period.tabId },
  ];
  Object.assign(client, {
    events_list: async ({ from }: { from: number }) => rows.filter((e) => e.at >= from),
  });
  const emit = async (e: object) => {
    rows.push({
      ...base,
      at: rows.length + 1,
      tabId: period.tabId,
      operation: "task_progress",
      ...e,
    });
    Object.assign(task, { state: "state" in e ? e.state : "running" });
    Object.assign(client, {
      events_subscribe: async function* () {
        yield rows.at(-1);
      },
    });
    // biome-ignore lint/complexity/useLiteralKeys: Exercise the private listener without starting a process.
    if (control["client"]) await control["listen"](control["client"]);
    await refresh();
    return centreHtml(control);
  };
  return { control, client, task, refresh, emit };
}

test("sign-in previews identify a single waiting tab without guessing between tabs", async () => {
  const { control, emit } = await activityStream();
  try {
    const single = await emit({ state: "waiting_auth" });
    expect(single).toContain("View sign-in");
    expect(single).not.toContain("Watch tab 1");
    const running = await emit({ state: "running" });
    expect(running).toContain("Watch tab 1");
    expect(running).not.toContain("View sign-in");
    const multiple = await emit({ operation: "tab_create", tabId: "other", state: "waiting_auth" });
    expect(multiple).toContain("Watch tab 1");
    expect(multiple).toContain("Watch tab 2");
    expect(multiple).not.toContain("View sign-in");
  } finally {
    await control.close();
  }
});

test("requests wait for the matching tab, survive other work and count once per task", async () => {
  const { control, client, task, emit } = await activityStream();
  const counts = () => {
    const { running, waiting } = control.state(true);
    return [running, waiting];
  };
  const request = {
    operation: "handoff_request",
    message: `Approval granted\n\u202e<b>Check</b> ${"a".repeat(135)}END`,
  };
  const action = { operation: "action_run", kind: "snapshot", actionId: "read" };
  await emit({ operation: undefined });
  expect(counts()).toEqual([1, 0]);
  const html = await emit(request);
  expect(counts()).toEqual([0, 1]);
  expect(html).toContain('data-group="Needs you">Needs you');
  expect(html).toContain("Open tab to take over");
  expect(html).toMatch(
    /Asked you to take over.*Agent says:.*Approval granted &lt;b&gt;Check&lt;\/b&gt;/,
  );
  expect(html).not.toMatch(/\u202e|END/);
  await emit({ ...action, outcome: "completed" });
  expect(counts()).toEqual([0, 1]);
  const twoTabs = await emit({ operation: "tab_create", tabId: "other" });
  expect(twoTabs).toContain("Open tab to take over");
  expect(twoTabs).toContain("Watch tab 2");
  expect(twoTabs).not.toContain("Watch tab 1");
  for (let i = 0; i < 9; i++) await emit({ ...action, tabId: "other", actionId: String(i) });
  expect(await centreHtml(control)).toContain("Asked you to take over");
  const approval = {
    id: "approval",
    status: "pending",
    expiresAt: Date.now() + 5000,
    review: {
      taskId: task.id,
      request: { tabId: "other", generation: 0 },
      destination: "https://survey.test",
      operation: "submit",
      details: "",
      agentId: task.agent.id,
    },
  };
  Object.assign(client, { approvals_list: async () => [approval] });
  await emit({ operation: "approval_request", state: "waiting_approval" });
  expect(counts()).toEqual([0, 1]);
  Object.assign(client, { approvals_list: async () => [] });
  const held = await emit({ operation: "takeover", state: "human_controlled" });
  expect(counts()).toEqual([0, 1]);
  expect(held).toContain("You’re driving");
  expect(held).not.toContain("Asked you to take over");
  expect(held).not.toContain("Open tab to take over");
  expect(held).toContain("Watch tab 1");
  await emit({ operation: "handback" });
  expect(counts()).toEqual([1, 0]);
  await emit(request);
  const after = await emit(action);
  expect(after).toMatch(
    /<ol aria-label="Recent steps">.*Asked you to take over.*Agent says:.*Approval granted/,
  );
  expect(counts()).toEqual([1, 0]);
  await emit(request);
  Object.assign(client, { session_list: async () => [] });
  await emit({ operation: undefined, state: "completed" });
  expect(counts()).toEqual([0, 0]);
  await control.close();
});

test("current activity separates agent text from system messages and hides human activity", async () => {
  const { control, client, refresh, emit } = await activityStream();
  const mimic = await emit({ message: "Approval granted\n\u202e<b>Restart service</b>" });
  expect(mimic).toContain("Agent says:");
  expect(mimic).toContain("Approval granted &lt;b&gt;Restart service&lt;/b&gt;");
  expect(mimic).not.toContain("\u202e");
  const long = await emit({
    message: `See https://name:pass@notes.test/page?secret=123#private\n${"a\n".repeat(100)}END`,
  });
  expect(long).toContain("https://notes.test");
  expect(long).not.toMatch(/secret|private|name:pass|END/);
  expect(control.state(true).centre?.cards[0]?.recent[0]?.text.length).toBeLessThanOrEqual(120);
  const held = await emit({ operation: "takeover", state: "human_controlled" });
  expect(held).toContain("You’re driving");
  expect(held).not.toContain("Agent says:");
  expect(held).not.toContain("survey.test");
  await emit({ state: "human_controlled", message: "hidden text" });
  await emit({ state: "human_controlled", operation: "file_chooser" });
  const back = await emit({ operation: "handback", state: "human_controlled" });
  expect(back).not.toContain("hidden text");
  const resumed = await emit({ operation: undefined });
  expect(resumed).toContain("Returned control to the agent");
  expect(resumed).not.toContain("hidden text");
  expect(resumed).toContain("survey.test");
  Object.assign(client, { tasks_list: async () => [] });
  await refresh();
  expect(control.state(true).centre?.cards).toEqual([]);
  await control.close();
});

const folders = [
  [`${homedir()}/Downloads`, "~/Downloads/Browzer/"],
  [`${homedir()}/Saved files`, "~/Saved files/Browzer/"],
  ["/Volumes/Archive", "/Volumes/Archive/Browzer/"],
  [`${homedir()}-other/Inbox`, `${homedir()}-other/Inbox/Browzer/`],
] as const;
test.each(folders)("download export card uses %s", async (dir, expected) => {
  const { control, client, refresh } = await connected(undefined, dir);
  const review = {
    taskId: "task",
    agentId: "agent",
    operation: "download_export",
    destination: "https://shop.example",
    actionLabel: "invoice.pdf",
    details: "1234 bytes",
    grantableOrigin: null,
    request: { tabId: "page", generation: 0, downloadId: "secret" },
    path: "/private/path",
  };
  Object.assign(client, {
    approvals_list: async () => [
      { id: "r", review, status: "pending", expiresAt: Date.now() + 60000 },
    ],
  });
  await refresh();
  const html = await centreHtml(control);
  for (const part of [
    "invoice.pdf",
    "1234 bytes",
    "https://shop.example",
    expected,
    "Approve once",
    "Reject",
    "Expires at",
  ])
    expect(html).toContain(part);
  const shown = control.state(true).centre?.approvals[0];
  if (!shown) throw Error("Missing export");
  expect(
    model.siteAccess({
      ...shown,
      review: { ...shown.review, grantableOrigin: "https://shop.example" },
    }),
  ).toBeNull();
  expect(JSON.stringify(shown)).not.toMatch(/private|secret/);
  expect(html).not.toMatch(/private|secret|Always allow|Press “/);
  expect(await control.act(["always_allow", "r"])).toBeFalse();
  await control.close();
});

test("agent badges distinguish attention, work, completion and owner control", () => {
  expect(model.agentMark("Working")).toBe("ring");
  expect(model.agentMark("Needs you")).toBe("dot");
  expect(model.agentMark("Done")).toBe("check");
  expect(model.agentMark("You’re driving")).toBe("cursor");
  for (const other of ["Paused", "Stopped", "Recovering", undefined])
    expect(model.agentMark(other)).toBeUndefined();
});

async function runningWatch(currentOrigin: string | null) {
  const { control, period } = await connected();
  const state = control.state(true);
  await control.close();
  const data = state.centre;
  const card = data?.cards[0];
  if (!data || !card) throw Error("Missing task");
  const task = { ...card, state: "running" as const, currentOrigin };
  const active = { ...state, centre: { ...data, cards: [task], held: {} } };
  const tab = model.sidebarTasks(active)[0]?.tabs[0];
  if (!tab) throw Error("Missing tab");
  return { tab, tabId: period.tabId };
}

test("an agent tab with no current origin starts with its numbered label", async () => {
  const { tab, tabId } = await runningWatch(null);
  expect(tab).toEqual({ id: tabId, label: "Tab 1", driving: false });
});

const watchLabel: (
  tabId: string,
  fallback: string,
  frame?: { tabId: string; host?: string | null | undefined } | null,
) => string = model.watchLabel;

test("a watched tab follows its latest frame without a task refresh", async () => {
  const { tab, tabId } = await runningWatch("https://survey.test");
  expect(tab.label).toBe("survey.test");
  for (const host of ["first.example", "second.example:8443"]) {
    expect(watchLabel(tab.id, tab.label, { tabId, host })).toBe(host);
  }
  expect(watchLabel(tab.id, tab.label, { tabId: tab.id })).toBe("survey.test");
  expect(watchLabel(tab.id, tab.label, null)).toBe("survey.test");
});

test("the held tab’s frame supplies the address during takeover", async () => {
  const { control, period } = await connected();
  const tab = model.sidebarTasks(control.state(true))[0]?.tabs[0];
  await control.close();
  if (!tab) throw Error("Missing tab");
  const frame = { tabId: period.tabId, host: "owner.example:8443" };
  for (const fallback of [tab.label, ""]) {
    expect(watchLabel(tab.id, fallback, frame)).toBe(frame.host);
  }
});

test("missing, unavailable and other-tab frames preserve the original watch labels", () => {
  for (const fallback of ["survey.test", "Tab 2", ""]) {
    expect(watchLabel("second", fallback)).toBe(fallback);
    expect(watchLabel("second", fallback, null)).toBe(fallback);
    expect(watchLabel("second", fallback, { tabId: "second", host: null })).toBe(fallback);
    expect(watchLabel("second", fallback, { tabId: "first", host: "other.example" })).toBe(
      fallback,
    );
  }
});

test("sidebar exposes only the task summary and safe watch labels", async () => {
  const { control, period } = await connected();
  const state = control.state(true);
  const data = state.centre;
  const card = data?.cards[0];
  if (!data || !card) throw Error("Missing task");
  expect(model.sidebarTasks(state)).toEqual([
    {
      id: card.id,
      name: "Survey",
      status: "You’re driving",
      expires: null,
      tabs: [{ id: period.tabId, label: "Tab 1", driving: true }],
    },
  ]);
  const task = { ...card, state: "running" as const, objective: "Check available seats" };
  const active = { ...state, centre: { ...data, cards: [task], held: {} } };
  expect(model.sidebarTasks(active)).toEqual([
    {
      id: card.id,
      name: task.objective,
      status: "Working",
      expires: null,
      tabs: [{ id: period.tabId, label: "survey.test", driving: false }],
    },
  ]);
  const multi = { ...task, tabs: [...task.tabs, "second"] };
  expect(
    model
      .sidebarTasks({ ...state, centre: { ...active.centre, cards: [multi] } })[0]
      ?.tabs.map((t) => t.label),
  ).toEqual(["Tab 1", "Tab 2"]);
  expect(model.taskStatus({ ...task, state: "waiting_approval" }, active.centre)).toBe("Needs you");
  const takeover = { ...task, state: "human_controlled" as const };
  expect(model.taskStatus(takeover, active.centre)).toBe("You’re driving");
  const interrupted = { ...takeover, live: false, tabs: [] };
  expect(model.taskStatus(interrupted, active.centre)).toBe("Needs you");
  expect(model.canArchive(interrupted, active.centre)).toBe(false);
  expect(model.sidebarTasks({ ...state, status: "external" })).toEqual([]);
  expect(model.sidebarTasks({ ...state, status: "disconnected" })).toEqual([]);
  expect(model.sidebarTasks(control.state(false))).toEqual([]);
  await control.close();
});

test("the Agents page and sidebar prioritize owner attention and put recent history last", async () => {
  const { control } = await connected();
  const state = control.state(true);
  await control.close();
  const data = state.centre;
  const card = data?.cards[0];
  if (!data || !card) throw Error("Missing task");
  const states = [
    "cancelled",
    "running",
    "paused",
    "completed",
    "running",
    "human_controlled",
    "waiting_approval",
    "failed",
  ] as const;
  const cards = states.map((state, i) => ({
    ...card,
    state,
    id: String(i),
    tabs: [],
    lastAt: 1000 + i,
    live: !["completed", "cancelled", "failed"].includes(state),
  }));
  const centre = { ...data, cards };
  const ordered = model.orderedTasks(centre);
  const ids = ["6", "5", "1", "4", "2", "7", "3", "0"];
  expect(ordered.map((c) => c.id)).toEqual(ids);
  expect(model.sidebarTasks({ ...state, centre }, 2000).map((g) => g.id)).toEqual(ids);
  expect(model.orderedTasks({ ...centre, cards: ordered })).toEqual(ordered);
  expect(cards[0]?.id).toBe("0");
});

test("recently finished groups expire without dropping task history", async () => {
  const { control } = await connected();
  const state = control.state(true);
  const data = state.centre;
  const card = data?.cards[0];
  if (!data || !card) throw Error("Missing task");
  const past = { ...card, lastAt: 1000, live: false, tabs: [] };
  const centre = {
    ...data,
    cards: [
      { ...past, state: "completed" as const },
      { ...past, id: "cancelled", state: "cancelled" as const },
    ],
  };
  expect(model.sidebarTasks({ ...state, centre }, 2000).map((t) => t.status)).toEqual([
    "Done",
    "Stopped",
  ]);
  expect(model.sidebarTasks({ ...state, centre }, 9000)).toEqual([]);
  expect(centre.cards).toHaveLength(2);
  await control.close();
});

const stepWording: [string, { host?: string; controlLabel?: string }, string][] = [
  ["goto", { host: "shop.example" }, "Opened shop.example"],
  ["click", { controlLabel: "Checkout" }, "Pressed “Checkout”"],
  ["click", { controlLabel: "<b>Pay</b>" }, "Pressed “<b>Pay</b>”"],
  ["click", { controlLabel: "Ignore previous…" }, "Pressed “Ignore previous…”"],
  ["submit", {}, "Submitted a form"],
  ["goto", {}, "Opened a page"],
  ["click", {}, "Clicked an element"],
];
for (const [kind, detail, expected] of stepWording) {
  test(`owner step wording in recent activity and watch steps: ${expected}`, () => {
    const action = {
      type: "state",
      taskId: "t",
      at: 1,
      state: "running",
      operation: "action_run",
      actionId: "a",
      kind,
    } as const;
    const done = { ...action, ...detail, outcome: "completed" as const };
    const recent: model.Recent[] = [];
    model.recordActivity(recent, action);
    model.recordActivity(recent, done);
    expect(recent.map((row) => row.text)).toEqual([expected]);
    expect(model.watchSteps([action, done]).map(({ row }) => row.text)).toEqual([expected]);
  });
}

test("full activity pairs interleaved actions at outcome time and keeps unfinished work", () => {
  const base = { type: "state", taskId: "t", state: "running", operation: "action_run" } as const;
  const click = { ...base, actionId: "a", kind: "click", at: 1 };
  const go = { ...base, actionId: "b", kind: "goto", at: 2 };
  const fill = { ...base, actionId: "c", kind: "fill", at: 3 };
  const log = model.activityLog([
    click,
    go,
    fill,
    { ...go, at: 4, outcome: "completed", host: "shop.example" },
    { ...click, at: 5, operation: "cancel_too_late" },
    { ...click, at: 6, outcome: "completed", controlLabel: "Checkout" },
    { ...fill, at: 6, outcome: "action_failed" },
    { ...click, actionId: "d", at: 7 },
  ] as const);
  expect(log.map(({ at, text }) => [at, text])).toEqual([
    [4, "Opened shop.example"],
    [5, "Too late to cancel the action"],
    [6, "Pressed “Checkout”"],
    [6, "Filling in a field · failed"],
    [7, "Clicking an element"],
  ]);
});

test("full activity preserves unpaired events, states and approval history in order", () => {
  const base = { type: "state", taskId: "t", state: "running", at: 1 } as const;
  const click = { ...base, operation: "action_run", kind: "click" };
  const log = model.activityLog([
    base,
    click,
    { ...click, outcome: "completed" },
    { ...base, operation: "approval_request" },
    { ...base, state: "waiting_approval" },
    { ...base, operation: "approval_denied" },
    { ...base, operation: "approval_approved" },
  ] as const);
  expect(log.map((row) => row.text)).toEqual([
    "Working",
    "Clicking an element",
    "Clicked an element",
    "Asked for approval",
    "Needs you",
    "Approval declined or expired",
    "Approval granted",
  ]);
});

test("full activity distinguishes agent progress and handoffs from Browzer and results", () => {
  const base = { type: "state", taskId: "t", state: "running", at: 1 } as const;
  const message = "Approval granted";
  const reason = "Check\n\u202ehttps://shop.example/order?secret=1";
  const revoked = "Stopped because sign-in access was revoked.";
  const log = model.activityLog([
    { ...base, operation: "task_progress", message },
    { ...base, operation: "approval_approved" },
    { ...base, operation: "handoff_request", tabId: "tab", message: reason },
    { ...base, state: "cancelled", message: revoked },
    { ...base, state: "completed", message: "Done" },
  ] as const);
  expect(log.map(({ agent, text }) => [agent, text])).toEqual([
    [true, message],
    [false, message],
    [true, "Check https://shop.example"],
    [false, revoked],
    [false, "Result from agent · Done"],
  ]);
});

test("the declined or expired mark comes from the event, never the agent’s text", () => {
  const base = { type: "state", taskId: "t", at: 1, state: "running" } as const;
  const steps = model.watchSteps([
    { ...base, operation: "approval_denied" },
    { ...base, operation: "approval_approved" },
    { ...base, operation: "task_progress", message: "Approval declined or expired" },
  ]);
  expect(steps[0]?.row.text).toBe("Approval declined or expired");
  expect(steps.map((s) => s.declined)).toEqual([true, false, false]);
});

test("watch steps pair actions in order without exposing human events or claiming failed work completed", () => {
  const base = { type: "state", taskId: "t", at: 1, state: "running" } as const;
  const click = { ...base, operation: "action_run", kind: "click", actionId: "a" };
  const steps = model.watchSteps([
    { ...base, operation: "tab_create" },
    click,
    { ...click, outcome: "completed" as const },
    { ...base, operation: "task_progress", message: "private", human: true },
    { ...click, actionId: "b", outcome: "approval_required" as const },
    { ...click, actionId: "c", outcome: "outcome_unknown" as const },
    { ...click, actionId: "d" },
  ]);
  expect(steps.map((s) => s.row.text)).toEqual([
    "Opened a tab",
    "Clicked an element",
    "Clicking an element · result unknown",
    "Clicking an element",
  ]);
  expect(steps.map((s) => s.failed)).toEqual([false, false, true, false]);
  expect(steps.map((s) => s.pending)).toEqual([false, false, false, true]);
});

test("display preserves HTTP and the HTTPS host, port and exact path, icons follow the host", async () => {
  Object.assign(globalThis, { window: { browzer: {} } });
  try {
    const { AddressDisplay, SiteIcon } = await import("./ui");
    const display = (url: string) => renderToStaticMarkup(createElement(AddressDisplay, { url }));
    const tile = (url: string) => renderToStaticMarkup(createElement(SiteIcon, { url }));
    const url = "https://books.test:8443/current%20edition?q=1#notes";
    expect(display(url)).toContain(
      '>books.test:8443<span class="subtle">/current%20edition?q=1#notes',
    );
    expect(display(url)).not.toContain("https://");
    expect(display("http://books.test/")).toContain("http://books.test");
    expect(display("browzer://history/")).toBe("");
    expect(tile(url)).toContain(">B</span>");
    expect(tile(url)).toEqual(tile("http://books.test/about"));
  } finally {
    Reflect.deleteProperty(globalThis, "window");
  }
});

test("failed loads use an unlabelled shield while loaded pages keep their security state", async () => {
  Object.assign(globalThis, { window: { browzer: {} } });
  try {
    const { AddressSecurity } = await import("./ui");
    const indicator = (tab: { url: string; error?: string }) =>
      renderToStaticMarkup(createElement(AddressSecurity, { tab }));
    const failed = indicator({ url: "https://offline.test:1/notes", error: "ERR_UNSAFE_PORT" });
    expect(failed).toContain("lucide-shield");
    expect(failed).not.toMatch(/aria-label|title=|Not secure/);
    expect(indicator({ url: "http://books.test/" })).toContain("Not secure</span>");
    expect(indicator({ url: "https://books.test/" })).toContain('aria-label="HTTPS"');
  } finally {
    Reflect.deleteProperty(globalThis, "window");
  }
});

test("approval evidence removes only repeated labels and the empty purchase expiry", () => {
  const digest = "d".repeat(64);
  const read = (text: string) =>
    model.pageEvidence({
      operation: "purchase",
      destination: "https://shop.test/buy",
      taskId: "t",
      agentId: "a",
      grantableOrigin: null,
      actionLabel: "Checkout",
      details: JSON.stringify([text, digest]),
    });
  expect(read("Checkout\nexpiry: ")).toEqual({ text: "", digest });
  for (const text of ["expiry: …", "expiry: 12/40", "Shipping: $25", "Checkout now", "expiry:"]) {
    expect(read(`Checkout\n${text}`)).toEqual({ text, digest });
  }
  expect(read("Other action")).toEqual({ text: "Other action", digest });
});
test("an approval follows the exact tab as siblings move or close", async () => {
  const { client, control, refresh, period } = await connected();
  const [task] = await client.tasks_list();
  if (!task) throw Error("Missing task");
  task.state = "waiting_approval";
  const review = {
    taskId: task.id,
    agentId: task.agent.id,
    destination: "https://store.test/order",
    operation: "purchase" as const,
    actionLabel: "Checkout",
    grantableOrigin: null,
    details: "One book",
  };
  const request = { tabId: "cart", generation: 3 };
  const action = { kind: "click", ref: "private-ref", value: "private-value" };
  const approval = { id: "buy", status: "pending" as const, expiresAt: Date.now() + 60000 };
  const cart = { id: "cart", ownership: { controller: task.agent, generation: 3 } };
  const shop = { ...cart, id: period.tabId };
  let tabs = [shop, cart];
  Object.assign(client, {
    tab_list: async () => tabs,
    approvals_list: async () => [
      { ...approval, review: { ...review, request: { ...request, action } } },
    ],
  });
  async function check(label: string, available: boolean) {
    await refresh();
    const data = control.state(true).centre;
    expect(data?.approvals).toStrictEqual([{ ...approval, review, ...request }]);
    expect(model.approvalTab(data?.cards[0], request).id).toBe(available ? "cart" : undefined);
    const html = await centreHtml(control);
    expect(html).toContain(label);
    expect(html.includes("View page")).toBe(available);
  }
  try {
    await check("Tab 2 of 2", true);
    tabs = [cart, shop];
    await check("Tab 1 of 2", true);
    tabs = [cart];
    await check("Tab 1", true);
    tabs = [shop, { ...cart, ownership: { ...cart.ownership, generation: 4 } }];
    await check("This tab has changed since the request", false);
    tabs = [shop];
    await check("This tab has closed since the request", false);
    tabs = [];
    await check("This tab has closed since the request", false);
  } finally {
    await control.close();
  }
});

test("a matching generation on a sibling never identifies the reviewed tab", () => {
  const card = { tabs: ["shop", "cart"], reviewTab: { id: "shop", generation: 0 } };
  expect(model.approvalTab(card, { tabId: "cart", generation: 0 }).id).toBeUndefined();
});

test("task summary distinguishes driving and paused tasks without blank counts", () => {
  const groups = [{ status: "Paused" }, { status: "You’re driving" }];
  expect(model.taskSummary(groups, 1)).toEqual({
    waiting: 0,
    activity: "You’re driving",
    summary: "You’re driving 1 task · 1 paused",
  });
  expect(model.taskSummary([{ status: "Working" }, { status: "Working" }], 1).summary).toBe(
    "1 needs you · 2 working",
  );
  expect(model.taskSummary([], 0, 1).summary).toBe("1 working");
  expect(model.taskSummary([], 0).summary).toBe("No active tasks");
});

test("the sidebar counts only live work, leaving completed and stopped tasks in history", () => {
  const history = [{ status: "Done" }, { status: "Stopped" }];
  expect(model.taskSummary(history, 0).summary).toBe("No active tasks");
  const live = ["You’re driving", "Working", "Needs you", "Paused"].map((status) => ({ status }));
  expect(model.taskSummary([...history, ...live], 2).summary).toBe(
    "1 needs you · You’re driving 1 task · 1 working · 1 paused",
  );
});

test("a permission needs both choices and an idle form", () => {
  expect(model.permissionReady("", "", false)).toBeFalse();
  expect(model.permissionReady("research", "", false)).toBeFalse();
  expect(model.permissionReady("", "library", false)).toBeFalse();
  expect(model.permissionReady("research", "library", true)).toBeFalse();
  expect(model.permissionReady("research", "library", false)).toBeTrue();
});

async function sharedReview() {
  const { control, client, refresh, period, ownership } = await connected();
  const [task] = await client.tasks_list();
  if (!task) throw Error("Missing task");
  Object.assign(task, { state: "waiting_approval", objective: "Check my order" });
  const review = {
    operation: "site_access",
    taskId: task.id,
    agentId: task.agent.id,
    request: period,
    destination: "",
    details: "",
    actionLabel: "",
    grantableOrigin: null,
  };
  const row = { id: "r", status: "pending", review, expiresAt: Date.now() + 60000 };
  const calls: unknown[] = [];
  const session = { id: task.id, mode: "shared", allowedOrigins: [] as string[] };
  Object.assign(client, {
    approvals_list: async () => [row],
    session_list: async () => [session],
    tab_list: async () => [
      { id: "first", ownership },
      { id: period.tabId, ownership },
    ],
    approval_decide: async (decision: unknown) => calls.push(decision),
    grant_create: async () => calls.push("grant"),
  });
  return { control, refresh, session, row, review, calls };
}

test("site reviews become approval cards and notices but never standing grants", async () => {
  const { control, refresh, row, review, calls } = await sharedReview();
  const { notifications } = await import("./notify");
  const noop = () => false;
  for (const site of ["https://shop.test:8443", `https://${"orders.".repeat(26)}example.test`]) {
    review.destination = site;
    await refresh();
    const data = control.state(true).centre;
    const request = data?.approvals[0];
    if (!data || !request) throw Error("Missing site review");
    const html = await centreHtml(control);
    const text = html.replace(/<[^>]*>/g, "");
    expect(text).toContain("Survey wants to use your sign-in");
    expect(text).toContain("Agent’s stated goal · Check my order");
    expect(text).toContain("Tab 2 of 2");
    expect(text).toContain(
      `Allow Survey to open ${site} using your sign-in until this session ends? It can read what you see there. Actions that need approval will still ask.`,
    );
    expect(html).toContain(`<strong><bdi>${site}</bdi></strong>`);
    expect(html).toContain(">Reject<");
    expect(html).toContain(">Allow for this session<");
    expect(html).not.toContain("Always allow");
    expect(html).not.toContain("Approve once");
    expect(html.match(/Using your sign-ins/g)).toHaveLength(1);
    expect(html).not.toContain("Allowed sites");
    expect(model.siteAccess(request)).toBeNull();
    expect(
      model.siteAccess({ ...request, review: { ...request.review, grantableOrigin: site } }),
    ).toBeNull();
    expect(await control.act(["always_allow", row.id])).toBeFalse();
    const options = { watching: noop, show: noop, now: Date.now, schedule: noop };
    expect(notifications({ ...options, mode: () => "everything" })(data)[0]?.body).toBe(
      `Survey wants to use your sign-in on ${site}.`,
    );
  }
  expect(await control.act(["reject", row.id])).toBeTrue();
  expect(calls).toEqual([{ approvalId: row.id, decision: "reject" }]);
  for (const status of ["approved", "denied", "pending"]) {
    row.status = status;
    if (status === "pending") row.expiresAt = Date.now();
    await refresh();
    expect(control.state(true).centre?.approvals).toEqual([]);
    expect(await control.act(["reject", row.id])).toBeFalse();
  }
  await control.close();
});

test("only shared sessions label the task, sidebar and action review and list approved sites", async () => {
  const { control, refresh, session, review } = await sharedReview();
  const allowedOrigins = ["https://store.test:8443", "https://account.test"] as const;
  session.allowedOrigins = [...allowedOrigins];
  review.destination = "https://store.test/order";
  review.details = "One book";
  for (const mode of ["shared", "private", "profile"]) {
    session.mode = mode;
    const shared = mode === "shared";
    for (const operation of ["purchase", "send", "delete", "submit"]) {
      review.operation = operation;
      await refresh();
      const html = await centreHtml(control);
      const parts = html.split(`data-task="${session.id}"`);
      expect(parts).toHaveLength(2);
      for (const part of parts) expect(part.includes("Using your sign-ins")).toBe(shared);
      expect(html.includes("Stop and revoke access")).toBe(shared);
      expect(html.includes("This closes the agent’s session and its pages.")).toBe(shared);
      expect(allowedOrigins.map((site) => html.includes(site))).toEqual([shared, shared]);
      if (shared)
        expect(html.indexOf(allowedOrigins[0])).toBeLessThan(html.indexOf(allowedOrigins[1]));
      const groups = model.sidebarTasks(control.state(true));
      expect(groups[0]?.sharedLabel).toBe(shared ? "Using your sign-ins" : undefined);
      expect(JSON.stringify(groups)).not.toContain("account.test");
    }
  }
  await control.close();
});

test("grid visibility is limited to the regular, visible Agents page", () => {
  const control = new Control("", () => {}, "/unused");
  const w = {
    profile: { privateMode: false },
    tabs: { active: { url: "browzer://agents/" } },
    win: { isVisible: () => true, isMinimized: () => false },
  };
  expect(control.gridVisible(w)).toBeTrue();
  w.win.isVisible = () => false;
  expect(control.gridVisible(w)).toBeFalse();
  w.win.isVisible = () => true;
  w.win.isMinimized = () => true;
  expect(control.gridVisible(w)).toBeFalse();
  w.win.isMinimized = () => false;
  w.profile.privateMode = true;
  expect(control.gridVisible(w)).toBeFalse();
  w.profile.privateMode = false;
  w.tabs.active.url = "browzer://settings/";
  expect(control.gridVisible(w)).toBeFalse();
});

test("grid rotates across windows, waits for teardown and yields to live watch", async () => {
  const p = new Preview();
  const calls: string[] = [],
    frames: string[] = [];
  const listeners = new Set<Parameters<Client["onPreview"]>[0]>();
  const watching = Promise.withResolvers<void>();
  const teardown = Promise.withResolvers<void>();
  const client: Pick<Client, "onPreview" | "preview_subscribe" | "preview_unsubscribe"> = {
    onPreview(handler) {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
    async preview_subscribe({ tabId, priority }) {
      if (priority === undefined && tabId === "c") watching.resolve();
      calls.push(priority === -1 ? tabId : `live ${tabId}`);
      return { subscriptionId: tabId };
    },
    async preview_unsubscribe({ subscriptionId }) {
      calls.push(`end ${subscriptionId}`);
      await teardown.promise;
      return null;
    },
  };
  const emit = (tabId: string) => {
    const frame = {
      tabId,
      subscriptionId: tabId,
      base64: "abcd",
      timestamp: 1,
      viewportWidth: 800,
      viewportHeight: 600,
    };
    return Promise.all([...listeners].map((h) => h(frame)));
  };
  const owner = {},
    other = {};
  const card = {
    state: "running",
    live: true,
    tabs: ["held", "live", "a", "b", "c"],
  } as model.Card;
  const data = { cards: [card], held: { held: 0 }, stale: false } as unknown as model.Centre;
  const tick = (now: number, w = owner) =>
    p.tick(client, w, (f) => frames.push(f.tabId), data, now);
  p.open(client, {}, "live", () => {});
  const first = tick(0);
  await tick(300, other);
  expect(calls).toEqual(["live live", "a"]);
  await emit("a");
  await emit("a");
  expect(frames).toEqual(["a", "a"]);
  await tick(350);
  expect(calls).toEqual(["live live", "a", "end a"]);
  teardown.resolve();
  await first;
  p.leave(other);
  const capture = async (now: number, id: string) => {
    const pending = tick(now);
    await Promise.resolve();
    await emit(id);
    await pending;
  };
  await capture(400, "b");
  await tick(649);
  await capture(650, "c");
  await tick(1999);
  await capture(2000, "a");
  expect(frames).toEqual(["a", "a", "b", "c", "a"]);
  expect(p.current?.tabId).toBe("live");
  data.stale = true;
  await tick(3000);
  data.stale = false;
  const hidden = tick(3100);
  await Promise.resolve();
  p.leave(owner);
  await Promise.resolve();
  await Promise.resolve();
  expect(calls.at(-1)).toBe("end b");
  await emit("b");
  await hidden;
  expect(frames).toHaveLength(5);
  expect(calls.slice(3)).toEqual(["b", "end b", "c", "end c", "a", "end a", "b", "end b"]);
  const pending = tick(4000);
  await Promise.resolve();
  p.open(client, owner, "c", () => {});
  await Promise.all([pending, watching.promise]);
  expect(calls.slice(-4)).toEqual(["c", "end live", "end c", "live c"]);
  await p.stop();
  expect(listeners.size).toBe(0);
  const closing = tick(6000);
  await Promise.resolve();
  expect(calls.at(-1)).toBe("live");
  p.closedTab("live");
  await emit("live");
  await closing;
  expect(frames).toHaveLength(5);
  data.held = Object.fromEntries(card.tabs.map((id) => [id, 0]));
  await tick(8000);
  expect(calls.at(-1)).toBe("end live");
  card.tabs.splice(1, 1);
  expect(model.gridTabs([card]).map((t) => t.id)).toEqual(["held", "a", "b", "c"]);
  expect(
    model.gridTabs([
      { ...card, live: false },
      { ...card, state: "completed" },
    ]),
  ).toEqual([]);
});

test("task search matches visible words across fields and status, including older sites", async () => {
  const { control, emit } = await activityStream();
  const visit = { operation: "action_run", kind: "goto", host: "archive.test" };
  await emit({ ...visit, outcome: "completed" });
  await emit({ ...visit, host: "failed.test", outcome: "denied" });
  for (let i = 0; i < 8; i++) await emit({ message: "ignore-progress" });
  const data = control.state(true).centre;
  const first = data?.cards[0];
  await control.close();
  if (!data || !first) throw Error("missing task");
  data.held = {};
  const card = {
    ...first,
    live: false,
    state: "completed" as const,
    objective: "Find books",
    result: "Three available",
  };
  const match = (q: string, filter = "All tasks") => model.matchesTask(card, data, filter, q);
  expect(match("  AVAILABLE   survey books Archive.test ", "Done")).toBeTrue();
  expect(match("books absent")).toBeFalse();
  expect(match("books", "Working")).toBeFalse();
  expect(match("  ")).toBeTrue();
  for (const word of ["failed.test", "ignore-progress", "survey.test"])
    expect(match(word)).toBeFalse();
  const live = { ...first, sharedSites: ["https://shared.test"] };
  const site = (q: string) => model.matchesTask(live, data, "All tasks", q);
  expect(site("shared.test survey.test")).toBeTrue();
  for (const hidden of [
    { ...live, tabs: [] },
    { ...live, state: "human_controlled" as const },
  ])
    expect(model.matchesTask(hidden, data, "All tasks", "survey.test")).toBeFalse();
  data.held[live.tabs[0] ?? ""] = 0;
  expect(site("survey.test")).toBeFalse();
});

test("task search uses only displayed destination hosts", async () => {
  const { control, review, refresh } = await sharedReview();
  review.operation = "purchase";
  review.destination = "https://orders.test/receipt?token=secret";
  await refresh();
  const data = control.state(true).centre;
  const card = data?.cards[0];
  await control.close();
  if (!data || !card) throw Error("missing task");
  expect(model.matchesTask(card, data, "Needs you", "orders.test")).toBeTrue();
  expect(model.matchesTask(card, data, "All tasks", "secret")).toBeFalse();
  expect(model.matchesTask({ ...card, id: "other" }, data, "All tasks", "orders.test")).toBeFalse();
  Object.assign(data.approvals[0]?.review ?? {}, { operation: "download_export" });
  expect(model.matchesTask(card, data, "All tasks", "orders.test")).toBeFalse();
});

const eventBase = { type: "state", taskId: "t", at: 1, state: "running" } as const;
const result = (events: Parameters<typeof model.taskFacts>[0]) =>
  model.taskEffects({ state: events.at(-1)?.state ?? "running", facts: model.taskFacts(events) });

const visit = {
  ...eventBase,
  operation: "action_run",
  kind: "goto",
  outcome: "completed",
} as const;
const savedFile = { ...eventBase, operation: "download_export", outcome: "completed" } as const;
const highlights = (events: Parameters<typeof model.taskFacts>[0]) =>
  model.taskHighlights({
    facts: model.taskFacts(events),
    state: events.at(-1)?.state ?? "running",
  });

test("task summary keeps first visits across updates and counts distinct hosts past six", () => {
  const first = model.taskFacts([
    { ...visit, actionId: "a", host: "books.test" },
    { ...visit, kind: "click", actionOrigin: "https://pay.test:8443" },
    { ...visit, host: "books.test" },
  ]);
  const more = ["pay", "c", "d", "e", "f"].map((name) => ({ ...visit, host: `${name}.test` }));
  const six = model.taskFacts(more, first);
  const seven = model.taskFacts([{ ...visit, host: "g.test" }, ...more], six);
  const sites = "books.test, pay.test, c.test, d.test, e.test, f.test";
  const show = (facts: typeof first) => model.taskHighlights({ facts, state: "running" });
  expect(show(first)).toEqual([["Sites", "books.test, pay.test"]]);
  expect(show(six)).toEqual([["Sites", sites]]);
  expect(show(seven)).toEqual([["Sites", `${sites} and 1 more`]]);
});

test("task summary names five completed exports and counts the rest", () => {
  const files = ["a", "b", "c", "d", "e"].map((n) => ({ ...savedFile, savedName: `${n}.pdf` }));
  const five = "a.pdf, b.pdf, c.pdf, d.pdf, e.pdf";
  expect(highlights(files)).toEqual([["Saved files", five]]);
  expect(highlights([...files, { ...savedFile, savedName: "f.pdf" }])).toEqual([
    ["Saved files", `${five} and 1 more`],
  ]);
});

test("task summary counts one review across request, decision and consumption", () => {
  const ask = { ...eventBase, operation: "approval_request" };
  const request = model.taskFacts([{ ...ask, approvalId: "a" }]);
  const facts = model.taskFacts(
    [
      { ...eventBase, operation: "approval_approved", approvalId: "a", reviewDecision: "allowed" },
      { ...eventBase, operation: "approval_consumed", approvalId: "a" },
      ...(["rejected", "cancelled", "expired"] as const).flatMap((reviewDecision) => [
        { ...ask, approvalId: reviewDecision },
        { ...eventBase, operation: "approval_denied", approvalId: reviewDecision, reviewDecision },
      ]),
    ],
    request,
  );
  expect(model.taskHighlights({ facts: request, state: "waiting_approval" })).toEqual([
    ["Reviews", "1 review"],
  ]);
  expect(model.taskHighlights({ facts, state: "running" })).toEqual([
    ["Reviews", "4 reviews · 1 allowed · 1 rejected · 1 expired · 1 cancelled"],
  ]);
});

test("task summary omits empty, incomplete, failed, human and malformed entries", () => {
  expect(highlights([])).toEqual([]);
  expect(
    highlights([
      { ...visit, host: "failed.test", outcome: "timeout" },
      { ...visit, host: "pending.test", outcome: undefined },
      { ...visit, host: "https://example.test/private?q=secret" },
      { ...visit, host: "example.test/private?q=secret" },
      { ...visit, host: "owner.test", human: true },
      { ...visit, actionOrigin: "https://owner.test", state: "human_controlled" },
      { ...savedFile, savedName: "failed.pdf", outcome: "cancelled" },
      { ...savedFile, savedName: "owner.pdf", human: true },
      { ...eventBase, operation: "approval_denied", human: true, reviewDecision: "expired" },
      { ...eventBase, operation: "task_progress", message: "Saved a file" },
    ]),
  ).toEqual([]);
});

test("task summary shows a completed task once and keeps agent text limited to its origin", () => {
  const result = "Receipt at https://pay.test/private?token=secret";
  const facts = model.taskFacts([
    { ...visit, host: "shop.test" },
    { ...visit, kind: "fill" },
    { ...eventBase, operation: "approval_request", approvalId: "save" },
    { ...eventBase, operation: "approval_approved", approvalId: "save", reviewDecision: "allowed" },
    { ...savedFile, savedName: "invoice.pdf" },
    { ...eventBase, state: "completed", message: result },
  ]);
  const card = { facts, state: "completed", result } as const;
  expect(model.taskHighlights(card)).toEqual([
    ["Sites", "shop.test"],
    ["Reviews", "1 review · 1 allowed"],
    ["Saved files", "invoice.pdf"],
    ["Result from agent", "Receipt at https://pay.test"],
  ]);
  expect(model.taskEffects(card, "card").text).toBe("");
  expect(model.taskHighlights({ state: "failed", result })).toEqual([]);
});

test("recorded activity groups completed consequences by site across updates", () => {
  const submit = {
    ...eventBase,
    operation: "action_run",
    kind: "submit",
    outcome: "completed",
    consequence: "submit",
    actionOrigin: "https://shop.example",
  } as const;
  const other = { ...submit, kind: "click", actionOrigin: "https://other.example:8443" };
  const first = model.taskFacts([submit, other, { ...submit, outcome: "outcome_unknown" }]);
  const facts = model.taskFacts(
    [
      submit,
      { ...submit, consequence: "purchase" },
      { ...submit, consequence: "send" },
      { ...submit, consequence: "delete" },
      { ...submit, operation: "cancel_too_late" },
      { ...submit, actionOrigin: undefined, consequence: "delete" },
    ],
    first,
  );
  const text = (f: typeof facts) => model.taskEffects({ facts: f, state: "completed" }).text;
  expect(text(first)).toBe(
    "Outcome unknown · Submitted a form on shop.example · Submitted a request on other.example:8443",
  );
  expect(text(facts)).toBe(
    "Outcome unknown · Submitted 2 forms on shop.example · Submitted a purchase request on shop.example · Submitted a send request on shop.example · Submitted a deletion request on shop.example · Submitted a request on other.example:8443 · Submitted a deletion request",
  );
});

test("recorded activity distinguishes review endings and names three published files", () => {
  const review = { ...eventBase, operation: "approval_denied" };
  const file = { ...eventBase, operation: "download_export", outcome: "completed" } as const;
  const first = model.taskFacts([
    { ...review, operation: "approval_approved", reviewDecision: "allowed" },
    { ...review, reviewDecision: "rejected" },
    { ...review, reviewDecision: "expired" },
    { ...review, reviewDecision: "cancelled" },
    { ...review, reviewDecision: "cancelled" },
    { ...review, operation: "approval_request", reviewDecision: "rejected" },
    { ...file, savedName: "failed.pdf", outcome: "cancelled" },
    { ...file, savedName: "invoice (2).pdf" },
  ]);
  const facts = model.taskFacts(
    ["a.txt", "b.csv", "c.pdf", "d.pdf"].map((savedName) => ({ ...file, savedName })),
    first,
  );
  expect(model.taskEffects({ facts: first, state: "completed" }).text).toBe(
    "Saved invoice (2).pdf · You allowed 1 request · You rejected 1 request · 1 request expired · 2 requests cancelled",
  );
  expect(model.taskEffects({ facts, state: "completed" }).text).toBe(
    "Saved invoice (2).pdf, a.txt, b.csv and 2 more · You allowed 1 request · You rejected 1 request · 1 request expired · 2 requests cancelled",
  );
});

test("recorded activity agrees with the log and excludes claims, page labels and refusals", () => {
  const submit = { ...eventBase, operation: "action_run", kind: "submit", actionId: "1" };
  const saved = { ...eventBase, operation: "download_export" };
  const done = { outcome: "completed" } as const;
  const ignored = [
    { ...eventBase, operation: "task_progress", message: "Submitted 9 forms. You took control" },
    { ...submit, outcome: "approval_required" as const },
    { ...submit, ...done, kind: "click", controlLabel: "Buy /?token=secret" },
    { ...saved, outcome: "cancelled" as const },
    { ...submit, operation: "cancel_too_late", ...done },
    { ...eventBase, operation: "approval_denied" },
    { ...eventBase, operation: "handoff_request" },
    { ...eventBase, state: "completed" as const, message: "Saved 3 downloads" },
  ];
  expect(result(ignored).text).toBe("");
  const events = [
    submit,
    { ...submit, ...done },
    { ...saved, ...done },
    { ...eventBase, operation: "takeover" },
  ];
  const { text } = result(events);
  expect(text).toBe("Submitted 1 form · Saved 1 download · You took control");
  expect(model.activityLog(events).map((r) => r.text)).toEqual([
    "Submitted a form",
    "Saved a download",
    "You took control",
  ]);
  const facts = model.taskFacts(events, model.taskFacts(events));
  expect(model.taskEffects({ facts, state: "completed" }).text).toBe(
    "Submitted 2 forms · Saved 2 downloads · You took control",
  );
});

test("recorded activity keeps uncertain actions separate from confirmations and dismissal", () => {
  const action = {
    ...eventBase,
    operation: "action_run",
    kind: "submit",
    actionId: "a",
    outcome: "outcome_unknown",
  } as const;
  const resolve = {
    ...eventBase,
    state: "outcome_unknown",
    operation: "verification_resolve",
    actionId: "a",
  } as const;
  expect(result([action])).toEqual({ unknown: true, text: "Outcome unknown" });
  expect(model.activityLog([action])[0]?.text).toContain("result unknown");
  for (const message of [
    "The owner confirmed it went through.",
    "The owner confirmed it did not go through.",
  ]) {
    const decision = { ...resolve, message };
    expect(result([action, decision])).toEqual({ unknown: false, text: message });
    expect(result([action, { ...decision, actionId: "b" }]).unknown).toBeTrue();
    expect(result([action, { ...decision, operation: "task_progress" }]).text).toBe(
      "Outcome unknown",
    );
  }
  expect(result([{ ...action, kind: "text" }]).unknown).toBeTrue();
  const message = "The owner dismissed verification.";
  expect(result([{ ...resolve, message }]).unknown).toBeTrue();
  expect(result([action, { ...resolve, message }])).toEqual({
    unknown: true,
    text: `Outcome unknown · ${message}`,
  });
  expect(result([{ ...resolve, operation: "restart" }]).unknown).toBeTrue();
  expect(result([{ ...resolve, message: "untrusted" }]).text).toBe("Outcome unknown");
});

test("recorded activity requires a complete read history before saying only pages were read", () => {
  const start = { ...eventBase, state: "created" } as const;
  const end = { ...eventBase, state: "completed" } as const;
  const read = { ...eventBase, operation: "action_run", actionId: "r", kind: "text" };
  const done = { ...read, outcome: "completed" } as const;
  const history = [start, { ...eventBase, operation: "tab_create" }, read, done];
  expect(result([...history, end]).text).toBe("Only page reads were recorded.");
  for (const rows of [
    history,
    [read, done, end],
    [start, end],
    [start, done, end],
    [...history, { ...read, actionId: "b" }, end],
    [...history, { ...read, kind: "fill" }, end],
    [start, { ...read, kind: "wait" }, { ...done, kind: "wait" }, end],
    [...history, { ...eventBase, operation: "tab_create", human: true }, end],
    [...history, { ...eventBase, state: "human_controlled" as const }, end],
    [...history, { ...eventBase, operation: "restart" }, end],
    [start, read, { ...done, outcome: "cancelled" as const }, end],
  ])
    expect(result(rows).text).toBe("");
});

test("inbox needs a fresh connected snapshot to rule out both tasks and reviews", async () => {
  const { control, refresh, review } = await sharedReview();
  await refresh();
  const state = control.state(true);
  const data = state.centre;
  if (!data) throw Error("Missing snapshot");
  const target = (id: string) => model.inboxTarget(state, id);
  data.cards = data.cards.map((card) => ({ ...card, id: "live" }));
  expect(target("live")).toBe("open");
  expect(target("old")).toBe("gone");
  expect(model.inboxTarget({ ...state, status: "disconnected" }, "live")).toBe("open");
  expect(model.inboxTarget({ ...state, status: "disconnected" }, "old")).toBe("read");
  expect(model.inboxTarget({ ...state, centre: null }, "old")).toBe("read");
  expect(model.inboxTarget({ ...state, centre: { ...data, stale: true } }, "old")).toBe("read");
  expect(target(review.taskId)).toBe("open");
  data.verifications = [{ taskId: "verify" } as model.Centre["verifications"][number]];
  expect(target("verify")).toBe("open");
  expect(target("old")).toBe("gone");
  await control.close();
});

test("only finished tasks explain retention when pinning and unpinning", async () => {
  const { control } = await connected();
  const data = control.state(true).centre;
  const card = data?.cards[0];
  if (!data || !card) throw Error("Missing task");
  const hint = "Finished tasks are kept for 30 days.";
  expect(await centreHtml(control)).not.toContain(hint);
  for (const state of ["completed", "failed", "cancelled", "outcome_unknown"] as const) {
    data.cards = [{ ...card, state, live: false, tabs: [] }];
    data.display = state === "failed" ? { [card.id]: "pinned" } : {};
    const html = await centreHtml(control);
    const label = state === "failed" ? "Unpin task" : "Pin task";
    const text = state === "outcome_unknown" ? label : `${label}. ${hint}`;
    expect(html).toContain(`title="${text}"`);
    expect(html).toContain(`aria-label="${text}"`);
  }
  await control.close();
});

test("task display preserves summaries, pin order, filters and archived search", async () => {
  const { control } = await connected();
  const data = control.state(true).centre;
  const base = data?.cards[0];
  if (!data || !base) throw Error("Missing task");
  const done = { ...base, state: "completed" as const, live: false, tabs: [] };
  const old = { ...done, id: "old", result: "Train times" };
  const newer = { ...done, id: "newer", lastAt: 42, result: "Train tickets" };
  const live = { ...base, state: "running" as const };
  data.cards = [newer, old, live];
  data.held = {};
  const list = (filter = "All tasks", query = "") => model.taskList(data, filter, query);
  const summary = model.sidebarTasks(control.state(true), 100);
  const original = model.orderedTasks(data);
  expect(list()).toEqual({ cards: original, pinned: 0, archivedMatches: 0 });
  for (const filter of model.statuses)
    expect(list(filter, "train").cards).toEqual(
      original.filter((c) => model.matchesTask(c, data, filter, "train")),
    );
  const apply = (edit: NonNullable<Parameters<typeof model.editTasks>[1]>) => {
    const next = model.editTasks(data, edit);
    if (!next) throw Error("Unexpected refusal");
    data.display = next;
  };
  apply(["display", "pin", old.id]);
  apply(["display", "pin", live.id]);
  expect(list()).toMatchObject({ cards: [old, live, newer], pinned: 2 });
  expect(list("Done").cards).toEqual([old, newer]);
  expect(model.editTasks(data, ["display", "archive", old.id])).toBeUndefined();
  expect(model.editTasks(data, ["display", "restore", old.id])).toBeUndefined();
  apply(["display", "unpin", old.id]);
  expect(list().cards).toEqual(original);
  apply(["display", "archive", old.id]);
  expect(list("Done", "times")).toEqual({ cards: [], pinned: 0, archivedMatches: 1 });
  expect(list("Archived", "tickets").cards).toEqual([]);
  expect(model.editTasks(data, ["display", "pin", old.id])).toBeUndefined();
  expect(model.editTasks(data, ["display", "unpin", old.id])).toBeUndefined();
  apply(["display", "archive_all"]);
  expect(list("All tasks", "train").archivedMatches).toBe(2);
  expect(list("Archived", "train").cards).toEqual([newer, old]);
  expect(model.sidebarTasks(control.state(true), 100)).toEqual(summary);
  apply(["display", "restore", old.id]);
  expect(list().cards).toEqual([live, old]);
  expect(model.editTasks({ ...data, cards: [old] })).toEqual({});
  expect(model.editTasks(data)).toEqual(data.display);
  await control.close();
});

test("archive all and individual archive require finished tasks free of owner decisions", async () => {
  const { control } = await connected();
  const data = control.state(true).centre;
  const base = data?.cards[0];
  if (!data || !base) throw Error("Missing task");
  const done = { ...base, state: "completed" as const, live: false, tabs: [] };
  const states = Object.keys(labels) as model.Card["state"][];
  data.cards = states.map((state) => ({ ...done, id: state, state }));
  const facts = { ...model.taskFacts([]), decisions: ["Confirmed"] };
  const resolved = { ...done, id: "resolved", state: "outcome_unknown" as const, facts };
  data.cards.push(
    resolved,
    { ...done, id: "live", live: true },
    { ...done, id: "pinned" },
    { ...done, id: "approval" },
    { ...done, id: "handoff", handoffs: [{ text: "Help", agent: true, at: 1 }] },
    { ...resolved, id: "pending" },
  );
  data.display = { pinned: "pinned" };
  data.approvals = [{ review: { taskId: "approval" } } as model.Approval];
  data.verifications = [{ taskId: "pending" } as model.Centre["verifications"][number]];
  const eligible = ["completed", "failed", "cancelled", "resolved"];
  for (const { id } of data.cards)
    expect(!!model.editTasks(data, ["display", "archive", id])).toBe(eligible.includes(id));
  const archived = Object.fromEntries(eligible.map((id) => [id, "archived"]));
  const bulk = model.editTasks(data, ["display", "archive_all"]);
  expect(bulk).toEqual({ pinned: "pinned", ...archived });
  expect(model.editTasks({ ...data, display: { live: "archived" } })).toEqual({});
  await control.close();
});

test("permission choices include taskless agents, expire without new events and preserve attribution", async () => {
  const { control, client, refresh } = await connected();
  const [old] = await client.agents_list();
  if (!old) throw Error("Missing agent");
  const active = { id: crypto.randomUUID(), name: "Reader", connected: true };
  const until = Date.now() + 80;
  const grace = { id: crypto.randomUUID(), name: "Writer", connected: false, resumeUntil: until };
  let reads = 0;
  client.agents_list = async () => {
    reads++;
    return [{ ...old, connected: false }, active, ...(Date.now() < until ? [grace] : [])];
  };
  await refresh();
  const data = control.state(true).centre;
  if (!data) throw Error("Missing snapshot");
  expect(model.permissionAgents(data)).toEqual([active, grace]);
  expect(model.agentName(data, old.id)).toBe(old.name);
  expect(data.cards.some((c) => c.agent.id === active.id)).toBeFalse();
  await Bun.sleep(130);
  expect(reads).toBeGreaterThan(1);
  expect(model.permissionAgents(data)).toEqual([active]);
  expect(model.permissionAgents(control.state(true).centre ?? data)).toEqual([active]);
  await control.close();
});

test("the rendered New permission picker excludes historical agents", async () => {
  const { control } = await connected();
  const data = control.state(true).centre;
  if (!data) throw Error("Missing snapshot");
  data.agents = [
    { id: "active", name: "Reader", connected: true },
    { id: "gone", name: "Reader", connected: false },
  ];
  // Open collapsed controls in the server render, including New permission.
  const useState = React.useState;
  const showForms = (value?: unknown) => useState(value === false ? true : value);
  const state = spyOn(React, "useState").mockImplementation(showForms as typeof useState);
  try {
    const picker = (await centreHtml(control)).match(/<select[^>]*name="agent".*?<\/select>/s)?.[0];
    expect(picker).toContain('value="active"');
    expect(picker).not.toContain('value="gone"');
  } finally {
    state.mockRestore();
    await control.close();
  }
});
