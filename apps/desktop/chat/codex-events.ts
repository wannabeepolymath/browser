import { z } from "zod";
import type { Reply } from "./process";

export type Activity = {
  type: "activity";
  turnId: string;
  id: string;
  kind: "command" | "file" | "mcp";
  title: string;
  status: "running" | "done" | "failed" | "declined";
  detail: string;
};
export type Permission = {
  type: "permission";
  requestId: string;
  kind: Activity["kind"] | "permissions";
  summary: string;
};

export const itemSchema = z.object({
  id: z.string().min(1),
  type: z.string(),
  tool: z.string().optional(),
  server: z.string().optional(),
  status: z.string().optional(),
  command: z.string().optional(),
  cwd: z.string().optional(),
  changes: z.array(z.object({ path: z.string() })).optional(),
});

export function activity(
  item: z.infer<typeof itemSchema>,
  turnId: string,
  started: boolean,
): Activity | undefined {
  const status = started
    ? "running"
    : item.status === "completed"
      ? "done"
      : item.status === "declined"
        ? "declined"
        : "failed";
  const base = { type: "activity", turnId, id: item.id, status } as const;
  switch (item.type) {
    case "commandExecution":
      return {
        ...base,
        kind: "command",
        title: "Run command",
        detail: [item.command, item.cwd].filter(Boolean).join(" in ").slice(0, 320),
      };
    case "fileChange":
      return {
        ...base,
        kind: "file",
        title: "Change files",
        detail: (item.changes ?? [])
          .map((c) => c.path)
          .join(", ")
          .slice(0, 320),
      };
    case "mcpToolCall":
      return {
        ...base,
        kind: "mcp",
        title: (item.tool ?? "Tool").slice(0, 80),
        detail: (item.server ?? "").slice(0, 320),
      };
  }
}

const paths = z.array(z.string().min(1)).nullish();
const permissions = z.strictObject({
  network: z.strictObject({ enabled: z.boolean() }).nullish(),
  fileSystem: z
    .strictObject({
      read: paths,
      write: paths,
      entries: z
        .array(
          z.strictObject({
            access: z.enum(["read", "write"]),
            path: z.strictObject({ type: z.literal("path"), path: z.string().min(1) }),
          }),
        )
        .optional(),
    })
    .nullish(),
});
const approval = z.object({
  threadId: z.string(),
  turnId: z.string(),
  itemId: z.string().optional(),
  command: z.string().optional(),
  cwd: z.string().nullish(),
  grantRoot: z.string().nullish(),
  permissions: permissions.optional(),
  serverName: z.string().optional(),
  message: z.string().optional(),
  mode: z.string().optional(),
  requestedSchema: z.object({ properties: z.strictObject({}) }).optional(),
});

export function prompt(
  method: string,
  params: unknown,
  threadId: string | undefined,
  turnId: string | undefined,
  files: Map<string, string>,
  reply: Reply,
) {
  const p = approval.safeParse(params).data;
  if (!p || !turnId || p.threadId !== threadId || p.turnId !== turnId) return;
  const decision = (allow: boolean) => reply({ decision: allow ? "accept" : "decline" });
  switch (method) {
    case "item/commandExecution/requestApproval":
      if (p.command)
        return {
          kind: "command",
          summary: [p.command, p.cwd].filter(Boolean).join(" in "),
          decision,
        } as const;
      break;
    case "item/fileChange/requestApproval": {
      const summary = p.itemId && files.get(p.itemId);
      if (summary && !p.grantRoot) return { kind: "file", summary, decision } as const;
      break;
    }
    case "item/permissions/requestApproval": {
      const fs = p.permissions?.fileSystem;
      const summary = [
        ...(p.permissions?.network?.enabled ? ["Network access"] : []),
        ...(fs?.read ?? []).map((path) => `Read ${path}`),
        ...(fs?.write ?? []).map((path) => `Write ${path}`),
        ...(fs?.entries ?? []).map((e) => `${e.access} ${e.path.path}`),
      ].join(", ");
      if (summary)
        return {
          kind: "permissions",
          summary,
          decision: (allow: boolean) =>
            reply({ permissions: allow ? p.permissions : {}, scope: "turn" }),
        } as const;
      break;
    }
    case "mcpServer/elicitation/request":
      if (p.serverName && p.message && p.mode === "form" && p.requestedSchema)
        return {
          kind: "mcp",
          summary: `${p.serverName}: ${p.message}`,
          decision: (allow: boolean) =>
            reply({ action: allow ? "accept" : "decline", content: allow ? {} : null }),
        } as const;
  }
}
