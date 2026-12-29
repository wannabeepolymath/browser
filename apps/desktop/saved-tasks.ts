import { agentText } from "@browzer/protocol";
import { z } from "zod";
import { type Card, type Centre, canArchive, type Status } from "./agent-model";
import { newId, web } from "./model";
import { Projects } from "./projects";
import { clock, nextRun, schedule } from "./routines";
import type { RunHandle, RunInput, RunResult } from "./runner";
import type { Store } from "./store";

const fields = z.strictObject({
  kind: z.enum(["task", "research"]).optional(),
  name: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .refine((name) => !!agentText(name)),
  instructions: z
    .string()
    .min(1)
    .max(2000)
    .refine((text) => !!text.trim()),
  address: z
    .string()
    .trim()
    .max(8192)
    .refine((address) => !address || web(address)),
  mode: z.enum(["private", "shared"]),
});
const validSite = ({ address, mode }: z.infer<typeof fields>) =>
  !address || mode !== "shared" || URL.parse(address)?.protocol === "https:";
export const draft = fields.refine(validSite);
export type Draft = z.infer<typeof draft>;
const saved = fields
  .extend({
    id: z.uuid(),
    schedule: schedule.optional().catch(undefined),
    result: z.strictObject({ at: z.int().nonnegative(), text: z.string().max(20_000) }).optional(),
    last: z
      .strictObject({
        at: z.int().nonnegative(),
        latestAt: z.int().nonnegative().optional(),
        outcome: z.enum(["Done", "Stopped", "Failed", "Timed out"]),
        message: z.string().max(160).optional(),
      })
      .optional(),
  })
  .refine(validSite);
const records = z.array(saved).max(50);
type Saved = z.infer<typeof saved>;
const latestStart = ({ last }: Saved) => Math.max(last?.at ?? 0, last?.latestAt ?? 0);
const eligible = (task: Saved) =>
  task.mode === "shared" ? { ...task, schedule: undefined } : task;
export type SavedRow = Omit<Saved, "result"> & {
  progress?: string;
  resultAt?: number;
  next?: number;
};
export const savedAction = z.union([
  z.tuple([z.literal("save"), draft]),
  z.tuple([z.literal("schedule"), z.uuid(), schedule.nullable()]),
  z.tuple([z.literal("edit"), z.uuid(), draft]),
  z.tuple([z.enum(["run", "stop", "delete", "deleteResult"]), z.uuid()]),
]);
export type SavedAction = z.infer<typeof savedAction>;

type Context = { privateMode: boolean; agents: boolean; library?: boolean; available: boolean };
const unavailable = "Couldn’t update saved tasks.";
const notice = "\nResult was cut at 20,000 characters.";

function writtenResult(text?: string) {
  if (!text?.trim()) return;
  if (text.length > 20_000)
    text = text.slice(0, 20_000 - notice.length).replace(/[\uD800-\uDBFF]$/, "") + notice;
  return { at: Date.now(), text };
}

export class SavedTasks {
  readonly projects: Projects;
  private items: Saved[];
  private active = new Map<string, RunHandle>();
  private routine: RunHandle | undefined;
  private quiet: string[] = [];
  private archived = new Set<string>();
  private cancel: (() => void) | undefined;
  private sleeping = false;

  constructor(
    private store: Pick<Store, "get" | "set">,
    private run: (input: RunInput) => RunHandle,
    private changed: () => void,
    private options = { ...clock, available: () => false },
  ) {
    this.projects = new Projects(store);
    this.items = records.safeParse(store.get("savedTasks")).data?.map(eligible) ?? [];
    this.arm();
  }

  isScheduled(sessionId: string) {
    return this.routine?.sessionId === sessionId || this.quiet.includes(sessionId);
  }

  archiveFinished(data: Centre, archive: (id: string) => void) {
    if (data.stale) return;
    for (const card of data.cards) {
      if (card.state === "outcome_unknown" || this.archived.has(card.id)) continue;
      if (!this.isScheduled(card.id) || !canArchive(card, data)) continue;
      // Mark before the display edit triggers another snapshot. Respect later restores.
      this.archived.add(card.id);
      archive(card.id);
    }
  }

  suspend() {
    this.sleeping = true;
    this.cancel?.();
  }

  resume() {
    this.sleeping = false;
    this.arm();
    this.changed();
  }

  private arm() {
    this.cancel?.();
    if (this.sleeping) return;
    const now = this.options.now();
    let due = Infinity;
    let id = "";
    for (const task of this.items) {
      if (!task.schedule) continue;
      const at = nextRun(task.schedule, now, latestStart(task));
      if (at < due) {
        due = at;
        id = task.id;
      }
    }
    if (!id) return;
    // Recheck local time each minute. Only a timer aimed at this slot can fire it.
    const wake = now + ((due - now) % 60_000 || 60_000);
    const offset = new Date(wake).getTimezoneOffset();
    this.cancel = this.options.after(() => {
      try {
        const late = this.options.now() - wake;
        const jump = Math.abs(late) >= 5000 || new Date(wake).getTimezoneOffset() !== offset;
        if (wake === due && late >= 0 && !jump && !this.active.size && this.options.available())
          this.act(["run", id], { privateMode: false, agents: true, available: true }, true);
        if (wake === due || jump) this.changed();
      } catch {
        // A failed check skips this slot. Never retry it in the background.
      } finally {
        this.arm();
      }
    }, wake - now);
  }

