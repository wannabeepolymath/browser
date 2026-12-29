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
  #used = 0;
  #capacity = 0;
  constructor(capacity: number) {
    this.resize(capacity);
  }
  resize(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1)
      throw new RangeError("Slot capacity must be a positive safe integer");
    this.#capacity = capacity;
    this.#drain();
  }
  get occupied() {
    return this.#used > 0;
  }
  tryAcquire() {
    if (this.#used >= this.#capacity) return;
    this.#used++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#used--;
      this.#drain();
    };
  }
  #drain() {
    while (this.#used < this.#capacity && (this.#humans.length || this.#ordinary.length)) {
      // Let at most three humans pass the oldest ordinary waiter.
      if (this.#humans.length && this.#humanStreak < 3) {
        if (this.#ordinary.length) this.#humanStreak++;
        this.#humans.shift()?.();
      } else {
        this.#humanStreak = 0;
        this.#ordinary.shift()?.();
      }
    }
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
  #preset: keyof typeof presets;
  get preset() {
    return this.#preset;
  }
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
    private sampleLoad: (preset: keyof typeof presets) => number = () => 0,
  ) {
    if (!Object.hasOwn(presets, preset))
      throw new UnknownPreset("BROWZER_PRESET must be battery-saver, balanced or performance.");
    this.#preset = preset as keyof typeof presets;
    tasks ??= presets[this.preset].tasks;
    pages ??= presets[this.preset].pages;
    this.limits = { tasks, pages, screenshots };
    this.tasks = new Slots(tasks);
    this.pages = new Slots(pages);
    this.screenshots = new Slots(screenshots);
  }

  setPreset(preset: keyof typeof presets) {
    this.#preset = preset;
    // The service holds a reference to these limits for status and busy replies.
    Object.assign(this.limits, presets[preset]);
    this.tasks.resize(this.limits.tasks);
    this.pages.resize(this.limits.pages);
  }

  pressureHolding() {
    const load = this.sampleLoad(this.preset);
    // Allow a short backlog, then wait for demand to fall to one job per core.
    this.#high = this.#high ? load > 1 : load >= 1.5;
    return this.#high;
  }
}
