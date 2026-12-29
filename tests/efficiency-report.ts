import assert from "node:assert/strict";
import type { Sample } from "./efficiency";

export const repetitions = 5;
const fields = [
  "calls",
  "actionCalls",
  "responseBytes",
  "resultBytes",
  "estimatedTokens",
  "wallMs",
] as const;

function deviations(center: Sample, value: Sample) {
  const flags: string[] = [];
  if (value.calls !== center.calls) flags.push("calls");
  if (value.actionCalls !== center.actionCalls) flags.push("action calls");
  if (Math.abs(value.resultBytes - center.resultBytes) > center.resultBytes * 0.02)
    flags.push("result bytes");
  if (Math.abs(value.wallMs - center.wallMs) > Math.max(50, center.wallMs * 0.15))
    flags.push("wall time");
  return flags;
}

export function summarize(task: string, samples: Sample[]) {
  assert.equal(samples.length, repetitions, "Expected five measured repetitions");
  const first = samples[0];
  assert(first);
  const median = { ...first };
  for (const field of fields) {
    const values = samples.map((s) => s[field]).sort((a, b) => a - b);
    const middle = values[Math.floor(repetitions / 2)];
    assert(middle !== undefined && values.every(Number.isFinite));
    median[field] = middle;
  }
  const flags = [...new Set(samples.flatMap((s) => deviations(median, s)))];
  return { task, samples, median, flags, noisy: flags.length > 0 };
}

type Summary = ReturnType<typeof summarize>;
export type Report = {
  commit: string;
  bun: string;
  browser: string;
  preset: string;
  loadBefore: number[];
  loadAfter: number[];
  results: Summary[];
  noisy: boolean;
};

const columns =
  "Calls | Action calls | Response bytes | Result bytes | Estimated tokens | Median ms";
function row(...cells: (string | number)[]) {
  return `| ${cells.join(" | ")} |`;
}

export function markdown(report: Report) {
  return [
    `Baseline · ${report.commit} · Bun ${report.bun} · ${report.browser} · ${report.preset}`,
    "",
    row("Task", columns, "Five runs (ms)", "Repeatability"),
    "|---|---:|---:|---:|---:|---:|---:|---|---|",
    ...report.results.map(({ task, median, samples, flags, noisy }) =>
      row(
        task,
        ...fields.map((k) => (k === "wallMs" ? median[k].toFixed(1) : median[k])),
        samples.map((s) => s.wallMs.toFixed(1)).join(", "),
        noisy ? `noisy (${flags.join(", ")})` : "ok",
      ),
    ),
    "",
    "Medians of five after one warm-up per task. Estimated tokens sum ceil(compact UTF-8 result bytes / 4) per result.",
    "Noisy if any sample differs from its median in calls, by over 2% in result bytes or by over max(15%, 50 ms) in time.",
    "",
  ].join("\n");
}

export function compare(base: Report, candidate: Report) {
  assert(
    base.results.length && base.results.length === candidate.results.length,
    "Different task sets",
  );
  const rows = base.results.map((a) => {
    const b = candidate.results.find((r) => r.task === a.task);
    assert(b, `Missing task: ${a.task}`);
    const changes = fields.map((k) => {
      const delta = b.median[k] - a.median[k];
      return (delta > 0 ? "+" : "") + (k === "wallMs" ? delta.toFixed(1) : String(delta));
    });
    const flags = deviations(a.median, b.median);
    if (a.noisy) flags.push("noisy baseline");
    if (b.noisy) flags.push("noisy candidate");
    return row(a.task, ...changes, flags.join(", ") || "within tolerance");
  });
  return [
    `Candidate (${candidate.commit}) minus baseline (${base.commit}), medians`,
    "",
    row("Task", columns, "Outside tolerance or noise"),
    "|---|---:|---:|---:|---:|---:|---:|---|",
    ...rows,
  ].join("\n");
}
