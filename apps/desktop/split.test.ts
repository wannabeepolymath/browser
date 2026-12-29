import { expect, test } from "bun:test";
import { action } from "./contract";
import { newWindow, restore, snapshot, splitLeft, staleAfter, Tabs } from "./model";

function fixture() {
  const tabs = new Tabs(newWindow("https://notes.example/"));
  const left = tabs.active;
  const third = tabs.open("https://third.example/", true);
  const right = tabs.open("https://reading.example/");
  tabs.select(left.id);
  return { tabs, left, right, third };
}

test("previous selection pairs in place, hides and returns with the same ratio and order", () => {
  const { tabs, left, right, third } = fixture();
  expect(tabs.layout(1020)).toEqual({ panes: [left], left: 0 });
  tabs.select(left.id);
  expect(tabs.pair(1020)).toBeUndefined();
  expect(tabs.layout(1020)).toEqual({ panes: [left, right], left: 500 });
  expect(tabs.active).toBe(left);
  if (!tabs.split) throw Error("Expected pair");
  tabs.split.ratio = 0.6;
  tabs.select(third.id);
  expect(tabs.layout(1020).panes).toEqual([third]);
  tabs.select(right.id);
  expect(tabs.partner).toBe(left);
  expect(tabs.layout(787)).toEqual({ panes: [right], left: 0 });
  expect(tabs.layout(788).left).toBe(384);
  expect(tabs.layout(1020)).toEqual({ panes: [left, right], left: 600 });
  const reopened = new Tabs(restore([snapshot(tabs.state)])[0]);
  expect(reopened.active.id).toBe(right.id);
  expect(reopened.all.map((t) => t.id)).toEqual([left.id, third.id, right.id]);
  expect(reopened.split).toBeUndefined();
});

test("clamp both sides, reject invalid ratios and refuse entry below the exact boundary", () => {
  const { tabs, right } = fixture();
  expect(tabs.pair(787, right.id)).toMatch(/wider/);
  expect(tabs.split).toBeUndefined();
  expect(tabs.pair(788, right.id)).toBeUndefined();
  expect(splitLeft(1020, 0)).toBe(384);
  expect(splitLeft(1020, 1)).toBe(616);
  for (const ratio of [0, 0.5, 1]) expect(action.safeParse(["divider", ratio]).success).toBeTrue();
  for (const ratio of [-1, 2, NaN])
    expect(action.safeParse(["divider", ratio]).success).toBeFalse();
});

test("only distinct owner tabs in this workspace, in regular and private windows alike", () => {
  const { tabs, left, right } = fixture();
  const privateWindow = new Tabs();
  const local = privateWindow.open("https://private.example/");
  const agents = tabs.open("browzer://agents/", true);
  for (const target of [left.id, local.id, agents.id, crypto.randomUUID()])
    expect(tabs.pair(900, target)).toBeString();
  tabs.select(agents.id);
  expect(tabs.pair(900, right.id)).toBeString();
  expect(tabs.split).toBeUndefined();
  tabs.addSpace("Work", "Clay");
  expect(tabs.pair(900, left.id)).toBeString();
  expect(privateWindow.pair(900, right.id)).toBeString();
  expect(privateWindow.pair(900)).toBeUndefined();
});

test("closing either pane promotes its partner, closing an unrelated tab keeps the pair", () => {
  for (const side of ["left", "right"] as const) {
    const f = fixture();
    f.tabs.pair(900);
    const other = side === "left" ? f.right : f.left;
    f.tabs.select(f[side].id);
    f.tabs.close(f[side].id);
    expect(f.tabs.active).toBe(other);
    expect(f.tabs.split).toBeUndefined();
  }
  const { tabs, right, third } = fixture();
  tabs.pair(900);
  third.lastSelected = Date.now() - staleAfter;
  tabs.clearStale(tabs.current.id, [third.id]);
  expect(tabs.partner).toBe(right);
  tabs.undoClear(tabs.undo?.id ?? "");
  tabs.close(third.id);
  expect(tabs.partner).toBe(right);
  right.lastSelected = Date.now() - staleAfter;
  tabs.clearStale(tabs.current.id, [right.id]);
  expect(tabs.split).toBeUndefined();
  const f = fixture();
  f.tabs.pair(900);
  f.tabs.close(f.right.id);
  expect(f.tabs.active).toBe(f.left);
  expect(f.tabs.split).toBeUndefined();
});
