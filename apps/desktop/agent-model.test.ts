import { expect, test } from "bun:test";
import type { Client } from "@pool/sdk";
import { activation, activity, group, labels, pending, point, reviewText } from "./agent-model";
import { agentAction, promptDelay, remote } from "./contract";
import { Preview } from "./control";
import { resolve } from "./model";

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

test("a file chooser can only be cancelled and select input stays scoped to the takeover", () => {
  const period = { tabId: crypto.randomUUID(), generation: 2 };
  const request = { ...period, requestId: crypto.randomUUID(), paths: null };
  expect(remote.safeParse(["files_answer", request]).success).toBeTrue();
  expect(
    remote.safeParse(["files_answer", { ...request, paths: ["/tmp/private"] }]).success,
  ).toBeFalse();
  const pick = (index: number) =>
    remote.safeParse(["human_input", { ...period, input: { kind: "select", x: 75, y: 80, index } }])
      .success;
  expect(pick(2)).toBeTrue();
  expect(pick(-1)).toBeFalse();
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
  expect(resolve("pool://agents", "DuckDuckGo")).toBe("pool://agents/");
  expect(labels.waiting_approval).toBe("Waiting on you");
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

test("the activity timeline distinguishes agent changes from task actions", () => {
  const change = { agentId: "helper", at: 100 };
  for (const operation of ["connected", "disconnected", "reconnected"] as const) {
    const event = { ...change, type: "connection", connectionId: "c", operation } as const;
    expect(activity(event)).toBe(`Agent ${operation}`);
  }
  for (const operation of ["created", "revoked", "expired", "consumed"] as const) {
    const event = { ...change, type: "grant", grantId: "g", operation } as const;
    expect(activity(event)).toBe(`Grant ${operation === "consumed" ? "used" : operation}`);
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
  ).toBe("Navigate · completed");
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
  const grant = ["grant", id, "upload", "/work/report.txt", false];
  for (const good of [
    grant,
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
  ])
    expect(agentAction.safeParse(good).success).toBeTrue();
  for (const bad of [
    ["pause"],
    ["resume", 12],
    ["approve_once", "arbitrary"],
    ["reject", id, "extra"],
    ["grant", id, "send", "resource", true],
    ["grant", id, "upload", " ", false],
    ["grant", id, "identity", "resource", "yes"],
    ["sign_in", " ", "https://example.org"],
    ["sign_in", "Work", "file:///private"],
    ["sign_in", "Work", "https://user:password@example.org/"],
    ["save_sign_in", "arbitrary"],
    [...grant, Infinity],
    ["restart", 1],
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
