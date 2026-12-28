import type { CallToolResult, ImageContent } from "@modelcontextprotocol/server";
import type { Capacity, ErrorCode, Observation, Output } from "@pool/protocol";
import sharp from "sharp";
import { z } from "zod";

export const approvalAdvice =
  "On approval_required, this session blocks action_run (no snapshots), tab_create, tab_close, download_export and task_complete. Check approval_status with approvalId. If approved, retry the identical reviewed click with the same ref exactly once. On stale_snapshot, take a new snapshot.";

const advice: Record<ErrorCode, string> = {
  action_failed: "Check the page and diagnostics before retrying.",
  engine_unavailable:
    "The requested browser engine is unavailable. Ask the owner to check the Pool control centre before restarting the service, which stops all tasks.",
  stale_snapshot: "Check control_status for the generation and take a new snapshot.",
  element_not_found: "Take a new snapshot and choose a visible element.",
  approval_required: approvalAdvice,
  outcome_unknown: "Check the website for the outcome before retrying.",
  session_not_found: "Use session_list to find your active sessions.",
  tab_not_found: "Use tab_list to find a tab in your session.",
  session_paused: "Check session_status before resuming.",
  not_owner:
    "Use control_status with afterGeneration set to the last generation and waitMs 30000. While the human has control, repeat for up to two minutes. Take a fresh snapshot when control returns.",
  permission_denied: "Pool refused this operation. Stop and report the blocked step to the owner.",
  unauthorized: "Reconnect to the service.",
  busy: "Check service status and available capacity before retrying.",
  invalid_request: "Check the tool arguments and supported options.",
  timeout: "Check session_status before retrying.",
  cancelled: "Check session_status before continuing.",
};

export function reply(data: Record<string, unknown>, image?: ImageContent): CallToolResult {
  const text = { type: "text" as const, text: JSON.stringify(data) };
  return { structuredContent: data, content: image ? [image, text] : [text] };
}

export function failure(code: ErrorCode, extra = {}, capacity?: Capacity): CallToolResult {
  if (code === "busy" && capacity?.resource === "sessions") {
    const message = `All ${capacity.limit} agent sessions are in use. Retry the same call shortly with the same arguments. Do not change any options.`;
    return { ...reply({ code, message, capacity, ...extra }), isError: true };
  }
  return { ...reply({ code, message: advice[code], ...extra }), isError: true };
}

const limit = 16000;
// The wire protocol uses z.custom for observations and PNG bytes for screenshots.
// Describe the JSON projection here, keeping binary data only in the image block.
export const actionOutput = z.union([
  z.null(),
  z.string().max(limit),
  z.object({ met: z.boolean() }),
  z.object({ sourceOrigin: z.string(), targetOrigin: z.string() }),
  z.object({
    url: z.string(),
    title: z.string(),
    text: z.string(),
    truncated: z.boolean(),
    elements: z.array(
      z.object({
        ref: z.string(),
        tag: z.string(),
        label: z.string(),
        testId: z.string().nullable(),
      }),
    ),
  }),
  z.object({ width: z.int(), height: z.int(), reduced: z.boolean() }),
]);

function snapshot(value: Observation) {
  const result: Observation = {
    url: value.url.slice(0, 1024),
    title: value.title.slice(0, 512),
    elements: [],
    text: value.text.slice(0, 6000),
    truncated: value.truncated || value.text.length > 6000,
  };
  let remaining = limit - JSON.stringify(result).length;
  for (const el of value.elements) {
    remaining -= JSON.stringify(el).length + 1;
    if (remaining < 0) break;
    result.elements.push(el);
  }
  return {
    result,
    truncated:
      result.truncated ||
      result.url !== value.url ||
      result.title !== value.title ||
      result.elements.length !== value.elements.length,
  };
}

export async function actionResult(value: Output<"action_run">, extra = {}) {
  if (value === null) return reply({ result: null, ...extra });
  if (typeof value === "string")
    return reply({ result: value.slice(0, limit), truncated: value.length > limit, ...extra });
  if ("sourceOrigin" in value || "met" in value) return reply({ result: value, ...extra });
  if (!("base64" in value)) return reply({ ...snapshot(value), ...extra });
  const png = sharp(Buffer.from(value.base64, "base64"));
  const original = await png.metadata();
  for (const size of [4096, 2048, 1024, 512]) {
    const { data, info } = await png
      .clone()
      .resize(size, size, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: size === 4096 ? 82 : 65 })
      .toBuffer({ resolveWithObject: true });
    if (data.length > 1024 * 1024) continue;
    const { width, height } = info;
    const reduced = size !== 4096 || width !== original.width || height !== original.height;
    return reply(
      { result: { width, height, reduced }, ...extra },
      {
        type: "image",
        mimeType: "image/jpeg",
        data: data.toString("base64"),
      },
    );
  }
  return failure("invalid_request", extra);
}