  get visible() {
    return this.items.length > 0;
  }
  list(): SavedRow[] {
    return this.items.map(({ result, ...task }) => {
      const run = this.active.get(task.id);
      return {
        ...task,
        ...(task.schedule && {
          next: nextRun(task.schedule, this.options.now(), latestStart(task)),
        }),
        ...(result && { resultAt: result.at }),
        ...(run && { progress: run.progress }),
      };
    });
  }
  projectState(privateMode: boolean, url: string, partner?: string) {
    if (privateMode) return;
    if (url === "browzer://bookmarks/" || partner === "browzer://bookmarks/")
      return {
        projects: this.projects.list(false),
        projectTasks: this.list().map(({ id, name, mode, last, progress }) => ({
          id,
          name,
          mode,
          outcome: progress ?? last?.outcome ?? "Never run",
          running: !!progress,
        })),
      };
    if (web(url) || url === "browzer://agents/")
      return {
        projects: this.projects.list(false).map((p) => ({
          ...p,
          tasks: url === "browzer://agents/" ? p.tasks : [],
          pages: p.pages.filter((entry) => entry.url === url),
        })),
      };
  }
  readResult(args: unknown[], context?: Pick<Context, "privateMode" | "agents">) {
    if (!context?.agents || context.privateMode || args.length !== 1) return null;
    return this.items.find((t) => t.id === args[0])?.result ?? null;
  }

  clearResults() {
    this.write(this.items.map(({ result, schedule, ...task }) => task));
    this.arm();
  }
  private write(next: Saved[]) {
    this.store.set("savedTasks", next);
    this.items = next;
  }

  observe(status: Status, emergency: boolean, cards: Card[]) {
    if (!this.active.size) return;
    if (status !== "connected" || emergency) return this.stopAll();
    for (const run of this.active.values()) {
      const card = cards.find((c) => c.id === run.sessionId);
      if (card) run.observe({ ...card, progress: card.recent.find((r) => r.agent)?.text });
    }
  }

  async stopAll() {
    const runs = [...this.active.values()];
    for (const run of runs) run.cancel();
    await Promise.allSettled(runs.map((run) => run.result));
  }

  private finish(id: string, at: number, { outcome, message, answer }: RunResult) {
    if (this.routine) {
      // The service can report completion after the local handle has closed.
      if (this.routine.sessionId) this.quiet.push(this.routine.sessionId);
      if (this.quiet.length > 100) this.archived.delete(this.quiet.shift() ?? "");
      this.routine = undefined;
    }
    this.active.delete(id);
    const next = this.items.map((t) => {
      if (t.id !== id) return t;
      const result = outcome === "Done" ? writtenResult(answer) : t.result;
      if (outcome === "Done" && !result) message = "No result was written.";
      return { ...t, last: { ...t.last, at, outcome, message }, result };
    });
    try {
      this.write(next);
    } catch {
      this.items = next;
    }
    this.changed();
  }

  act(input: unknown, context: Context, automatic = false): true | string {
    if (context.privateMode) return unavailable;
    const action = savedAction.safeParse(input).data;
    if (!action) return unavailable;
    if (action[0] !== "save" && !context.agents) {
      if (!context.library || action[0] !== "run") return unavailable;
      if (!this.projects.list(false).some((p) => p.tasks.includes(action[1]))) return unavailable;
    }
    try {
      if (action[0] === "save") {
        if (this.items.length >= 50)
          return "You can save up to 50 tasks. Delete one to save another.";
        this.write([{ ...action[1], id: newId() }, ...this.items]);
      } else {
        const [operation, id] = action;
        const task = this.items.find((t) => t.id === id);
        if (!task) return "This task is no longer saved.";
        if (task.mode === "shared" && (automatic || operation === "schedule")) return unavailable;
        const active = this.active.get(id);
        if (operation === "stop") {
          active?.cancel();
          return true;
        }
        if (active) return "This task is already running.";
        if (operation === "delete") {
          this.write(this.items.filter((t) => t.id !== id));
          // Best effort. Adding a task also clears any stale project links.
          this.projects.forgetTask(id);
        } else if (operation === "deleteResult")
          this.write(this.items.map((t) => (t.id === id ? { ...t, result: undefined } : t)));
        else if (action[0] === "schedule") {
          this.write(
            this.items.map((t) => (t.id === id ? { ...t, schedule: action[2] ?? undefined } : t)),
          );
        } else if (action[0] === "edit")
          this.write(this.items.map((t) => (t.id === id ? eligible({ ...t, ...action[2] }) : t)));
        else {
          if (!context.available)
            return "The agent service isn’t ready. Try again when it’s running.";
          if (this.active.size >= 2) return "You can run two saved tasks at a time.";
          if (this.routine) return "A scheduled task is running.";
          const at = this.options.now();
          // A manual run after a clock rewind must not reopen an earlier slot.
          const latestAt = latestStart(task);
          const last = { at, outcome: "Stopped" as const, ...(latestAt > at && { latestAt }) };
          // Only a live handle can claim a task is running, including after a restart.
          this.write(this.items.map((t) => (t.id === id ? { ...t, last } : t)));
          const { name: label, instructions, mode, address, kind } = task;
          const handle = this.run({ label, instructions, mode, address, kind });
          this.active.set(id, handle);
          if (automatic) this.routine = handle;
          void handle.result.then(
            (result) => this.finish(id, at, result),
            () => this.finish(id, at, { outcome: "Failed" }),
          );
        }
      }
      if (
        action[0] === "schedule" ||
        action[0] === "edit" ||
        action[0] === "delete" ||
        (action[0] === "run" && !automatic)
      )
        this.arm();
      this.changed();
      return true;
    } catch {
      return unavailable;
    }
  }
}
