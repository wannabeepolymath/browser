export type Samples = {
  frameMs: number[];
  longTaskMs: number[];
  keyMs: number[];
  mainDelayMs: number[];
};

export function delivered(first: number, count: number, received: { id: number }[]) {
  return count > 0 && received.length === count && received.every((a, i) => a.id === first + i);
}

function distribution(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.ceil(q * sorted.length) - 1] ?? null;
  return { count: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
}

export function summarizePhase(samples: Samples) {
  return {
    frameMs: distribution(samples.frameMs),
    longTaskMs: distribution(samples.longTaskMs),
    keyMs: distribution(samples.keyMs),
    mainDelayMs: distribution(samples.mainDelayMs),
  };
}

export function compare(baseline: Samples, loaded: Samples) {
  const a = summarizePhase(baseline);
  const b = summarizePhase(loaded);
  function delta(base: number | null, value: number | null) {
    const absolute = base === null || value === null ? null : value - base;
    return { absolute, percent: absolute !== null && base ? (100 * absolute) / base : null };
  }
  return Object.fromEntries(
    (Object.keys(a) as (keyof Samples)[]).map((metric) => [
      metric,
      Object.fromEntries(
        (["count", "p50", "p95", "p99", "max"] as const).map((stat) => [
          stat,
          delta(a[metric][stat], b[metric][stat]),
        ]),
      ),
    ]),
  );
}

type Desktop = {
  front: number;
  windows: number[];
  cursor: [number, number];
  clipboard: number;
  outputs: number[] | null;
};

export function verdict(rows: Desktop[], owned: Set<number>) {
  const first = rows[0];
  if (!first || rows.length < 3) throw Error("Insufficient desktop samples");
  const changed = (test: (row: Desktop) => boolean) =>
    rows.some(test) ? "inconclusive" : "unchanged";
  const includesTest = (id: number) => owned.has(id);
  return {
    samples: rows.length,
    front: rows.some((r) => owned.has(r.front)) ? "test" : changed((r) => r.front !== first.front),
    windows: rows.some((r) => r.windows.some(includesTest))
      ? "test"
      : changed((r) => String(r.windows) !== String(first.windows)),
    cursor: changed((r) => String(r.cursor) !== String(first.cursor)),
    clipboard: changed((r) => r.clipboard !== first.clipboard),
    audio: rows.some((r) => r.outputs?.some(includesTest))
      ? "test"
      : changed((r) => !r.outputs || String(r.outputs) !== String(first.outputs)),
  };
}
