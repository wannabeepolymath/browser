import { expect, test } from "bun:test";
import { activation, activity, group, labels, pending, reviewText } from "./agent-model";
import { agentAction, promptDelay } from "./contract";
import { resolve } from "./model";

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
