import type { AgentSession } from "@browzer/browser-runtime";
import type { Input, PreviewFrame, PreviewPointer } from "@browzer/protocol";
import { Fault } from "./tasks";

// Each connection owns its subscriptions. The engine drops new frames until the
// client acknowledges that it has finished handling the last one.
export function previews(send: (frame: PreviewFrame | PreviewPointer) => void) {
  const streams = new Map<string, { tabId: string; stop: () => Promise<void>; ack?: () => void }>();
  async function remove(id: string) {
    const stream = streams.get(id);
    if (!stream) throw new Fault("permission_denied");
    streams.delete(id);
    stream.ack?.();
    await stream.stop();
  }
  return {
    has: (tabId: string) => [...streams.values()].some((s) => s.tabId === tabId),
    async add(browser: AgentSession, options: Input<"preview_subscribe">) {
      const { tabId, width = 960, height = 640, quality = 70, priority = 0, pointer } = options;
      const subscriptionId = crypto.randomUUID();
      const stream: { tabId: string; stop: () => Promise<void>; ack?: () => void } = {
        tabId,
        stop: async () => {
          const stop = await started;
          await stop();
        },
      };
      streams.set(subscriptionId, stream);
      function onPointer(x: number, y: number) {
        if (streams.has(subscriptionId))
          send({ tabId, subscriptionId, pointer: { x, y, timestamp: Date.now() } });
      }
      const started = browser.preview(
        tabId,
        { width, height, quality, priority, ...(pointer && { onPointer }) },
        ({ data, ...meta }) => {
          const stream = streams.get(subscriptionId);
          if (!stream) return;
          // ponytail: The label follows the next frame. For instant changes, send a
          // navigation update on this subscription.
          const origin = browser.origin(tabId);
          const host = origin && URL.parse(origin)?.host;
          return new Promise<void>((resolve) => {
            stream.ack = resolve;
            send({
              ...meta,
              tabId,
              host: host || null,
              subscriptionId,
              base64: data.toString("base64"),
            });
          });
        },
      );
      try {
        await started;
      } catch (error) {
        streams.delete(subscriptionId);
        throw error;
      }
      return { subscriptionId };
    },
    ack(id: string) {
      streams.get(id)?.ack?.();
    },
    remove,
    async close(tabId?: string) {
      await Promise.all(
        [...streams].filter(([, s]) => !tabId || s.tabId === tabId).map(([id]) => remove(id)),
      );
    },
  };
}
