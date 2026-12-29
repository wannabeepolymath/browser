import { agentText } from "@browzer/protocol";
import { type Approval, agentName, type Card, type Centre, taskName } from "./agent-model";
import type { Action } from "./contract";
import type { Store } from "./store";

export const modes = { everything: "Everything", needed: "Only when I'm needed", off: "Off" };
export type Mode = keyof typeof modes;
export type Notice = { title: string; body: string; taskId: string | null };

export type InboxEntry = Notice & {
  id: string;
  taskId: string;
  at: number;
  kind: "approval" | "sign_in" | "failed" | "outcome_unknown" | "completed";
  site: string | null;
  read: boolean;
};

export function createInbox(store: Pick<Store, "get" | "set">) {
  let entries = (store.get("inbox") ?? []) as InboxEntry[];
  function save(next: InboxEntry[]) {
    store.set("inbox", next);
    entries = next;
  }
  return {
    get entries() {
      return entries;
    },
    get unread() {
      return entries.filter((entry) => !entry.read).length;
    },
    record(events: InboxEntry[]) {
      // ponytail: keep the latest 200 updates in one profile preference.
      if (events.length) save([...events, ...entries].sort((a, b) => b.at - a.at).slice(0, 200));
    },
    edit([, action, id]: Extract<Action, ["inbox", ...unknown[]]>) {
      if (action === "clear") return save([]);
      if (action === "dismiss") return save(entries.filter((entry) => entry.id !== id));
      save(
        entries.map((entry) =>
          action === "readAll" || entry.id === id ? { ...entry, read: true } : entry,
        ),
      );
    },
  };
}

const verbs = {
  submit: "submit",
  send: "send",
  delete: "delete",
  purchase: "make a purchase",
  download_export: "save a download",
};

function event(data: Centre, card: Card, approval: Approval | undefined, site: string | undefined) {
  const { state } = card;
  if (approval) {
    const { destination, operation } = approval.review;
    const site = URL.parse(destination)?.host;
    return {
      key: approval.id,
      kind: "approval" as const,
      site,
      body:
        operation === "site_access"
          ? `${agentText(agentName(data, approval.review.agentId))} wants to use your sign-in on ${destination}.`
          : `Needs your approval to ${verbs[operation]}${site ? ` on ${site}` : ""}`,
    };
  }
  const terminal = { key: state, site };
  if (state === "failed") return { ...terminal, kind: state, body: "Task failed" };
  if (state === "outcome_unknown")
    return {
      ...terminal,
      kind: state,
      body: "Stopped: the outcome is unknown. Check before retrying.",
    };
  if (state === "completed") return { ...terminal, kind: state, body: "Finished" };
  // ponytail: handoffs have free-text reasons. Replace the English cue with a typed
  // sign-in purpose when the service exposes one. Never display the reason.
  const ask = card.handoffs.find((h) => /\b(sign|log)[ -]?in\b/i.test(h.request?.reason ?? ""));
  if (state === "waiting_auth" || ask) {
    return {
      key: ask?.at ?? state,
      kind: "sign_in" as const,
      site,
      body: `Needs you to sign in${site ? ` to ${site}` : ""}`,
    };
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
  let sites = new Map<string, string>();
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
    const events: InboxEntry[] = [];
    const hosts = new Map<string, string>();
    const next = new Map<string, string | number>();
    const approvals = new Map(data.approvals.map((a) => [a.review.taskId, a]));
    for (const card of data.cards) {
      const { id, state } = card;
      const approval = approvals.get(id);
      // Terminal cards have already lost their tabs. Remember only an unambiguous host.
      const host =
        card.tabs.length === 1 && card.currentOrigin
          ? URL.parse(card.currentOrigin)?.host
          : undefined;
      const notice = event(data, card, approval, card.live ? host : (host ?? sites.get(id)));
      if (host) hosts.set(id, host);
      if (!notice) continue;
      next.set(id, notice.key);
      if (previous?.get(id) === notice.key) continue;
      batch.delete(id);
      const success = state === "completed";
      if (!previous && !card.live) continue;
      const title = agentText(taskName(card, data));
      events.push({
        id: crypto.randomUUID(),
        taskId: id,
        title,
        body: notice.body,
        kind: notice.kind,
        site: notice.site ?? null,
        at: card.lastAt || now(),
        read: false,
      });
      if (!allowed(id, success)) continue;
      const expires = approval?.expiresAt ?? Infinity;
      const agent = card.agent.id;
      batch.set(id, { title, body: notice.body, taskId: id, agent, expires, success });
    }
    sites = hosts;
    previous = next;
    for (const id of batch.keys()) if (!next.has(id)) batch.delete(id);
    if (!scheduled && batch.size) {
      scheduled = true;
      schedule(flush, 5000);
    }
    return events;
  };
}
