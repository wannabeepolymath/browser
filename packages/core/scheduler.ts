import { Refusal } from ".";

type Waiter = () => void;

// FIFO within each priority. An admitted operation keeps the slot until it releases it.
export class Slots {
  #humans: Waiter[] = [];
  #ordinary: Waiter[] = [];
  #humanStreak = 0;
  constructor(private available: number) {
    if (!Number.isSafeInteger(available) || available < 1)
      throw new RangeError("Slot capacity must be a positive safe integer");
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
  constructor({ tasks = 5, pages = 20, screenshots = 2 } = {}) {
    this.tasks = new Slots(tasks);
    this.pages = new Slots(pages);
    this.screenshots = new Slots(screenshots);
  }
}
