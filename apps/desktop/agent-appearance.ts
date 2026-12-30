import { z } from "zod";
import type { WatchFrame } from "./agent-model";

export const colours = ["Default", "Teal", "Blue", "Violet", "Rose", "Amber"] as const;
export const icons = ["Default", "Bot", "Compass", "Code", "Globe", "Leaf", "Star"] as const;
export const columns = ["Auto", "1", "2", "3", "4"] as const;
const badge = z.strictObject({
  colour: z.enum(colours),
  icon: z.enum(icons),
});
export const agentAppearance = z.strictObject({
  theme: z.enum(["browser", "light", "dark"]).optional(),
  density: z.enum(["compact", "normal", "roomy"]).optional(),
  columns: z.enum(columns).optional(),
  previews: z.boolean().optional(),
  border: z.boolean().optional(),
  minimal: z.boolean().optional(),
  sound: z.boolean().optional(),
  // Display names can be changed, duplicated or absent. Chat has no service registration.
  badges: z.record(z.union([z.uuid(), z.literal("chat")]), badge).optional(),
});
export type AgentAppearance = z.infer<typeof agentAppearance>;
export type Badge = z.infer<typeof badge>;

export function agentBadge(settings: AgentAppearance | undefined, id: string): Badge {
  return settings?.badges?.[id] ?? { colour: "Default", icon: "Default" };
}

export function agentNoticeOptions(settings?: AgentAppearance) {
  return settings?.sound ? { silent: false, sound: "Pop" } : { silent: true };
}

export function tileCaption(id: string, frame: WatchFrame | undefined, previews: boolean) {
  if (!previews) return "Previews off";
  if (frame?.tabId !== id) return "No preview yet";
  return frame.host || "Preview";
}
