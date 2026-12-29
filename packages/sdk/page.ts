import type { Action, Input, Observation, ObservedResult } from "@browzer/protocol";
import { BrowzerError, type Client } from "@browzer/sdk";

/** profile accepts a saved name or ID from profile_list(). UUID-shaped names require the ID. */
type Options = Pick<Input<"session_create">, "objective" | "localOrigins" | "mode" | "profile"> & {
  /**
   * Wait for approval and retry the same action once. Let it finish before starting
   * another consequential action. While pending, other pages in this session still
   * support snapshot, text, table and wait with text. Other actions must wait.
   */
  waitForApproval?: boolean;
};
type Fields<K extends Action["kind"]> = Omit<Extract<Action, { kind: K }>, "kind">;
type Wait = { ms: number } | Omit<Extract<Action, { text: string }>, "kind">;
type Observe = { observe: "snapshot" };
type Query = { role?: string; name?: string; text?: string };

export async function openSession(client: Client, { waitForApproval, ...options }: Options) {
  const { id, task, mode } = await client.session_create(options);
  const taskId = task.id;
  return {
    id,
    mode,
    taskId,
    async newPage() {
      const tab = await client.tab_create({ sessionId: id });
      return pageFor(client, tab.id, tab.ownership.generation, waitForApproval);
    },
    progress: (message: string) => client.task_progress({ taskId, message }),
    complete: (result?: string) => client.task_complete({ taskId, result }),
  };
}

export type Session = Awaited<ReturnType<typeof openSession>>;
export type Page = Awaited<ReturnType<Session["newPage"]>>;

function pageFor(client: Client, tabId: string, generation: number, waitForApproval = false) {
  let latest: Observation | undefined;

  async function run(action: Action, options?: Observe) {
    const request = { tabId, generation, action, ...(options && { observe: options.observe }) };
    try {
      return await client.action_run(request);
    } catch (error) {
      // Never refresh stale generations or refs automatically. A retry could hit another element.
      if (
        !waitForApproval ||
        !(error instanceof BrowzerError) ||
        error.code !== "approval_required" ||
        !error.approvalId
      )
        throw error;
      const approvalId = error.approvalId;
      // The service bounds each long poll by the review's remaining lifetime.
      for (;;) {
        const { status, expiresAt } = await client.approval_status({ approvalId, waitMs: 30000 });
        if (expiresAt <= Date.now()) throw new BrowzerError("permission_denied", approvalId);
        if (status === "approved") return client.action_run(request);
        if (status !== "pending") throw new BrowzerError("permission_denied", approvalId);
      }
    }
  }

  async function act(action: Action, options?: Observe) {
    const result = (await run(action, options)) as ObservedResult | null;
    // A failed read may already have expired every previous ref.
    if (result) latest = result.observation ?? undefined;
    return result;
  }

  return {
    goto: (url: string, options?: Observe) => act({ kind: "goto", url }, options),
    async snapshot(options: Fields<"snapshot"> = {}) {
      latest = (await run({ ...options, kind: "snapshot" })) as Observation;
      return latest;
    },
    // Raw page access could bypass approval and privacy rules. Search snapshot refs only.
    // The snapshot has one label per role. Name matches it exactly, text by substring.
    find(query: Query) {
      if (!latest) throw new Error("Call page.snapshot() before page.find()");
      const { role, name, text } = query;
      const { elements } = latest;
      // Headless snapshots can replace the structured role with the HTML tag.
      // Match the role line too, always using a ref from the structured list.
      const lines = role
        ? latest.text.split("\n").filter((line) => line.trimStart().startsWith(`${role} `))
        : [];
      const candidates = elements.filter(
        (e) =>
          role === undefined ||
          role === e.tag ||
          lines.some((line) => line.endsWith(` [ref=${e.ref}]`)),
      );
      const hits = candidates.filter(
        (e) =>
          (name === undefined || e.label === name) &&
          (text === undefined || e.label.includes(text)),
      );
      // A label repeats the name of the control it describes. Without a role, prefer the control.
      const controls = role === undefined ? hits.filter((e) => e.tag !== "label") : hits;
      const [hit] = controls.length === 1 ? controls : hits.length === 1 ? hits : [];
      if (hit) return hit.ref;
      const near = hits.length ? hits : candidates.length ? candidates : elements;
      const labels = near.slice(0, 5).map((e) => `${e.tag} "${e.label}" [${e.ref}]`);
      throw new Error(
        `${hits.length ? "Ambiguous" : "No match for"} ${JSON.stringify(query)}. Near matches: ${labels.join(", ") || "none"}`,
      );
    },
    text: (options: Fields<"text"> = {}) => run({ ...options, kind: "text" }) as Promise<string>,
    drag: (from: string, to: string, options?: Observe) => act({ kind: "drag", from, to }, options),
    click: (ref: string, options?: Observe) => act({ kind: "click", ref }, options),
    fill: (ref: string, value: string, options?: Observe) =>
      act({ kind: "fill", ref, value }, options),
    select: (ref: string, value: string, options?: Observe) =>
      act({ kind: "select", ref, value }, options),
    submit: (ref: string, options?: Observe) => act({ kind: "submit", ref }, options),
    hover: (ref: string, options?: Observe) => act({ kind: "hover", ref }, options),
    scroll: (fields: Fields<"scroll">, options?: Observe) =>
      act({ ...fields, kind: "scroll" }, options),
    back: (options?: Observe) => act({ kind: "back" }, options),
    forward: (options?: Observe) => act({ kind: "forward" }, options),
    reload: (options?: Observe) => act({ kind: "reload" }, options),
    wait: (options: Wait) => run({ ...options, kind: "wait" }) as Promise<null | { met: boolean }>,
    screenshot: (options: Fields<"screenshot"> = {}) =>
      run({ ...options, kind: "screenshot" }) as Promise<{ base64: string }>,
    close: () => client.tab_close({ tabId }),
  };
}
