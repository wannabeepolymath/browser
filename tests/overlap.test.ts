import { expect, test } from "bun:test";
import type { LoadEvent } from "./agent-load";
import { markdown, overlap, summarize } from "./overlap";

function session(agent: string, start: number, end: number): LoadEvent[] {
  return [
    { agent, ms: start, event: "session_requested" },
    { agent, ms: start, event: "session_started" },
    { agent, ms: start, event: "action_started", kind: "text" },
    { agent, ms: end, event: "action_finished", kind: "text", outcome: "ok" },
    { agent, ms: end, event: "closed" },
  ];
}

test("empty run reports zero work and no observed wait", () => {
  expect(summarize("")).toEqual({
    submitted: 0,
    completed: 0,
    failed: 0,
    timedOut: 0,
    incomplete: 0,
    sessions: { max: 0, median: 0 },
    actions: { max: 0, median: 0 },
    busy: 0,
    waitMs: null,
    successfulActions: 0,
    actionsPerSecond: 0,
    wallMs: 0,
    truncated: false,
  });
});

test("one agent waits through retries and spends most of its session between actions", () => {
  const r = overlap([
    { agent: "a", ms: 100, event: "connect" },
    { agent: "a", ms: 110, event: "session_requested" },
    { agent: "a", ms: 120, event: "busy" },
    { agent: "a", ms: 130, event: "session_requested" },
    { agent: "a", ms: 140, event: "busy" },
    { agent: "a", ms: 200, event: "session_started" },
    { agent: "a", ms: 300, event: "action_started", kind: "goto" },
    { agent: "a", ms: 400, event: "action_finished", kind: "goto", outcome: "ok" },
    { agent: "a", ms: 600, event: "closed" },
  ]);
  expect(r).toMatchObject({
    submitted: 1,
    completed: 1,
    busy: 2,
    wallMs: 500,
    actionsPerSecond: 2,
    waitMs: { median: 90, p95: 90, max: 90 },
    sessions: { max: 1, median: 1 },
    actions: { max: 1, median: 0 },
  });
});

test("serial sessions stay at one even with starts logged before tied finishes", () => {
  const a = session("a", 0, 10);
  const b = session("b", 10, 20);
  const r = overlap([...a.slice(0, 3), ...b.slice(0, 3), ...a.slice(3), ...b.slice(3)]);
  expect(r.submitted).toBe(2);
  expect(r.sessions).toEqual({ max: 1, median: 1 });
  expect(r.actions).toEqual({ max: 1, median: 1 });
  expect(r.completed).toBe(2);
});

test("perfect overlap and a brief overlap have different time-weighted medians", () => {
  for (const [start, median] of [
    [0, 2],
    [90, 1],
  ] as const) {
    const events = [...session("a", 0, 100), ...session("b", start, 100)];
    const r = overlap(events.sort((a, b) => a.ms - b.ms));
    expect(r.sessions).toEqual({ max: 2, median });
    expect(r.actions).toEqual({ max: 2, median });
  }
});

test("a never-admitted agent counts toward timeouts but has no first-session wait", () => {
  const r = overlap([
    { agent: "c", ms: 0, event: "session_requested" },
    { agent: "a", ms: 0, event: "session_requested" },
    { agent: "b", ms: 2, event: "session_requested" },
    { agent: "c", ms: 5, event: "busy" },
    ...session("a", 10, 20),
    ...session("b", 32, 40),
    { agent: "c", ms: 100, event: "failed", code: "busy_deadline" },
  ]);
  expect(r).toMatchObject({
    submitted: 3,
    completed: 2,
    failed: 0,
    timedOut: 1,
    busy: 1,
    sessions: { max: 1, median: 0 },
    waitMs: { median: 20, p95: 30, max: 30 },
  });
});

test("a failed action ends its session without adding successful throughput", () => {
  const r = overlap([
    ...session("a", 0, 10).slice(0, 3),
    { agent: "a", ms: 10, event: "action_finished", kind: "text", outcome: "error" },
    { agent: "a", ms: 15, event: "failed", code: "action_failed" },
    ...session("b", 20, 1000),
  ]);
  expect(r).toMatchObject({ failed: 1, completed: 1, actionsPerSecond: 1, sessions: { max: 1 } });
});

test("a torn final line leaves unfinished work visible and preserves complete records", () => {
  const lines = session("a", 0, 50).map((e) => JSON.stringify(e));
  const full = summarize(lines.join("\n"));
  const partial = summarize([...lines.slice(0, -1), '{"agent":'].join("\n"));
  expect(full).toMatchObject({ completed: 1, truncated: false });
  expect(partial).toMatchObject({ completed: 0, incomplete: 1, truncated: true, wallMs: 50 });
  expect(() => summarize("{bad}\n")).toThrow();
  const table = markdown([full, partial]);
  expect(table.split("\n")).toHaveLength(4);
  expect(table).toContain("Agents submitted");
  expect(table).toContain("Working at the same time (max / median)");
  expect(table).toContain("partial, 1 unfinished");
});

test("p95 uses nearest rank and excludes the slowest of twenty admissions", () => {
  const events = Array.from({ length: 20 }, (_, i) => {
    const agent = String(i);
    const start = i * 100;
    const request: LoadEvent = { agent, ms: start, event: "session_requested" };
    return [request, ...session(agent, start + i + 1, start + 50)];
  });
  expect(overlap(events.flat()).waitMs).toEqual({ median: 10.5, p95: 19, max: 20 });
});

test("a same-tick action cannot contribute duration or infinite throughput", () => {
  const r = overlap(session("a", 5, 5));
  expect(r.actionsPerSecond).toBe(0);
  expect(r.actions).toEqual({ max: 0, median: 0 });
});
