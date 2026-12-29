import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { operations } from "@browzer/protocol";
import { DestinationChanged } from "./destinations";
import { activateReviewed, type ClickFacts, clickResult, type DriverAction } from "./driver";
import { Elements } from "./page";
import { playwrightPage } from "./playwright";
import { Previews } from "./preview";

afterEach(() => mock.restore());

for (const kind of ["scroll", "forward", "back"] as const) {
  test(`headless keeps the pending click across ${kind} until the document changes`, async () => {
    const request = { resourceType: () => "fetch" };
    const replacement = { resourceType: () => "xhr" };
    const url = () => "http://127.0.0.1/";
    const page = Object.assign(new EventEmitter(), {
      url,
      isClosed: () => false,
      evaluate: async () => {},
      innerText: async () => "Ready",
      goForward: async () => null,
      async goBack() {
        page.emit("request", replacement);
        return {};
      },
    });
    const node = {
      ownerFrame: async () => ({ url, isDetached: () => false }),
      dispatchEvent: async () => page.emit("request", request),
    };
    spyOn(Elements.prototype, "get").mockResolvedValue(node as never);
    spyOn(Elements.prototype, "inspector").mockReturnValue(
      async () => ({ area: true, url: url(), details: "[]" }) as never,
    );
    const noop = () => {};
    const owner = () => ({ generation: 0, controller: { id: "a" }, observers: [] });
    const { driver } = playwrightPage(
      page as never,
      noop as never,
      owner,
      new Previews(),
      false,
      noop,
      noop,
    );
    const scope = { signal: new AbortController().signal, check: noop, defer: noop };
    await driver.inspectClick(0, "r", scope);
    await driver.activate(0, "r", undefined, noop, scope);
    await driver.execute(0, kind === "scroll" ? { kind, x: 0, y: 10 } : { kind });
    const read = driver.execute(0, { kind: "text" });
    const early = await Promise.race([read, Bun.sleep(20)]);
    page.emit("requestfinished", kind === "back" ? replacement : request);
    expect(early).toBeUndefined();
    expect(await Promise.race([read, Bun.sleep(200)])).toBe("Ready");
    expect(page.listenerCount("request")).toBe(0);
  });
}

test("failed navigation releases the request listeners immediately", async () => {
  const page = Object.assign(new EventEmitter(), {
    url: () => "about:blank",
    async goto() {
      throw Error("cancelled");
    },
  });
  const noop = () => {};
  const owner = () => ({ generation: 0, controller: { id: "a" }, observers: [] });
  const { driver } = playwrightPage(
    page as never,
    noop as never,
    owner,
    new Previews(),
    false,
    noop,
    noop,
  );
  await expect(driver.execute(0, { kind: "goto", url: "https://shop.test/" })).rejects.toThrow(
    "cancelled",
  );
  expect(page.listenerCount("request")).toBe(0);
});

