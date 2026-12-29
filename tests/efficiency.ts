import assert from "node:assert/strict";
import { isOperation } from "../packages/protocol";
import { type Client, connect } from "../packages/sdk";

export type Sample = {
  calls: number;
  actionCalls: number;
  responseBytes: number;
  resultBytes: number;
  estimatedTokens: number;
  wallMs: number;
};

// One dedicated connection per task. Count attempts at dispatch (even rejections),
// frames at receipt, and compact SDK results only on successful resolution.
export async function recordedAgent(socketPath: string, signal?: AbortSignal) {
  let start: number | undefined;
  let end: number | undefined;
  let calls = 0;
  let actionCalls = 0;
  let responseBytes = 0;
  let resultBytes = 0;
  let estimatedTokens = 0;
  const connection = await connect({
    name: "efficiency",
    socketPath,
    onResponseBytes(bytes) {
      if (start !== undefined && end === undefined) responseBytes += bytes;
    },
  });

  const client = new Proxy(connection, {
    get(target, key) {
      if (!isOperation(key)) return Reflect.get(target, key);
      // Tasks use unary RPCs only. Never silently bypass accounting via a stream.
      if (key === "events_subscribe") throw Error("Streaming is outside this benchmark");
      return async (params: never, abort?: AbortSignal) => {
        if (key === "session_create") start ??= performance.now();
        assert(start !== undefined && end === undefined, "Operation outside task");
        calls++;
        if (key === "action_run") actionCalls++;
        const result = await target[key](params, abort ?? signal);
        if (key === "task_complete") end = performance.now();
        const bytes = Buffer.byteLength(JSON.stringify(result));
        resultBytes += bytes;
        estimatedTokens += Math.ceil(bytes / 4);
        return result;
      };
    },
  }) satisfies Client;

  return {
    client,
    sample(): Sample {
      assert(start !== undefined && end !== undefined, "Task did not complete");
      return {
        calls,
        actionCalls,
        responseBytes,
        resultBytes,
        estimatedTokens,
        wallMs: end - start,
      };
    },
  };
}
