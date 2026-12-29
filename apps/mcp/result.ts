import type { ActionRequest, Capacity, ErrorCode, Observation, Output } from "@browzer/protocol";
import {
  emergencyStoppedMessage,
  observedResult,
  snapshotResult,
  tableResult,
} from "@browzer/protocol";
import { BrowzerError } from "@browzer/sdk";
import type { CallToolResult, ImageContent } from "@modelcontextprotocol/server";
import sharp from "sharp";
import { z } from "zod";

export const siteHint =
  "blockedOrigin identifies a site Browzer did not open because the owner has not allowed it. Use goto on that site to ask.";
export const approvalAdvice =
  "On shared navigation, approval_required can mean the owner must allow the site. On approval_required, leave the reviewed tab in this session alone (no snapshots). On other tabs, use only snapshot, text, table or wait with text. Other actions wait. Check approval_status with approvalId. If approved, retry the reviewed action unchanged with the same ref exactly once before starting another consequential action. Keep both refs for drag. On stale_snapshot, take a new snapshot.";

const advice: Record<ErrorCode, string> = {
  action_failed: "Check the page and diagnostics before retrying.",
  emergency_stopped: emergencyStoppedMessage,
  pending_verification: "The owner must check an earlier action. Do not retry; tell your user.",
  mode_unavailable: "Check availableModes in status before choosing a login mode.",
  engine_unavailable:
    "The requested browser engine is unavailable. Ask the owner to check the Browzer control centre before restarting the service, which stops all tasks.",
  stale_snapshot: "Check control_status for the generation and take a new snapshot.",
  element_not_found: "Take a new snapshot and choose a visible element.",
  approval_required: approvalAdvice,
  outcome_unknown: "Check the website for the outcome before retrying.",
  session_not_found: "Use session_list to find your active sessions.",
  tab_not_found: "Use tab_list to find a tab in your session.",
  session_paused: "Check session_status before resuming.",
  not_owner:
    "Use control_status with afterGeneration set to the last generation and waitMs 30000. While the human has control, repeat for up to two minutes. Take a fresh snapshot when control returns.",
  permission_denied:
    "Browzer refused this operation. Stop and report the blocked step to the owner.",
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
// The wire protocol uses PNG bytes for screenshots.
// Describe the JSON projection here, keeping binary data only in the image block.
export const actionOutput = z.union([
  z.null(),
  z.string().max(limit),
  tableResult,
  z.object({ met: z.boolean() }),
  z.object({ sourceOrigin: z.string(), targetOrigin: z.string() }),
  snapshotResult,
  observedResult,
  z.object({ width: z.int(), height: z.int(), reduced: z.boolean() }),
]);

function snapshot(value: Observation) {
  const result: Observation = {
    id: value.id,
    url: value.url.slice(0, 1024),
    title: value.title.slice(0, 512),
    elements: [],
    text: value.text.slice(0, 6000),
    truncated: value.truncated || value.text.length > 6000,
  };
  // Keep the historical clipping boundary when adding the opaque id.
  let remaining = limit - JSON.stringify({ ...result, id: undefined }).length;
  for (const el of value.elements) {
    remaining -= JSON.stringify(el).length + 1;
    if (remaining < 0) break;
    result.elements.push(el);
  }
  result.truncated ||=
    result.url !== value.url ||
    result.title !== value.title ||
    result.elements.length !== value.elements.length;
  return {
    result,
    truncated: result.truncated,
    ...(result.truncated && {
      notice: "Snapshot truncated. Take another snapshot with a narrower ref.",
    }),
  };
}

type ActionValue = Exclude<Output<"action_run">, { blockedOrigin: string }>;
export async function actionResult(value: ActionValue, offset = 0) {
  if (value === null) return reply({ result: null });
  if (typeof value === "string") {
    // Never split a surrogate pair across two JSON results.
    const end = (value.codePointAt(limit - 1) ?? 0) > 0xffff ? limit - 1 : limit;
    const truncated = value.length > end;
    return reply({
      result: value.slice(0, end),
      truncated,
      ...(truncated && { nextOffset: offset + end }),
    });
  }
  if ("actionResult" in value) {
    if (!value.observation || "lines" in value.observation) return reply({ result: value });
    const { result, ...metadata } = snapshot(value.observation);
    return reply({
      result: { actionResult: value.actionResult, observation: result },
      ...metadata,
    });
  }
  if ("rows" in value)
    return reply({
      result: value,
      truncated: value.truncated,
      ...(value.nextOffset !== undefined && { nextOffset: value.nextOffset }),
    });
  if ("sourceOrigin" in value || "met" in value || "tables" in value)
    return reply({ result: value });
  if ("lines" in value) return reply({ result: value });
  if (!("base64" in value)) return reply(snapshot(value));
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
      { result: { width, height, reduced } },
      {
        type: "image",
        mimeType: "image/jpeg",
        data: data.toString("base64"),
      },
    );
  }
  return failure("invalid_request");
}

// Only ids, never page content. A clipped view cannot anchor a replacement range.
export function snapshotActions() {
  const complete = new Set<string>();
  return async (
    input: ActionRequest,
    run: (request: ActionRequest) => Promise<Output<"action_run">>,
  ) => {
    const { action, tabId, generation } = input;
    const since = action.kind === "snapshot" ? action.since : input.since;
    if (since && !complete.has(since)) {
      if (action.kind === "snapshot") {
        const { since: _, ...read } = action;
        input = { ...input, action: read };
      } else {
        const { since: _, ...request } = input;
        input = request;
      }
    }
    let blockedOrigin: string | undefined;
    async function read(request: ActionRequest) {
      const value = await run(request);
      if (value && typeof value === "object" && "blockedOrigin" in value) {
        blockedOrigin = value.blockedOrigin;
        return value.actionResult;
      }
      return value;
    }
    let value = await read(input);
    const view =
      value &&
      typeof value === "object" &&
      ("actionResult" in value ? value.observation : "elements" in value && value);
    if (
      view &&
      "lines" in view &&
      (view.url.length > 1024 ||
        view.lines.join("\n").length > 6000 ||
        JSON.stringify(view).length > limit)
    ) {
      // The original action succeeded. Never replay it, even when this read fails.
      try {
        const fresh = await read({ tabId, generation, action: { kind: "snapshot" } });
        if (!fresh || typeof fresh !== "object" || !("text" in fresh))
          throw new BrowzerError("invalid_request");
        value = input.observe ? { actionResult: null, observation: fresh } : fresh;
      } catch (error) {
        if (!input.observe) throw error;
        value = {
          actionResult: null,
          observation: null,
          observationError: error instanceof BrowzerError ? error.code : "action_failed",
        };
      }
    }
    const result = await actionResult(value, action.kind === "text" ? action.offset : undefined);
    const data = result.structuredContent as { truncated?: boolean };
    if (value && typeof value === "object" && !data.truncated) {
      const snapshot = "actionResult" in value ? value.observation : "elements" in value && value;
      if (snapshot) {
        complete.add(snapshot.id);
        if (complete.size > 128) complete.delete(complete.values().next().value as string);
      }
    }
    if (blockedOrigin)
      return reply(
        { ...data, blockedOrigin, notice: siteHint },
        result.content.find((item) => item.type === "image"),
      );
    return result;
  };
}
