import { Refusal } from ".";

type Waiter = { human: boolean; admit: () => void };

// FIFO within each priority. An admitted operation keeps the slot until it releases it.
export class Slots {
  #queue: Waiter[] = [];
  constructor(private available: number) {}
  tryAcquire() {
    if (!this.available) return;
    this.available--;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.available++;
      this.#queue.shift()?.admit();
    };
  }
  async acquire(signal: AbortSignal, human = false) {
    signal.throwIfAborted();
    const slot = this.tryAcquire();
    if (slot) return slot;
    return new Promise<() => void>((resolve, reject) => {
      const cancel = () => {
        this.#queue.splice(this.#queue.indexOf(waiter), 1);
        reject(new Refusal("closed", "Cancelled while queued"));
      };
      const waiter: Waiter = {
        human,
        admit: () => {
          signal.removeEventListener("abort", cancel);
          const release = this.tryAcquire();
          if (release) resolve(release);
        },
      };
      const before = human ? this.#queue.findIndex((w) => !w.human) : -1;
      if (before === -1) this.#queue.push(waiter);
      else this.#queue.splice(before, 0, waiter);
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
