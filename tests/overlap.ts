import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import type { LoadEvent } from "./agent-load";

// Count only positive-duration intervals. Events at the same instant never create
// a spike. The median is the least count at or below which half the run elapsed.
function concurrency() {
  const active = new Set<string>();
  const durations = new Map<number, number>();
  return {
    active,
    accrue(ms: number) {
      if (ms > 0) durations.set(active.size, (durations.get(active.size) ?? 0) + ms);
    },
    result(wallMs: number) {
      const levels = [...durations.keys()].sort((a, b) => a - b);
      let half = wallMs / 2;
      const median = levels.find((n) => {
        half -= durations.get(n) ?? 0;
        return half <= 0;
      });
      return { max: levels.at(-1) ?? 0, median: median ?? 0 };
    },
  };
}

export function overlap(events: readonly LoadEvent[]) {
  const agents = new Set<string>();
  const requested = new Map<string, number>();
  const sessions = concurrency();
  const actions = concurrency();
  const waits: number[] = [];
  const start = events[0]?.ms ?? 0;
  let last = start;
  let completed = 0,
    failed = 0,
    timedOut = 0,
    busy = 0,
    successfulActions = 0;
  for (const e of events) {
    const { agent, ms } = e;
    assert(Number.isFinite(ms) && ms >= last, "Expected monotonic event times");
    sessions.accrue(ms - last);
    actions.accrue(ms - last);
    last = ms;
    agents.add(agent);
    switch (e.event) {
      case "session_requested":
        if (!requested.has(agent)) requested.set(agent, ms);
        break;
      case "busy":
        busy++;
        break;
      case "session_started": {
        sessions.active.add(agent);
        const first = requested.get(agent);
        if (first !== undefined) waits.push(ms - first);
        break;
      }
      case "action_started":
        actions.active.add(agent);
        break;
      case "action_finished":
        actions.active.delete(agent);
        if (e.outcome === "ok") successfulActions++;
        break;
      case "closed":
      case "failed":
        sessions.active.delete(agent);
        actions.active.delete(agent);
        if (e.event !== "failed") completed++;
        else if (["busy_deadline", "deadline", "timeout"].includes(e.code)) timedOut++;
        else failed++;
        break;
    }
  }
  const wallMs = last - start;
  // Wait is defined only for admitted agents. p95 uses nearest rank.
  waits.sort((a, b) => a - b);
  const middle = (waits.length - 1) / 2;
  return {
    submitted: agents.size,
    completed,
    failed,
    timedOut,
    incomplete: agents.size - completed - failed - timedOut,
    sessions: sessions.result(wallMs),
    actions: actions.result(wallMs),
    waitMs: waits.length
      ? {
          median: ((waits[Math.floor(middle)] ?? 0) + (waits[Math.ceil(middle)] ?? 0)) / 2,
          p95: waits[Math.ceil(0.95 * waits.length) - 1],
          max: waits.at(-1),
        }
      : null,
    busy,
    successfulActions,
    actionsPerSecond: wallMs ? (successfulActions * 1000) / wallMs : 0,
    wallMs,
  };
}

export function summarize(jsonl: string) {
  const lines = jsonl.split("\n");
  const events: LoadEvent[] = [];
  let truncated = false;
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch (error) {
      if (i !== lines.length - 1) throw error;
      truncated = true;
    }
  }
  return { ...overlap(events), truncated };
}

export function markdown(reports: ReturnType<typeof summarize>[]) {
  const rows = [
    "| Agents submitted | Completed / failed / timed out | Working at the same time (max / median) | Actions in flight (max / median) | Wait ms (median / p95 / max) | Busy | OK actions/s | Wall s |",
    "|---:|---:|---:|---:|---:|---:|---:|---:|",
  ];
  for (const r of reports) {
    const { sessions, actions, waitMs } = r;
    const warning = r.truncated || r.incomplete ? ` (partial, ${r.incomplete} unfinished)` : "";
    const cells = [
      r.submitted,
      `${r.completed} / ${r.failed} / ${r.timedOut}${warning}`,
      `${sessions.max} / ${sessions.median}`,
      `${actions.max} / ${actions.median}`,
      waitMs ? [waitMs.median, waitMs.p95, waitMs.max].map((n) => n?.toFixed(1)).join(" / ") : "—",
      r.busy,
      r.actionsPerSecond.toFixed(2),
      (r.wallMs / 1000).toFixed(2),
    ];
    rows.push(`| ${cells.join(" | ")} |`);
  }
  return rows.join("\n");
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { markdown: { type: "boolean" } },
  });
  assert(positionals.length, "Usage: overlap.ts [--markdown] EVENTS.jsonl ...");
  const reports = await Promise.all(
    positionals.map(async (file) => summarize(await Bun.file(file).text())),
  );
  console.log(values.markdown ? markdown(reports) : JSON.stringify(reports, null, 2));
}
