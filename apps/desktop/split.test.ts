import { expect, test } from "bun:test";
import { action } from "./contract";
import { newWindow, restore, snapshot, splitLeft, staleAfter, Tabs, tab } from "./model";
import { paneLayout, paneLimit } from "./panes";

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

test("split either pane, cycle in visual order and restore all positions after collapse", () => {
  const { tabs, left, right, third } = fixture();
  tabs.pair(1020, right.id);
  tabs.select(right.id);
  expect(tabs.pair(1020, third.id, "down", 620)).toBeUndefined();
  expect(tabs.active).toBe(right);
  const layout = tabs.paneViews(1020, 620);
  expect(layout.views).toEqual([
    { tab: left, rect: { left: 0, top: 0, width: 500, height: 620 } },
    { tab: right, rect: { left: 520, top: 0, width: 500, height: 300 } },
    { tab: third, rect: { left: 520, top: 320, width: 500, height: 300 } },
  ]);
  for (const next of [third, left, right]) {
    expect(tabs.partner).toBe(next);
    tabs.select(next.id);
  }
  expect(tabs.layout(787, 620).panes).toEqual([right]);
  expect(tabs.layout(1020, 379).panes).toEqual([right]);
  expect(tabs.layout(788, 380).panes).toEqual([left, right, third]);
  const outside = tabs.open("https://outside.example/");
  expect(tabs.layout(1020, 620).panes).toEqual([outside]);
  expect(tabs.resizePane(0.3)).toBeFalse();
  tabs.select(right.id);
  expect(tabs.paneViews(1020, 620)).toEqual(layout);
});

test("each divider has its own bounds and ratio, stale handles cannot resize another split", () => {
  const { tabs, left, right, third } = fixture();
  expect(tabs.pair(384, right.id, "down", 379)).toMatch(/taller/);
  expect(tabs.pair(384, right.id, "down", 380)).toBeUndefined();
  expect(tabs.pair(788, third.id, "right", 620)).toBeUndefined();
  const { handles } = paneLayout(tabs.split, left.id, 1020, 620);
  const [outer, inner] = handles;
  if (!outer || !inner) throw Error("Expected two dividers");
  expect(outer).toMatchObject({ down: true, min: 180, max: 420, position: 300 });
  expect(inner).toMatchObject({ down: false, min: 384, max: 616, position: 500 });
  for (const ratio of [-1, 2, NaN]) expect(tabs.resizePane(ratio, outer.id)).toBeFalse();
  expect(tabs.resizePane(0.4, inner.id)).toBeTrue();
  expect(tabs.resizePane(1, outer.id)).toBeTrue();
  expect(tabs.paneViews(1020, 620).views.map((v) => v.rect)).toEqual([
    { left: 0, top: 0, width: 400, height: 420 },
    { left: 420, top: 0, width: 600, height: 420 },
    { left: 0, top: 440, width: 1020, height: 180 },
  ]);
  tabs.close(left.id);
  expect(tabs.active).toBe(third);
  expect(tabs.resizePane(0.5, inner.id)).toBeFalse();
  expect(tabs.split?.ratio).toBe(1);
  expect(tabs.layout(1020, 620).panes).toEqual([third, right]);
});

test("same-axis splits reserve both children's minimums before clamping a parent", () => {
  const { tabs, right, third } = fixture();
  tabs.pair(1192, right.id);
  tabs.resizePane(0.1);
  expect(tabs.pair(1191, third.id, "right", 450)).toMatch(/wider/);
  expect(tabs.pair(1192, third.id, "right", 450)).toBeUndefined();
  const { views, left } = tabs.paneViews(1192, 450);
  expect(left).toBe(788);
  expect(views.map(({ rect }) => rect.width)).toEqual([384, 384, 384]);
  tabs.close(right.id);
  expect(tabs.split?.ratio).toBe(0.5);
  expect(tabs.partner).toBe(third);
});

test("no duplicates, agent tabs, foreign tabs or excess panes, including promotion from preview", () => {
  const { tabs, left, right, third } = fixture();
  const foreign = tabs.addSpace("Work", "Blue");
  tabs.select(left.id);
  const agents = tabs.open("browzer://agents/", true);
  tabs.pair(1020, right.id);
  const before = structuredClone(tabs.split);
  for (const target of [left, right, agents, foreign])
    expect(tabs.pair(1020, target.id, "down", 800)).toBeString();
  expect(tabs.split).toEqual(before);
  expect(tabs.pair(1020, third.id, "down", 1200)).toBeUndefined();
  for (let i = 3; i < paneLimit; i++) {
    const t = tabs.open(`https://notes.example/${i}`, true);
    expect(tabs.pair(1020, t.id, "down", 1200)).toBeUndefined();
  }
  const extra = tabs.open("https://other.example/", true);
  expect(tabs.pair(2200, extra.id, "right", 1200)).toMatch(/up to/);
  const page = tab("https://reading.example/chapter");
  expect(tabs.promote(page, 2200, true, 1200)).toBeFalse();
  expect(tabs.all).not.toContain(page);
  expect(tabs.active).toBe(left);
  expect(tabs.layout(1020, 1200).panes).toHaveLength(paneLimit);
  tabs.close(third.id);
  expect(tabs.promote(page, 2200, true, 1200)).toBeTrue();
  expect(tabs.active).toBe(page);
  expect(tabs.layout(2200, 1200).panes).toContain(left);
});

test("stale cleanup and navigating to Agents detach only the affected branches", () => {
  const { tabs, left, right, third } = fixture();
  const fourth = tabs.open("https://fourth.example/", true);
  tabs.pair(1020, right.id);
  tabs.pair(1020, third.id, "down", 820);
  tabs.select(right.id);
  tabs.pair(1020, fourth.id, "down", 820);
  third.lastSelected = Date.now() - staleAfter;
  tabs.clearStale(tabs.current.id, [third.id]);
  expect(tabs.layout(1020, 820).panes).toEqual([left, right, fourth]);
  right.url = "browzer://agents/";
  tabs.detachPane(right.id);
  expect(tabs.layout(1020, 820).panes).toEqual([right]);
  tabs.select(fourth.id);
  expect(tabs.layout(1020, 820).panes).toEqual([left, fourth]);
});
