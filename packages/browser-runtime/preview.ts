import { Refusal, Slots } from "@browzer/core";
import type { Page } from "playwright-core";

export type PreviewOptions = {
  width: number;
  height: number;
  quality: number;
  priority?: number;
  onPointer?: (x: number, y: number) => void;
};
export type PreviewFrame = {
  data: Buffer;
  timestamp: number;
  viewportWidth: number;
  viewportHeight: number;
};
export type FrameHandler = (frame: PreviewFrame) => void | Promise<void>;

type Stream = {
  onPointer: PreviewOptions["onPointer"];
  priority: () => number;
  stop: () => Promise<void>;
};

export class Previews {
  // Long-running streams have their own scheduler slots so screenshots cannot starve.
  #slots = new Slots(2);
  #active = new Map<Page, Stream>();
  pointer(page: Page) {
    return this.#active.get(page)?.onPointer;
  }
  async start(
    page: Page,
    { width, height, quality, priority = 0, onPointer }: PreviewOptions,
    human: () => boolean,
    onFrame: FrameHandler,
  ) {
    const rank = () => (human() ? Infinity : priority);
    if (this.#active.has(page)) throw new Refusal("denied", "Preview already active");
    let release = this.#slots.tryAcquire();
    if (!release) {
      const lowest = [...this.#active.values()].sort((a, b) => a.priority() - b.priority())[0];
      if (!lowest || lowest.priority() > rank()) throw new Refusal("denied", "Preview limit");
      await lowest.stop();
      if (this.#active.has(page)) throw new Refusal("denied", "Preview already active");
      release = this.#slots.tryAcquire();
      if (!release) throw new Refusal("denied", "Preview limit");
    }
    let stopped: Promise<void> | undefined;
    let busy = false;
    const stop = () =>
      (stopped ??= started
        .catch(() => {})
        .then(async () => {
          page.off("close", stop);
          if (!page.isClosed()) await page.screencast.stop().catch(() => {});
          this.#active.delete(page);
          release();
        }));
    this.#active.set(page, { priority: rank, stop, onPointer });
    page.once("close", stop);
    const started = page.screencast.start({
      size: { width, height },
      quality,
      onFrame: async (frame) => {
        if (stopped || busy) return;
        busy = true;
        try {
          await onFrame(frame);
        } catch {
          void stop();
        } finally {
          busy = false;
        }
      },
    });
    try {
      await started;
      return stop;
    } catch (error) {
      await stop();
      throw error;
    }
  }
}
