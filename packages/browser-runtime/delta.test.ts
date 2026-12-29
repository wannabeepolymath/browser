import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ElementHandle, Page } from "playwright-core";
import { Elements } from "./page";

function fixture() {
  const events = new EventEmitter();
  const state = {
    heading: "A".repeat(150),
    status: "Pending",
    secrets: [] as string[],
    sensitive: false,
    invalid: "",
    filled: false,
    file: false,
  };
  const locator = (key: string) => ({
    count: async () => 1,
    locator,
    ariaSnapshotJSON: tree,
    textContent: async () => {
      if (key.endsWith("populated")) return JSON.stringify(state.sensitive);
      if (key.endsWith("private")) return JSON.stringify(state.secrets);
      if (key.endsWith("info"))
        return JSON.stringify({
          tag: "input",
          invalid: state.invalid,
          file: state.file,
          state: state.filled ? "filled" : undefined,
        });
      return "[]";
    },
  });
  function tree() {
    if (!state.heading) return ["Small"];
    return [state.heading, state.status, { role: "textbox", name: "Name", ref: "e1" }, "End"];
  }
  const page = Object.assign(events, {
    frames: () => [page],
    getByRef: locator,
    locator,
    ariaSnapshotJSON: tree,
    url: () => "about:blank",
    title: async () => "Test",
  }) as unknown as Page;
  const elements = new Elements(page);
  const capture = (since?: string, scope?: string, agent = "a", generation = 0) =>
    elements.snapshot(scope, { agent, generation, since });
  return { capture, elements, state, events };
}

type View = Awaited<ReturnType<ReturnType<typeof fixture>["capture"]>>;
function full(view: View) {
  expect(Object.keys(view).sort()).toEqual(["elements", "id", "text", "title", "truncated", "url"]);
  assert("text" in view);
  expect(view.id).toBeString();
  return view;
}

test("file guidance and validation share a line in full and changed snapshots", async () => {
  const { capture, state } = fixture();
  state.invalid = "missing";
  const before = full(await capture());
  state.file = true;
  const line =
    "textbox Name invalid:missing Only the owner can choose files. Use handoff_request with the file and destination, wait for handback via control_status, then verify with a fresh snapshot without retrying the control.";
  expect(await capture(before.id)).toMatchObject({ lines: [line], refLines: [2] });
  const after = full(await capture());
  expect(after.text).toContain(`${line} [ref=`);
  expect(after.elements[0]).not.toHaveProperty("file");
});

test("filling and clearing an invalid field replaces its marked line in the delta", async () => {
  const { capture, state } = fixture();
  state.invalid = "missing";
  const before = full(await capture());
  expect(before.text).toContain("textbox Name invalid:missing [ref=");
  expect(before.elements[0]).not.toHaveProperty("invalid");
  state.invalid = "";
  state.filled = true;
  expect(await capture(before.id)).toMatchObject({
    prefix: 2,
    lines: ["textbox Name filled"],
    suffix: 1,
    refLines: [2],
  });
  const after = full(await capture());
  expect(after.text).toContain("textbox Name filled [ref=");
  expect(after.elements[0]).not.toHaveProperty("state");
  state.filled = false;
  expect(await capture(after.id)).toMatchObject({ lines: ["textbox Name"] });
});

for (const status of ["Pending", "Done", "Done\nExtra 🌊", "Done [ref=fake]"]) {
  test(`reconstruct fresh text and refs: ${status}`, async () => {
    const { capture, state } = fixture();
    const before = full(await capture());
    state.status = status;
    const change = await capture(before.id);
    assert("lines" in change);
    const after = full(await capture());
    const lines = (v: typeof before) =>
      v.text.replace(` [ref=${v.elements[0]?.ref}]`, "").slice(0, -1).split("\n");
    const base = lines(before);
    expect([change.prefix, change.suffix]).toEqual(status === "Pending" ? [4, 0] : [1, 2]);
    expect([
      ...base.slice(0, change.prefix),
      ...change.lines,
      ...base.slice(base.length - change.suffix),
    ]).toEqual(lines(after));
    expect(change.elements[0]?.ref).not.toBe(before.elements[0]?.ref);
    expect(change.elements).toEqual(
      after.elements.map((e) => ({ ...e, ref: String(change.elements[0]?.ref) })),
    );
    expect(change.refLines).toEqual([lines(after).length - 2]);
    expect(change.id).not.toBe(before.id);
  });
}

for (const reason of [
  "unknown",
  "expired",
  "other tab",
  "other task",
  "reader",
  "generation",
  "takeover",
  "handback",
  "framenavigated",
  "frameattached",
  "framedetached",
  "close",
  "truncated before",
  "truncated now",
  "scoped before",
  "scoped now",
  "small",
  "sensitive now",
  "sensitive before",
]) {
  test(`ordinary full snapshot: ${reason}`, async () => {
    const { capture, elements, state, events } = fixture();
    const normal = state.heading;
    if (reason === "truncated before") state.heading = "a".repeat(17000);
    if (reason === "small") state.heading = "";
    state.sensitive = reason === "sensitive before";
    let before = full(await capture());
    if (reason === "scoped before")
      before = full(await capture(before.id, before.elements[0]?.ref));
    if (reason === "expired") await capture();
    if (reason === "other tab" || reason === "other task") before = full(await fixture().capture());
    if (reason === "takeover" || reason === "handback") elements.reset();
    if (reason.startsWith("frame") || reason === "close") events.emit(reason);
    if (reason === "truncated before") state.heading = normal;
    if (reason === "truncated now") state.heading = "x".repeat(17000);

    state.sensitive = reason === "sensitive now";
    const result = full(
      await capture(
        reason === "unknown" ? "fake" : before.id,
        reason === "scoped now" ? before.elements[0]?.ref : undefined,
        reason === "reader" ? "b" : "a",
        reason === "generation" ? 1 : 0,
      ),
    );
    expect(result.id).not.toBe(before.id);
    if (["truncated now", "sensitive now", "scoped now"].includes(reason))
      expect(elements.baseline).toBeUndefined();
  });
}

test("private input drops the stored baseline through clearing", async () => {
  const { capture, state, elements } = fixture();
  const before = full(await capture());
  expect(elements.baseline).toBeDefined();
  await elements.markInput();
  expect(elements.baseline).toBeUndefined();
  state.status = "private-123";
  state.secrets = [state.status];
  const masked = full(await capture(before.id));
  expect(JSON.stringify([masked, elements.baseline])).not.toContain(state.status);
  expect(elements.baseline).toBeUndefined();
  state.secrets = [];
  state.status = "Cleared";
  const cleared = full(await capture(masked.id));
  expect(await capture(cleared.id)).toHaveProperty("lines");
});

test("a frame change during capture precludes both comparison and storage", async () => {
  const { capture, events, elements } = fixture();
  const before = full(await capture());
  const pending = capture(before.id);
  events.emit("frameattached");
  full(await pending);
  expect(elements.baseline).toBeUndefined();
});

test("private edits invalidate immediately, even if cleared before the next snapshot", async () => {
  const { capture, elements } = fixture();
  for (const sensitive of [false, true]) {
    const before = full(await capture());
    const node = {
      $: async () => ({
        textContent: async () => JSON.stringify(sensitive),
        dispose: async () => {},
      }),
    } as unknown as ElementHandle<Element>;
    await elements.beforeEdit(node);
    expect(elements.baseline?.id).toBe(sensitive ? undefined : before.id);
  }
});
