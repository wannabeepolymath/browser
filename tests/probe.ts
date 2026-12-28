import assert from "node:assert/strict";

type Desktop = {
  front: number;
  windows: number[];
  outputs: number[] | null;
  motionBefore: number[];
  motionAfter: number[];
  cursor: [number, number];
  clipboard: number;
  inputSincePrevious: boolean;
};
const ps = () =>
  Bun.spawnSync(["ps", "-axo", "pid=,ppid=,rss=,%cpu="])
    .stdout.toString()
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number) as [number, number, number, number]);

export function memoryCheck() {
  const value = Bun.spawnSync(["memory_pressure", "-Q"])
    .stdout.toString()
    .match(/free percentage: (\d+)%/);
  assert(value && Number(value[1]) >= 15, "Insufficient memory headroom for parallel proof");
}

export class Probe {
  #swift = Bun.spawn(["swift", `${import.meta.dir}/desktop.swift`], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  #reader = this.#swift.stdout.getReader();
  #owned = new Set<number>();
  #desktop: Desktop[] = [];
  #usage: { rss: number; cpu: number; loaded: boolean }[] = [];
  loaded = false;
  async sample(pid?: number) {
    let line = "";
    while (!line.endsWith("\n")) {
      const { done, value } = await this.#reader.read();
      assert(!done, "Desktop probe failed");
      line += new TextDecoder().decode(value);
    }
    for (const sample of line.trim().split("\n")) this.#desktop.push(JSON.parse(sample));
    if (!pid) return;
    const rows = ps();
    const tree = new Set([pid]);
    for (let size = 0; size !== tree.size; ) {
      size = tree.size;
      for (const [id, parent] of rows) if (tree.has(parent)) tree.add(id);
    }
    let rss = 0,
      cpu = 0;
    for (const [id, , kb, percent] of rows)
      if (tree.has(id)) {
        this.#owned.add(id);
        rss += kb / 1024;
        cpu += percent;
      }
    if (rss) this.#usage.push({ rss, cpu, loaded: this.loaded });
    if (this.#usage.length % 5 === 0) memoryCheck();
  }
  async close() {
    this.#swift.stdin.write("stop");
    this.#swift.stdin.end();
    await this.#swift.exited;
  }
  results() {
    const baseline = this.#desktop[0];
    assert(baseline && this.#desktop.length > 2);
    const owned = (id: number) => this.#owned.has(id);
    const loaded = this.#usage
      .filter((s) => s.loaded)
      .map((s) => s.rss)
      .sort((a, b) => a - b);
    const steady = loaded[Math.floor(loaded.length / 2)];
    assert(steady);
    return {
      processIds: [...this.#owned],
      leftovers: ps()
        .filter(([id]) => owned(id))
        .map(([id]) => id),
      peakRssMiB: Math.round(Math.max(...this.#usage.map((s) => s.rss))),
      steadyRssMiB: Math.round(steady),
      peakCpuPercent: Math.round(Math.max(...this.#usage.map((s) => s.cpu))),
      meanCpuPercent: Math.round(this.#usage.reduce((n, s) => n + s.cpu, 0) / this.#usage.length),
      desktop: {
        samples: this.#desktop.length,
        frontUnchanged: this.#desktop.every((s) => s.front === baseline.front),
        noBrowzerWindows: this.#desktop.every((s) => !s.windows.some(owned)),
        cursorChangesWithoutHID: this.#desktop.filter((s, i) => {
          const prev = this.#desktop[i - 1];
          return (
            prev &&
            s.cursor.some((v, j) => v !== prev.cursor[j]) &&
            s.motionAfter.every((v, j) => v === prev.motionBefore[j])
          );
        }).length,
        cursorUnchanged: this.#desktop.every((s) =>
          s.cursor.every((n, i) => n === baseline.cursor[i]),
        ),
        clipboardChangesWithoutHID: this.#desktop.filter((s, i) => {
          const prev = this.#desktop[i - 1];
          return prev && s.clipboard !== prev.clipboard && !s.inputSincePrevious;
        }).length,
        noBrowzerAudio: this.#desktop.some((s) => !s.outputs)
          ? null
          : this.#desktop.every((s) => !s.outputs?.some(owned)),
      },
    };
  }
}
