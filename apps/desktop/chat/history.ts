import { z } from "zod";
import type { Store } from "../store";
import type { ChatState } from "./host";

const conversation = z.object({
  id: z.uuid(),
  items: z
    .array(
      z.object({
        type: z.enum(["user", "assistant"]),
        text: z.string().max(65536),
        at: z.number(),
      }),
    )
    .min(1)
    .max(120),
});
type Conversation = z.infer<typeof conversation>;

// One regular profile, shared by all regular windows. Store only the displayed
// messages, never the provider request, page attachment, tool output or permissions.
export class ChatHistory {
  private chats: Conversation[] = [];
  enabled = true;
  error = "";

  constructor(
    private readonly store: Pick<Store, "get" | "set">,
    private readonly changed: (removed?: string) => void,
  ) {
    try {
      const saved = store.get("chatHistory");
      if (saved === undefined) return;
      const data = z.object({ enabled: z.boolean(), chats: z.array(z.unknown()) }).parse(saved);
      this.enabled = data.enabled;
      for (const row of data.chats.slice(0, 20)) {
        const parsed = conversation.safeParse(row);
        if (parsed.success) this.chats.push(parsed.data);
      }
    } catch {
      this.enabled = false;
      this.error = "Couldn’t load chat history. Saving is off.";
    }
  }

  view(id?: string) {
    return {
      enabled: this.enabled,
      rows: this.chats.map(({ id, items }) => ({
        id,
        title:
          items
            .find((item) => item.type === "user")
            ?.text.trim()
            .slice(0, 100) || "Conversation",
        at: items.at(-1)?.at ?? 0,
      })),
      selected: this.chats.find((c) => c.id === id),
    };
  }

  private write(chats: Conversation[], enabled: boolean, removed?: string) {
    try {
      this.store.set("chatHistory", { enabled, chats });
      this.chats = chats;
      this.enabled = enabled;
      this.error = "";
    } catch {
      this.error = "Couldn’t update local chat history. Try again.";
      this.changed();
      return false;
    }
    this.changed(removed);
    return true;
  }

  save(id: string, transcript: ChatState["items"]) {
    if (!this.enabled) return;
    const items: Conversation["items"] = [];
    for (const item of transcript)
      if (item.type === "user" || item.type === "assistant")
        items.push({ type: item.type, text: item.text, at: item.at });
    if (items.length)
      this.write([{ id, items }, ...this.chats.filter((c) => c.id !== id)].slice(0, 20), true);
  }

  setEnabled(enabled: boolean) {
    this.write(this.chats, enabled, enabled ? undefined : "all");
  }

  remove(id = "all") {
    return this.write(id === "all" ? [] : this.chats.filter((c) => c.id !== id), this.enabled, id);
  }
}
