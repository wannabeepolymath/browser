import type {
  Action,
  Input,
  Observation,
  ObservedResult,
  Output,
  SnapshotDelta,
  TableResult,
} from "@browzer/protocol";
import { BrowzerError, type Client } from "@browzer/sdk";

/** profile accepts a saved name or ID from profile_list(). UUID-shaped names require the ID. */
type Options = Pick<Input<"session_create">, "objective" | "localOrigins" | "mode" | "profile"> & {
  /**
   * In shared mode the owner approves each HTTPS site.
   * Wait for approval and retry the same action once. Let it finish before starting
   * another consequential action. While pending, other pages in this session still
   * support snapshot, text, table and wait with text. Other actions must wait.
   */
  waitForApproval?: boolean;
};
type Fields<K extends Action["kind"]> = Omit<Extract<Action, { kind: K }>, "kind">;
type Wait = { ms: number } | Omit<Extract<Action, { text: string }>, "kind">;
/** Ask for changed lines when possible. Page still returns a full observation. */
type Incremental = { delta?: boolean };
type Observe = { observe: "snapshot" } & Incremental;
type Query = { role?: string; name?: string; text?: string };
type TableRows = Extract<TableResult, { rows: string[][] }>;
type TableOptions = Pick<Fields<"table">, "offset"> & { all?: boolean };
type PasteResult = Extract<Output<"action_run">, { sourceOrigin: string }> & {
  blockedOrigin?: string;
};
// ponytail: Bound all to 100 pages. Resume with nextOffset or stream larger tables later.
const maxTablePages = 100;

export async function openSession(client: Client, { waitForApproval, ...options }: Options) {
  const { id, task, mode } = await client.session_create(options);
  const taskId = task.id;
  return {
    id,
    mode,
    taskId,
    async newPage() {
      const tab = await client.tab_create({ sessionId: id });
      const settings = { mode, waitForApproval: !!waitForApproval };
      return pageFor(client, tab.id, tab.ownership.generation, settings);
    },
    progress: (message: string) => client.task_progress({ taskId, message }),
    complete: (result?: string) => client.task_complete({ taskId, result }),
  };
}

export type Session = Awaited<ReturnType<typeof openSession>>;
export type Page = Awaited<ReturnType<Session["newPage"]>>;

function restore(view: Observation | SnapshotDelta, previous?: Observation): Observation {
  if ("text" in view) return view;
  if (!previous) throw new BrowzerError("invalid_request");
  const { prefix, suffix, lines, refLines, ...full } = view;
  const refs = new Set(previous.elements.map((element) => element.ref));
  const base = previous.text
    .slice(0, -1)
    .split("\n")
    .map((line) =>
      line.replace(/ \[ref=([^\]]+)\]$/, (marker, ref) => (refs.has(ref) ? "" : marker)),
    );
  const next = [...base.slice(0, prefix), ...lines, ...base.slice(base.length - suffix)];
  refLines.forEach((line, index) => {
    next[line] += ` [ref=${full.elements[index]?.ref}]`;
  });
  return { ...full, text: next.length ? `${next.join("\n")}\n` : "" };
}

function pageFor(client: Client, tabId: string, generation: number, options: Options) {
  const { waitForApproval, mode } = options;
  let latest: Observation | undefined;
  let blockedOrigin: string | undefined;
  const run = (action: Action) => dispatch(action).then(unpack);
  function unpack(value: Awaited<ReturnType<Client["action_run"]>>) {
    blockedOrigin = undefined;
    if (value && typeof value === "object" && "blockedOrigin" in value) {
      blockedOrigin = value.blockedOrigin;
      return value.actionResult;
    }
    return value;
  }

  async function dispatch(action: Action, options?: Observe) {
    const request = {
      tabId,
      generation,
      action,
      ...(options && { observe: options.observe }),
      ...(options?.delta && latest && { since: latest.id }),
    };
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
      const denied = new BrowzerError("permission_denied", approvalId);
      if (mode === "shared" && action.kind === "goto")
        denied.message = `Access to ${new URL(action.url).origin} was not granted for this session. Do not retry.`;
      // The service bounds each long poll by the review's remaining lifetime.
      for (;;) {
        const { status, expiresAt } = await client.approval_status({ approvalId, waitMs: 30000 });
        if (expiresAt <= Date.now()) throw denied;
        if (status === "approved") return client.action_run(request);
        if (status !== "pending") throw denied;
      }
    }
  }

  function act(action: { kind: "paste"; ref: string }): Promise<PasteResult>;
  function act(action: Action, options?: Observe): Promise<ReturnType<typeof observed>>;
  async function act(action: Action, options?: Observe) {
    const previous = latest;
    const result = unpack(await dispatch(action, options));
    if (action.kind === "paste") {
      const origins = result as PasteResult;
      return blockedOrigin ? { ...origins, blockedOrigin } : origins;
    }
    return observed(result as ObservedResult | null, previous);
  }

  function observed(result: ObservedResult | null, previous?: Observation) {
    const block = blockedOrigin ? { blockedOrigin } : {};
    if (!result)
      return blockedOrigin ? { actionResult: null, observation: undefined, blockedOrigin } : null;
    if (!result.observation) {
      // A failed read may already have expired every previous ref.
      latest = undefined;
      return { ...result, ...block };
    }
    latest = restore(result.observation, previous);
    return { actionResult: null, observation: latest, ...block };
  }

  /** List tables with fresh refs, captions and row counts. */
  function table(ref?: undefined): Promise<Exclude<TableResult, TableRows>>;
  /** Read rows from offset. With all, follow nextOffset for up to 100 pages. */
  function table(ref: string, options?: TableOptions): Promise<TableRows>;
  async function table(ref?: string, { offset, all }: TableOptions = {}) {
    if (ref === undefined) return run({ kind: "table" }) as Promise<TableResult>;
    const read = (offset?: number) =>
      run({ kind: "table", ref, ...(offset !== undefined && { offset }) }) as Promise<TableRows>;
    let result = await read(offset);
    if (!all) return result;
    const start = result.offset;
    const rows = [...result.rows];
    for (let count = 1; count < maxTablePages && result.nextOffset !== undefined; count++) {
      result = await read(result.nextOffset);
      rows.push(...result.rows);
    }
    return { ...result, offset: start, rows };
  }

  return {
    /** Last successful response's blocked site. Use goto on that origin to ask the owner. */
    get blockedOrigin() {
      return blockedOrigin;
    },
    goto: (url: string, options?: Observe) => act({ kind: "goto", url }, options),
    async snapshot({ delta, ...options }: Omit<Fields<"snapshot">, "since"> & Incremental = {}) {
      const previous = latest;
      const view = await run({
        ...options,
        kind: "snapshot",
        ...(delta && previous && { since: previous.id }),
      });
      latest = restore(view as Observation | SnapshotDelta, previous);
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
    table,
    /** Paste the task clipboard (page.click on a site's Copy button) into a focused ref. Never uses the system clipboard. */
    paste: (ref: string) => act({ kind: "paste", ref }),
    drag: (from: string, to: string, options?: Observe) => act({ kind: "drag", from, to }, options),
    click: (
      ref: string,
      options?: Pick<Fields<"click">, "offset"> & (Observe | { observe?: never }),
    ) =>
      act(
        { kind: "click", ref, ...(options?.offset !== undefined && { offset: options.offset }) },
        options?.observe ? options : undefined,
      ),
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
