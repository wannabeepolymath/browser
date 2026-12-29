import { z } from "zod";
import type { Action } from "./contract";
import { newId, type Preferences } from "./model";
import type { Store } from "./store";

export const maxEntries = 50;
export const maxEntryLength = 280;
export const memoryText = z.string().trim().min(1).max(maxEntryLength);
const entry = z.object({ id: z.uuid(), text: memoryText });
export type MemoryEntry = z.infer<typeof entry>;
export function memorySpace(entries: MemoryEntry[]) {
  return 4000 - entries.reduce((sum, e) => sum + e.text.length, 0);
}
const list = z
  .array(entry)
  .max(maxEntries)
  .refine((entries) => memorySpace(entries) >= 0);

type Profile = {
  privateMode: boolean;
  prefs: Preferences;
  store: Pick<Store, "get" | "set">;
};

export function readMemory({ privateMode, prefs, store }: Profile) {
  if (privateMode || !prefs.chatMemory) return [];
  return list.safeParse(store.get("memory")).data ?? [];
}

export function changeMemory(
  profile: Profile,
  [, op, value]: Extract<Action, ["memory", ...unknown[]]>,
) {
  const { privateMode, prefs, store } = profile;
  if (privateMode) return false;
  if (op === "enabled") {
    prefs.chatMemory = value;
    store.set("prefs", prefs);
    return true;
  }
  if (!prefs.chatMemory) return false;
  const entries = readMemory(profile);
  const next =
    op === "add"
      ? [{ id: newId(), text: value }, ...entries]
      : op === "delete"
        ? entries.filter((e) => e.id !== value)
        : [];
  if (next.length === entries.length) return false;
  const result = list.safeParse(next);
  if (!result.success) return false;
  store.set("memory", result.data);
  return true;
}
