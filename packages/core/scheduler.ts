import { Refusal } from ".";

type Waiter = () => void;

const presets = {
  "battery-saver": { tasks: 2, pages: 8 },
  balanced: { tasks: 5, pages: 20 },
  performance: { tasks: 8, pages: 32 },
};

export class UnknownPreset extends Error {}

// FIFO within each priority. An admitted operation keeps the slot until it releases it.
export class Slots {
  #humans: Waiter[] = [];
  #ordinary: Waiter[] = [];
  #humanStreak = 0;
  private readonly capacity: number;
  constructor(private available: number) {
    if (!Number.isSafeInteger(available) || available < 1)
      throw new RangeError("Slot capacity must be a positive safe integer");
    this.capacity = available;
  }
  get occupied() {
    return this.available < this.capacity;
  }
  tryAcquire() {
    if (!this.available) return;
    this.available--;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.available++;
      // Let at most three humans pass the oldest ordinary waiter.
      if (this.#humans.length && this.#humanStreak < 3) {
        if (this.#ordinary.length) this.#humanStreak++;
        this.#humans.shift()?.();
      } else {
        this.#humanStreak = 0;
        this.#ordinary.shift()?.();
      }
    };
  }
  async acquire(signal: AbortSignal, human = false) {
    signal.throwIfAborted();
    const slot = this.tryAcquire();
    if (slot) return slot;
    return new Promise<() => void>((resolve, reject) => {
      const queue = human ? this.#humans : this.#ordinary;
      const cancel = () => {
        queue.splice(queue.indexOf(admit), 1);
        if (!this.#ordinary.length) this.#humanStreak = 0;
        reject(new Refusal("closed", "Cancelled while queued"));
      };
      const admit = () => {
        signal.removeEventListener("abort", cancel);
        const release = this.tryAcquire();
        if (release) resolve(release);
      };
      queue.push(admit);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }
}

export class Scheduler {
  readonly tasks: Slots;
  readonly pages: Slots;
  readonly screenshots: Slots;
  readonly preset: keyof typeof presets;
  readonly limits;
  #high = false;
  constructor(
    {
      preset = "balanced",
      tasks,
      pages,
      screenshots = 2,
    }: {
      preset?: string;
      tasks?: number;
      pages?: number;
      screenshots?: number;
    } = {},
    private sampleLoad: () => number = () => 0,
  ) {
    if (!Object.hasOwn(presets, preset))
      throw new UnknownPreset("BROWZER_PRESET must be battery-saver, balanced or performance.");
    this.preset = preset as keyof typeof presets;
    tasks ??= presets[this.preset].tasks;
    pages ??= presets[this.preset].pages;
    this.limits = { tasks, pages, screenshots };
    this.tasks = new Slots(tasks);
    this.pages = new Slots(pages);
    this.screenshots = new Slots(screenshots);
  }

  pressureHolding() {
    const load = this.sampleLoad();
    // Allow a short backlog, then wait for demand to fall to one job per core.
    this.#high = this.#high ? load > 1 : load >= 1.5;
    return this.#high;
  }
}
