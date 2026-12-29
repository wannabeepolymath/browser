import { expect, test } from "bun:test";
import { compare, delivered, summarizePhase, verdict } from "./owner-metrics";

const phase = (...keyMs: number[]) => ({ keyMs, frameMs: [], mainDelayMs: [], longTaskMs: [] });

test("no samples and a zero baseline have no relative comparison", () => {
  expect(compare(phase(), phase(4)).keyMs?.p95).toEqual({ absolute: null, percent: null });
  expect(compare(phase(0), phase(4)).keyMs?.max).toEqual({ absolute: 4, percent: null });
});

test("identical samples have zero absolute and relative changes", () => {
  expect(compare(phase(2, 8), phase(8, 2)).keyMs?.p50).toEqual({ absolute: 0, percent: 0 });
});

test("one outlier in 50 changes nearest-rank p99 and max but not p95", () => {
  const values = Array(49).fill(4);
  const loaded = phase(12, ...values);
  const delta = compare(phase(4, ...values), loaded);
  expect(delta.keyMs?.p95).toEqual({ absolute: 0, percent: 0 });
  expect(delta.keyMs?.p99).toEqual({ absolute: 8, percent: 200 });
  expect(summarizePhase(loaded).keyMs.max).toBe(12);
});

test("unattributed activity is inconclusive, test-owned changes take precedence", () => {
  const a = {
    front: 1,
    windows: [1],
    cursor: [0, 0] as [number, number],
    clipboard: 1,
    outputs: null,
  };
  const b = { ...a, front: 2, windows: [2], clipboard: 2, outputs: [2] };
  const owned = new Set([3]);
  expect(verdict([a, b, a], owned)).toMatchObject({
    front: "inconclusive",
    windows: "inconclusive",
    clipboard: "inconclusive",
    audio: "inconclusive",
    cursor: "unchanged",
  });
  expect(verdict([a, b, { ...b, front: 3, windows: [3], outputs: [3] }], owned)).toMatchObject({
    front: "test",
    windows: "test",
    audio: "test",
  });
});

test("acknowledgements must cover exactly this phase, in order and once each", () => {
  const check = (...ids: number[]) =>
    delivered(
      20,
      3,
      ids.map((id) => ({ id })),
    );
  expect(check(20, 21, 22)).toBe(true);
  expect(check(20, 22)).toBe(false);
  expect(check(20, 20, 22)).toBe(false);
  expect(check(19, 20, 21)).toBe(false);
  expect(check(21, 20, 22)).toBe(false);
});
