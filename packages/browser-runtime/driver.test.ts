import { expect, test } from "bun:test";
import { operations } from "@browzer/protocol";
import { DestinationChanged } from "./destinations";
import { activateReviewed, type ClickFacts, clickResult, type DriverAction } from "./driver";

// @ts-expect-error No driver can execute a click without a separate inspection and expectation.
const unqualified: DriverAction = { kind: "click", ref: "r1" };
const approved: ClickFacts = {
  link: false,
  submits: true,
  method: "POST",
  payment: false,
  password: false,
  ambiguous: false,
  implicitWrite: false,
  nameConsequence: "send",
  name: "Send",
  testId: "send",
  site: "https://shop.test",
  url: "https://shop.test/cart?source=private",
  destination: "https://shop.test/pay?secret=private",
  details: "Send order, private digest",
};

function target(changes: Partial<ClickFacts> = {}) {
  const events: string[] = [];
  const guard = { refused: false };
  return {
    events,
    guard,
    mainFrame: true,
    async hover() {
      events.push("hover");
    },
    async inspect() {
      events.push("inspect");
      return { ...approved, ...changes };
    },
    check() {
      events.push("check");
    },
    expectNavigation(destination: string, method: string) {
      events.push(`${method} ${destination}`);
      return { guard, clear: () => events.push("clear") };
    },
    async dispatch() {
      events.push("click");
    },
  };
}

test("approved native activation arms the exact request guard before one dispatch", async () => {
  const page = target();
  const result = await activateReviewed(approved, page);
  expect(page.events).toEqual([
    "hover",
    "inspect",
    "check",
    `POST ${approved.destination}`,
    "click",
    "clear",
  ]);
  expect(
    clickResult(result, () => {
      throw Error("unexpected review");
    }),
  ).toBeNull();
  const child = target();
  child.mainFrame = false;
  await activateReviewed(approved, child);
  expect(child.events).toEqual(["hover", "inspect", "check", "click"]);
});

test("hover changes return fresh policy facts for reapproval and never dispatch", async () => {
  for (const changes of [
    { details: "updated digest" },
    { destination: "https://shop.test/new?private" },
    { method: "GET" },
  ]) {
    const page = target(changes);
    const result = await activateReviewed(approved, page);
    expect(page.events).toEqual(["hover", "inspect", "check"]);
    expect(result).toEqual({ changed: { ...approved, ...changes } });
    let review: ClickFacts | undefined;
    expect(() =>
      clickResult(result, (facts) => {
        review = facts;
      }),
    ).toThrow("approval_required");
    expect(review).toEqual({ ...approved, ...changes });
  }
});

test("expired authority, blocked native requests and loss cannot trigger retries", async () => {
  const stale = target();
  stale.check = () => {
    throw Error("stale");
  };
  await expect(activateReviewed(approved, stale)).rejects.toThrow("stale");
  expect(stale.events).toEqual(["hover", "inspect"]);
  for (const refused of [true, false]) {
    const page = target();
    page.dispatch = async () => {
      page.events.push("click");
      page.guard.refused = refused;
      throw Error(approved.destination);
    };
    const result = activateReviewed(approved, page);
    if (refused) await expect(result).rejects.toBeInstanceOf(DestinationChanged);
    else await expect(result).rejects.toThrow("outcome_unknown");
    expect(page.events.slice(-2)).toEqual(["click", "clear"]);
  }
});

test("only the human review gets raw destinations, the agent receives status and codes", () => {
  const status = { id: "a", status: "pending" as const, expiresAt: 10 };
  const approval = {
    ...status,
    review: {
      taskId: "task",
      agentId: "agent",
      request: { tabId: "tab", generation: 0, action: unqualified },
      destination: approved.destination,
      details: approved.details,
      grantableOrigin: null,
      actionLabel: approved.name,
      operation: "submit" as const,
    },
  };
  expect(operations.approvals_list.output.parse([approval])).toEqual([approval]);
  expect(operations.approval_status.output.parse(approval)).toEqual(status);
  const event = {
    type: "state" as const,
    taskId: "task",
    state: "waiting_approval" as const,
    at: 1,
    approvalId: "a",
  };
  expect(operations.events_list.output.parse([{ ...event, ...approved }])).toEqual([event]);
});
