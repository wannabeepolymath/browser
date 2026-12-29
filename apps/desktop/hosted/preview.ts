import type { WebContents } from "electron";
import type { FrameHandler, PreviewOptions } from "../../../packages/browser-runtime/preview";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { Refusal } from "../../../packages/core/index.ts";

type Stream = { onPointer: PreviewOptions["onPointer"]; rank: () => number; stop: () => Promise<void> };
const streams = new Map<WebContents, Stream>();

export const pointerFor = (wc: WebContents) => streams.get(wc)?.onPointer;

export async function preview(
  wc: WebContents,
  { width, height, quality, priority = 0, onPointer }: PreviewOptions,
  human: () => boolean,
  onFrame: FrameHandler,
) {
  if (
    ![width, height, quality].every((n) => Number.isInteger(n) && n > 0) ||
    width > 4096 ||
    height > 4096 ||
    quality > 100
  )
    throw new Refusal("invalid_request", "Invalid preview size or quality");
  const rank = () => (human() ? Infinity : priority);
  if (streams.has(wc)) throw new Refusal("denied", "Preview already active");
  if (streams.size >= 2) {
    const lowest = [...streams.values()].sort((a, b) => a.rank() - b.rank())[0];
    if (!lowest || lowest.rank() > rank()) throw new Refusal("denied", "Preview limit");
    await lowest.stop();
    if (streams.has(wc) || streams.size >= 2) throw new Refusal("denied", "Preview limit");
  }
  if (wc.isDestroyed()) throw new Refusal("closed", "Page closed");
  const client = wc.debugger;
  let stopped: Promise<void> | undefined;
  let busy = false;
  const frame: Parameters<typeof client.on>[1] = async (_, method, event, session) => {
    if (session || method !== "Page.screencastFrame" || stopped) return;
    const { sessionId, metadata, data } = event;
    try {
      if (busy) return;
      busy = true;
      try {
        await onFrame({
          data: Buffer.from(data, "base64"),
          timestamp: metadata.timestamp * 1000 || Date.now(),
          viewportWidth: metadata.deviceWidth,
          viewportHeight: metadata.deviceHeight,
        });
      } finally {
        busy = false;
      }
    } catch {
      void stop();
    } finally {
      if (!stopped) void client.sendCommand("Page.screencastFrameAck", { sessionId }).catch(stop);
    }
  };
  function stop(): Promise<void> {
    return (stopped ??= started
      .catch(() => {})
      .then(async () => {
        client.off("message", frame);
        wc.off("destroyed", stop);
        if (!wc.isDestroyed()) await client.sendCommand("Page.stopScreencast").catch(() => {});
        streams.delete(wc);
      }));
  }
  streams.set(wc, { rank, stop, onPointer });
  wc.once("destroyed", stop);
  client.on("message", frame);
  const started = client.sendCommand("Page.startScreencast", {
    format: "jpeg",
    quality,
    maxWidth: width,
    maxHeight: height,
  });
  try {
    await started;
    return stop;
  } catch (error) {
    await stop();
    throw error;
  }
}