test("headless markers follow dispatch, never preparation or unwatched reads", async () => {
  const points: number[][] = [];
  const previews = new Previews();
  const noop = () => {};
  const url = () => "https://shop.test/";
  const page = { on: noop, once: noop, url, isClosed: () => false, mainFrame: noop } as never;
  let reads = 0;
  let canvas: { x: number; y: number; width: number; height: number } | undefined;
  const node = {
    ownerFrame: () => Promise.resolve({ url, parentFrame: () => null, isDetached: () => false }),
    waitForElementState: noop,
    hover: noop,
    click: noop,
    fill: noop,
    selectOption: noop,
    evaluate: noop,
    dispose: async () => {},
    // The fake field is not a file control.
    $: async (key: string) =>
      key !== "browzernode=file" && {
        dispose: async () => {},
        textContent: async () => {
          if (key === "browzernode=info") return JSON.stringify({ canvas });
          if (key === "browzernode=hit") return '[32,64,{"x":2,"y":3}]';
          reads++;
          if (key === "browzernode=hoverPoint") return '[15,25,{"x":5,"y":6}]';
          if (key === "browzernode=center") return "[20,30]";
          return key === "browzernode=dragPoint" ? "[40,50]" : "true";
        },
      },
  };
  spyOn(Elements.prototype, "get").mockResolvedValue(node as never);
  const facts = { url: url(), details: "[]", destination: url(), method: "get" };
  spyOn(Elements.prototype, "inspector").mockReturnValue(async () => facts as never);
  const owner = () => ({ generation: 0, controller: { id: "a" }, observers: [] });
  const { driver } = playwrightPage(page, noop as never, owner, previews, false, noop, noop);
  const drag = { kind: "drag", from: "a", to: "b" } as const;
  async function act(
    target: Parameters<typeof driver.inspectClick>[1],
    before = noop,
    submit = false,
  ) {
    const scope = { signal: new AbortController().signal, check: noop, defer: noop };
    await driver.inspectClick(0, target, scope, submit);
    await driver.activate(0, target, submit ? { ...facts, submit } : undefined, before, scope);
  }
  const actions = [
    { kind: "hover", ref: "a" },
    { kind: "fill", ref: "a", value: "hello" },
    { kind: "select", ref: "a", value: "birds" },
    { kind: "scroll", ref: "a", x: 0, y: 30 },
  ] as const;
  const query = spyOn(node, "$");
  await act(drag);
  for (const action of actions) expect(await driver.execute(0, action)).toBeUndefined();
  expect(reads).toBe(0);
  expect(query).not.toHaveBeenCalledWith("browzernode=watchHover");
  const onPointer = (...point: number[]) => points.push(point);
  previews.pointer = () => onPointer;
  for (const action of actions) expect(await driver.execute(0, action)).toBeUndefined();
  expect(query).toHaveBeenCalledWith("browzernode=watchHover");
  expect(points.splice(0)).toEqual([
    [15, 25],
    [20, 30],
    [20, 30],
  ]);
  query.mockResolvedValueOnce(node as never);
  await act("a", noop, true);
  const frame = await node.ownerFrame();
  const translated = { textContent: async () => "[60,90]", dispose: node.dispose };
  const ownerFrame = spyOn(node, "ownerFrame");
  for (const marker of [translated, null]) {
    ownerFrame.mockResolvedValueOnce({
      ...frame,
      parentFrame: () => frame,
      frameElement: async () => ({ $: async () => marker, dispose: node.dispose }),
    } as never);
    await driver.execute(0, actions[2]);
  }
  expect(points.splice(0)).toEqual([[60, 90]]);
  query.mockResolvedValueOnce(null as never).mockResolvedValueOnce(null as never);
  await driver.execute(0, actions[2]);
  spyOn(node, "fill").mockImplementationOnce(() => {
    throw Error("disabled");
  });
  await expect(driver.execute(0, actions[1])).rejects.toThrow("disabled");
  expect(points).toEqual([]);
  await expect(act("a", () => expect.unreachable())).rejects.toThrow();
  await act("a");
  await act(drag);
  expect(points).toHaveLength(2);
  expect(points[0]).toEqual([32, 64]);
  expect(points[1]).toEqual([40, 50]);
  const at = (x: number, y: number) => act({ kind: "click", ref: "a", offset: { x, y } });
  const hover = spyOn(node, "hover");
  const click = spyOn(node, "click");
  const invalid = { code: "invalid_request" };
  await expect(at(2, 3)).rejects.toMatchObject(invalid);
  canvas = { x: 30, y: 61, width: 240, height: 120 };
  await expect(at(240, 1)).rejects.toMatchObject(invalid);
  await expect(at(1, 120)).rejects.toMatchObject(invalid);
  expect(hover).not.toHaveBeenCalled();
  for (const timeout of [false, true]) {
    hover.mockImplementationOnce(() => {
      canvas = { x: 30, y: 61, width: 120, height: 120 };
      if (timeout) throw Error("hover timed out");
    });
    canvas = { x: 30, y: 61, width: 240, height: 120 };
    await expect(at(180, 3)).rejects.toMatchObject(invalid);
  }
  for (const [x, y] of [
    [6, 3],
    [2, 7],
  ] as const)
    await expect(at(x, y)).rejects.toMatchObject({ code: "stale" });
  expect(click).not.toHaveBeenCalled();
  await at(2, 3);
  expect(hover).toHaveBeenLastCalledWith(expect.objectContaining({ position: { x: 2, y: 3 } }));
  expect(click).toHaveBeenCalledWith(expect.objectContaining({ position: { x: 2, y: 3 } }));
  expect(points.at(-1)).toEqual([32, 64]);
});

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
