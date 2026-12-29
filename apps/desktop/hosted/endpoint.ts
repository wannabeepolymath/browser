import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";
import type { ErrorCode } from "@browzer/protocol";
import type { Session } from "electron";
import type { ClickFacts, DriverAction } from "../../../packages/browser-runtime/driver";
import type { HumanInput } from "../../../packages/browser-runtime/input";
import type { PreviewOptions } from "../../../packages/browser-runtime/preview";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { DestinationChanged } from "../../../packages/browser-runtime/destinations.ts";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { Refusal } from "../../../packages/core/index.ts";
import type { DriverRequest, DriverResponse } from "../driver-pipe";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { fileOriginPrefix, fromDesktop, metadataPrefix, pipeWriter } from "../driver-pipe.ts";
import type { hostedDriver, HostedPageDriver } from "./driver";

type Call = Exclude<DriverRequest, { op: "cancel" | "ack" }>;
type Page = {
  driver: HostedPageDriver;
  sessionId: string;
  generation: number;
  applied: number;
  initialPopup: boolean;
  tail: Promise<void>;
  check?: (dispatch?: boolean) => void;
};

function facts(info: ClickFacts) {
  const origin = new URL(info.url).origin;
  return { ...info, url: origin === "null" ? "about:blank" : origin, testId: null };
}

