import { z } from "zod";
import { newId, type Tabs, web, workspaceName } from "./model";
import type { Store } from "./store";

const page = z.strictObject({ url: z.string().max(8192).refine(web), title: z.string() });
const project = z.strictObject({
  id: z.uuid(),
  name: workspaceName,
  pages: z
    .array(page)
    .max(200)
    .transform((pages) => {
      const seen = new Set<string>();
      return pages.filter(({ url }) => !seen.has(url) && seen.add(url));
    }),
  tasks: z
    .array(z.uuid())
    .max(50)
    .transform((ids) => [...new Set(ids)]),
});
const records = z
  .array(project)
  .max(50)
  .refine((items) => new Set(items.map((p) => p.id)).size === items.length);
export type Project = z.infer<typeof project>;

export const projectChange = z.union([
  z.tuple([z.literal("create"), workspaceName, z.string().optional()]),
  z.tuple([z.literal("rename"), z.uuid(), workspaceName]),
  z.tuple([z.literal("delete"), z.uuid()]),
  z.tuple([z.enum(["add", "remove"]), z.uuid(), z.string()]),
]);

export class Projects {
  private items?: Project[];
  constructor(private store: Pick<Store, "get" | "set">) {}

  list(privateMode: boolean): Project[] {
    if (privateMode) return [];
    try {
      this.items ??= records.safeParse(this.store.get("projects")).data ?? [];
      return this.items;
    } catch {
      return [];
    }
  }

  private write(items: Project[]) {
    this.store.set("projects", items);
    this.items = items;
  }

  forgetTask(id: string) {
    const items = this.list(false);
    if (items.some((p) => p.tasks.includes(id)))
      this.write(items.map((p) => ({ ...p, tasks: p.tasks.filter((t) => t !== id) })));
  }

  change(
    [op, key, value]: z.infer<typeof projectChange>,
    privateMode: boolean,
    { url, title }: z.infer<typeof page>,
    tasks: { id: string }[],
  ) {
    if (privateMode) return false;
    const items = this.list(false);
    const current =
      op === "create"
        ? { id: newId(), name: key, pages: [], tasks: [] }
        : items.find((p) => p.id === key);
    if (!current) return false;
    const p = { ...current };
    if (op === "rename") p.name = value;
    else if (op === "remove") {
      p.pages = p.pages.filter((entry) => entry.url !== value);
      p.tasks = p.tasks.filter((id) => id !== value);
    } else if (value !== undefined) {
      if (value === url) p.pages = [...p.pages, { url, title }];
      else if (tasks.some((t) => t.id === value)) p.tasks = [...p.tasks, value];
      else return false;
    }
    const next =
      op === "create"
        ? [p, ...items]
        : op === "delete"
          ? items.filter((item) => item !== current)
          : items.map((item) => (item === current ? p : item));
    const result = records.safeParse(next);
    if (!result.success) return false;
    this.write(result.data);
    return true;
  }
}

export function openProject(tabs: Tabs, { name, pages }: Project) {
  const [first, ...rest] = pages;
  if (!first) return;
  Object.assign(tabs.addSpace(name, "Blue"), first, { asleep: true });
  for (const page of rest) Object.assign(tabs.open(page.url, true), page, { asleep: true });
}
