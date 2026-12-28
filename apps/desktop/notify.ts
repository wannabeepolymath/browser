import { agentText } from "@browzer/protocol";
import { type Approval, type Card, type Centre, taskName } from "./agent-model";

export const modes = { everything: "Everything", needed: "Only when I'm needed", off: "Off" };
export type Mode = keyof typeof modes;
export type Notice = { title: string; body: string; taskId: string | null };

const verbs = {
  submit: "submit",
  send: "send",
  delete: "delete",
  purchase: "make a purchase",
  download_export: "save a download",
};

function event(card: Card, approval?: Approval) {
  const { state, currentOrigin, tabs } = card;
  if (approval) {
    const { destination, operation } = approval.review;
    const site = URL.parse(destination)?.host;
    return {
      key: approval.id,
      body: `Needs your approval to ${verbs[operation]}${site ? ` on ${site}` : ""}`,
    };
  }
  if (state === "failed") return { key: state, body: "Task failed" };
  if (state === "outcome_unknown")
    return { key: state, body: "Stopped: the outcome is unknown. Check before retrying." };
  if (state === "completed") return { key: state, body: "Finished" };
  // ponytail: handoffs have free-text reasons. Replace the English cue with a typed
  // sign-in purpose when the service exposes one. Never display the reason.
  const ask = card.handoffs.find((h) => /\b(sign|log)[ -]?in\b/i.test(h.request?.reason ?? ""));
  if (state === "waiting_auth" || ask) {
    const site = tabs.length === 1 && currentOrigin && URL.parse(currentOrigin)?.host;
    return { key: ask?.at ?? state, body: `Needs you to sign in${site ? ` to ${site}` : ""}` };
  }
}

export function notifications(options: {
  mode: () => Mode;
  watching: (id: string) => boolean;
  show: (notice: Notice) => void;
  now: () => number;
  schedule: (flush: () => void, ms: number) => void;
}) {
  const { mode, watching, show, now, schedule } = options;
  let previous: Map<string, string | number> | undefined;
  type Item = Notice & { taskId: string; agent: string; expires: number; success: boolean };
  const batch = new Map<string, Item>();
  let scheduled = false;
  const allowed = (id: string, success: boolean) =>
    mode() !== "off" && (!success || mode() === "everything") && !watching(id);
  function flush() {
    scheduled = false;
    const ready = [...batch.values()].filter(
      ({ taskId, success, expires }) => allowed(taskId, success) && now() < expires,
    );
    batch.clear();
    const first = ready[0];
    if (!first) return;
    const { title, body, taskId } = first;
    if (ready.length === 1) return show({ title, body, taskId });
    const count = ready.length;
    const updates = ready.some((n) => n.success) || new Set(ready.map((n) => n.agent)).size < count;
    show({
      title: updates ? `${count} agent updates` : `${count} agents need you`,
      body: "Open Agents to review",
      taskId: null,
    });
  }
  return (data: Centre) => {
    const next = new Map<string, string | number>();
    const approvals = new Map(data.approvals.map((a) => [a.review.taskId, a]));
    for (const card of data.cards) {
      const { id, state } = card;
      const approval = approvals.get(id);
      const notice = event(card, approval);
      if (!notice) continue;
      next.set(id, notice.key);
      if (previous?.get(id) === notice.key) continue;
      batch.delete(id);
      const success = state === "completed";
      if ((!previous && !card.live) || !allowed(id, success)) continue;
      const title = agentText(taskName(card, data));
      const expires = approval?.expiresAt ?? Infinity;
      const agent = card.agent.id;
      batch.set(id, { title, body: notice.body, taskId: id, agent, expires, success });
    }
    previous = next;
    for (const id of batch.keys()) if (!next.has(id)) batch.delete(id);
    if (!scheduled && batch.size) {
      scheduled = true;
      schedule(flush, 5000);
    }
  };
}