export function driverEndpoint(
  output: Writable,
  fail: () => void,
  create: typeof hostedDriver,
  owner?: Session,
  diagnose?: (error: unknown, op: DriverRequest["op"], action?: string, generation?: number) => void,
) {
  const writer = pipeWriter(fromDesktop, output);
  const sessions = new Map<string, ReturnType<typeof hostedDriver>>();
  const pages = new Map<string, Page>();
  const streams = new Map<
    string,
    { pageId: string; sessionId: string; stop: () => Promise<void> }
  >();
  const pending = new Map<string, string | undefined>();
  const cancelled = new Set<string>();
  const opening = new Map<string, { pageId: string; controller: AbortController }>();
  let sequence = 0;
  let closed = false;
  let closing: Promise<void[]> | undefined;
  const emit = (message: DriverResponse) => {
    if (!closed) void writer.send(message).catch(fail);
  };
  async function stop(id: string) {
    const stream = streams.get(id);
    streams.delete(id);
    writer.ack(id);
    await stream?.stop();
  }
  async function end(sessionId: string) {
    const session = sessions.get(sessionId);
    sessions.delete(sessionId);
    for (const [id, owner] of pending) if (owner === sessionId) pending.delete(id);
    await session?.close();
  }
  async function run(call: Call, page: Page | undefined, check: (dispatch?: boolean) => void) {
    if (call.op === "stopPreview") return stop(call.subscriptionId);
    const { sessionId } = call;
    if (call.op === "openSession") {
      if (sessions.has(sessionId)) throw new Refusal("invalid_request", "Duplicate session");
      if (call.options.shared && !owner) throw new Refusal("closed", "No shared session");
      sessions.set(
        sessionId,
        create(
          join(tmpdir(), `browzer-hosted-${randomUUID()}`),
          {
            localOrigins: call.options.localOrigins ?? [],
            ...(call.options.viewport && { viewport: call.options.viewport }),
          },
          call.options.shared ? owner : undefined,
        ),
      );
      return sessionId.startsWith(metadataPrefix) ? "metadata" : undefined;
    }
    const session = sessions.get(sessionId);
    if (!session) throw new Refusal("closed", "Session closed");
    if (call.op === "closeSession") return end(sessionId);
    if (call.op === "allowOrigin") {
      if (!session.allowOrigin) throw new Refusal("denied", "Not a shared session");
      return session.allowOrigin(call.origin);
    }
    if (call.op === "stopDiagnostics") return session.stopDiagnostics();
    if (!("pageId" in call)) throw Error("Invalid request");
    const { pageId, generation } = call;
    const popup = pageId.startsWith("popup:") ? pageId : undefined;
    if (popup && !page && call.op === "closePage" && generation === 0)
      return session.discardPopup?.(popup);
    if (call.op === "openPage") {
      if (page || generation !== 0) throw new Refusal("invalid_request", "Invalid page");
      const controller = new AbortController();
      opening.set(call.id, { pageId, controller });
      let ended = false;
      const driver = await session.openPage(
        (event) => {
          if (event.type === "lost" || event.type === "closed") ended = true;
          const current = pages.get(pageId);
          if (!current) return;
          const base = { v: 1, pageId, sequence: ++sequence } as const;
          if (event.type === "chooser") {
            const { id: requestId, fileOrigin, ...rest } = event.request;
            emit({
              ...base, event: "chooser", generation: current.applied, requestId, ...rest,
              ...(sessionId.startsWith(fileOriginPrefix) && fileOrigin && { fileOrigin }),
            });
          } else if (event.type === "navigation" || event.type === "siteBlocked")
            emit({ ...base, event: event.type, origin: event.origin });
          else {
            pages.delete(pageId);
            for (const [id, stream] of streams)
              if (stream.pageId === pageId) void stop(id).catch(fail);
            if (!sessions.has(sessionId)) return;
            if (event.type === "lost") {
              emit({ v: 1, sequence, sessionId, event: "sessionLost" });
              void end(sessionId).catch(fail);
            } else emit({ ...base, event: "closed" });
          }
        },
        (dispatch) => {
          const active = pages.get(pageId)?.check;
          if (!active) throw new Refusal("closed", "Page closed");
          active(dispatch);
        },
        controller.signal,
        popup,
      );
      if (ended) throw new Refusal("closed", "Page closed");
      if (!sessions.has(sessionId)) {
        await driver.close();
        throw new Refusal("closed", "Session closed");
      }
      pages.set(pageId, {
        driver, sessionId, generation, applied: 0, initialPopup: !!popup, tail: Promise.resolve(),
      });
      return;
    }
    if (!page || page.sessionId !== sessionId) throw new Refusal("closed", "Missing page");
    const d = page.driver;
    if (call.op === "metadata") {
      check(false);
      const value = await d.metadata?.(generation);
      check(false);
      return value;
    }
    page.check = check;
    check(false);
    switch (call.op) {
      case "setControl":
        await d.setControl(generation, call.human);
        page.applied = generation;
        return;
      case "closePage":
        return d.close();
      case "diagnostics": {
        const log = await d.diagnostics();
        if (!log?.downloads) return log;
        const sources = log.downloads.flatMap(({ downloadId }) =>
          downloadId ? (d.download?.(downloadId) ?? []) : [],
        );
        return { ...log, sources };
      }
      case "inspectClick":
        return facts(await d.inspectClick(generation, call.ref, undefined, call.submit));
      case "activate": {
        const id = `popup:${call.id}`;
        const scope: NonNullable<Parameters<typeof d.activate>[4]> = {
          native: { id, check: () => check(false) },
        };
        try {
          const result = await d.activate(generation, call.ref, call.expected, undefined, scope);
          if (scope.popup) return { popup: scope.popup };
          return result && { changed: facts(result.changed) };
        } catch (error) {
          if (scope.popup) await session.discardPopup?.(id);
          throw error;
        }
      }
      case "execute": {
        if (page.initialPopup && call.action.kind === "goto") {
          // The service still holds the slot provisionally. A normal closePage
          // waits on this page's tail, so abort the window directly on cancel.
          const controller = new AbortController();
          opening.set(call.id, { pageId, controller });
          const stopped = Promise.withResolvers<never>();
          controller.signal.addEventListener("abort", () => {
            void d.close().then(
              () => stopped.reject(new Refusal("closed", "Popup cancelled")),
              stopped.reject,
            );
          }, { once: true });
          try {
            await Promise.race([d.execute(generation, call.action), stopped.promise]);
            page.initialPopup = false;
            return;
          } finally {
            opening.delete(call.id);
          }
        }
        const value = await d.execute(generation, call.action as DriverAction);
        return Buffer.isBuffer(value) ? { base64: value.toString("base64") } : value;
      }
      case "answerFiles":
        return d.answerFiles(generation, call.requestId, call.paths);
      case "humanInput":
        return d.humanInput(generation, call.input as HumanInput);
      case "preview": {
        const { subscriptionId } = call;
        const options = call.options as PreviewOptions;
        if (call.options.pointer)
          options.onPointer = (x, y) => {
            if (streams.has(subscriptionId))
              emit({ v: 1, event: "pointer", sequence: ++sequence, pageId, subscriptionId, x, y });
          };
        const unsubscribe = await d.preview(options, ({ data, ...size }) => {
          emit({
            v: 1,
            event: "frame",
            sequence: ++sequence,
            frame: { ...size, tabId: pageId, subscriptionId, base64: data.toString("base64") },
          });
        });
        streams.set(subscriptionId, { pageId, sessionId, stop: unsubscribe });
      }
    }
  }

  function receive(call: DriverRequest) {
    if (closed) return;
    if (call.op === "ack") return void writer.ack(call.subscriptionId);
    const { id } = call;
    if (call.op === "cancel") {
      if (pending.has(id)) cancelled.add(id);
      opening.get(id)?.controller.abort();
      return;
    }
    const closing = call.op === "closeSession" || call.op === "closePage";
    if (pending.has(id) || (!closing && pending.size >= 64)) return fail();
    pending.set(
      id,
      "sessionId" in call ? call.sessionId : streams.get(call.subscriptionId)?.sessionId,
    );
    const page = "pageId" in call ? pages.get(call.pageId) : undefined;
    if ((call.op === "closePage" && call.generation === 0) ||
        (call.op === "setControl" && call.generation === 1 && call.human))
      for (const [key, item] of opening)
        if (item.pageId === call.pageId && pending.get(key) === call.sessionId)
          item.controller.abort(new Refusal("closed", "Page opening cancelled"));
    // Ownership changes invalidate work immediately, even behind an awaited effect.
    if (
      page &&
      call.op === "setControl" &&
      call.sessionId === page.sessionId &&
      call.generation === page.generation + 1
    ) {
      page.generation++;
      page.driver.stopSettling?.();
      if (call.human) page.driver.pauseDiagnostics?.(call.generation);
    }
    if (page && call.op === "closePage" && page.sessionId === call.sessionId && page.generation === call.generation)
      page.driver.stopSettling?.();
    let dispatched = false;
    function check(mark = true) {
      if (closed || cancelled.has(id)) throw new Refusal("closed", "Cancelled");
      if (
        page &&
        "pageId" in call &&
        (!sessions.has(page.sessionId) ||
          pages.get(call.pageId) !== page ||
          (call.op !== "setControl" && call.generation !== page.generation))
      )
        throw new Refusal("stale", "Ownership changed");
      if (mark) dispatched = true;
    }
    async function perform() {
      try {
        const result = await run(call as Call, page, check);
        if (!closed)
          await writer.send({ v: 1, id, dispatched, result: result ?? null } as DriverResponse);
      } catch (error) {
        try {
          diagnose?.(
            error,
            call.op,
            call.op === "execute" ? call.action.kind : undefined,
            "generation" in call ? call.generation : undefined,
          );
        } catch {
          // A local observer cannot change the agent's reply.
        }
        if (call.op === "activate" && page?.sessionId === call.sessionId)
          page.driver.discardClick?.();
        if (error instanceof DestinationChanged && dispatched)
          return emit({
            v: 1,
            id,
            error: "permission_denied",
            dispatched: true,
            destinationChanged: true,
          });
        let code: ErrorCode = "action_failed";
        if (!dispatched) {
          try {
            check(false);
          } catch (reason) {
            error = reason;
          }
        }
        if (error instanceof Refusal) {
          if (error.code === "denied") code = "permission_denied";
          if (error.code === "stale") code = "stale_snapshot";
          if (error.code === "closed") code = "cancelled";
          if (error.code === "invalid_request") code = "invalid_request";
        }
        emit({ v: 1, id, dispatched, error: code });
      } finally {
        opening.delete(id);
        if (page && call.op !== "metadata") delete page.check;
        pending.delete(id);
        cancelled.delete(id);
      }
    }
    // An unresponsive metadata read must not delay input, takeover or close.
    if (page && call.op !== "metadata") page.tail = page.tail.then(perform).catch(fail);
    else void perform().catch(fail);
  }
  return {
    receive,
    close() {
      closed = true;
      return (closing ??= Promise.all([...sessions.keys()].map(end)));
    },
  };
}
