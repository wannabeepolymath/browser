import { expect, mock, test } from "bun:test";
import { action } from "./contract";
import { newId, restore, snapshot, Tabs } from "./model";
import { openProject, Projects, projectChange } from "./projects";
import type { RunInput } from "./runner";
import { SavedTasks } from "./saved-tasks";

const page = { url: "https://library.example/events?week=2", title: "Next week" };
const next = { url: "http://museum.example/exhibits", title: "New exhibits" };
const task = {
  name: "Check opening hours",
  instructions: "Find the opening hours for this Saturday.",
  address: page.url,
  mode: "private" as const,
};
const context = { privateMode: false, agents: true, available: true };
const library = { ...context, agents: false, library: true };
const name = "Saturday in the city";
const project = { id: newId(), name, pages: [page, next], tasks: [] };
function setup(initial: unknown = [project]) {
  const db = new Map<string, unknown>([["projects", initial]]);
  const inputs: RunInput[] = [];
  const saved = new SavedTasks(
    db,
    (input) => {
      inputs.push(input);
      return {
        progress: "Working",
        sessionId: undefined,
        result: new Promise(() => {}),
        cancel() {},
        observe() {},
      };
    },
    () => {},
  );
  const { projects } = saved;
  const list = () => projects.list(false);
  function act(change: unknown, front = page, privateMode = false) {
    return projects.change(projectChange.parse(change), privateMode, front, saved.list());
  }
  function save() {
    expect(saved.act(["save", task], context)).toBe(true);
    return saved.list()[0]?.id as string;
  }
  return { db, projects, list, act, saved, save, inputs };
}

test("read only strict, bounded projects, including after a malformed JSON value", () => {
  const id = newId();
  const full = { ...project, name: "x".repeat(40), tasks: [id] };
  expect(setup([full]).list()).toEqual([full]);
  const tasks = Array.from({ length: 50 }, newId);
  expect(setup([{ ...project, tasks }]).list()[0]?.tasks).toEqual(tasks);
  expect(setup([{ ...project, pages: [page, page, next], tasks: [id, id] }]).list()).toEqual([
    { ...project, tasks: [id] },
  ]);
  for (const bad of [
    null,
    {},
    [full, full],
    Array.from({ length: 51 }, () => ({ ...full, id: newId() })),
    ...[
      { id: "wrong" },
      { name: " " },
      { name: "x".repeat(41) },
      { notes: "text" },
      { tasks: ["wrong"] },
      { tasks: Array.from({ length: 51 }, newId) },
      { pages: [{ url: page.url }] },
      { pages: [{ ...page, secret: "text" }] },
      { pages: [{ ...page, url: "file:///notes" }] },
      { pages: Array.from({ length: 201 }, (_, i) => ({ ...page, url: page.url + i })) },
    ].map((change) => [{ ...full, ...change }]),
  ])
    expect(setup(bad).list()).toEqual([]);
  const broken = new Projects({
    get() {
      throw new SyntaxError();
    },
    set() {},
  });
  expect(broken.list(false)).toEqual([]);
});

test("a malformed project does not hide or overwrite its valid neighbours", () => {
  const valid = [project, { ...project, id: newId(), name: "Weekend" }];
  expect(setup(valid).list()).toEqual(valid);
  const { act, list, db } = setup([valid[0], { ...project, tasks: ["bad"] }, valid[1]]);
  expect(list()).toEqual(valid);
  expect(act(["create", "Trips"])).toBeTrue();
  expect(new Projects(db).list(false).slice(1)).toEqual(valid);
});

test("failed project writes leave the last saved state intact", () => {
  const front = { url: "https://library.example/new", title: "New events" };
  const set = mock(() => {
    throw Error("disk full");
  });
  const projects = new Projects({
    get: () => [project],
    set,
  });
  for (const change of [
    ["create", "Trips"],
    ["rename", project.id, "Trips"],
    ["delete", project.id],
    ["add", project.id, front.url],
    ["remove", project.id, page.url],
  ]) {
    expect(projects.change(projectChange.parse(change), false, front, [])).toBeFalse();
    expect(projects.list(false)).toEqual([project]);
  }
  expect(set).toHaveBeenCalledTimes(5);
});

test("the shell accepts only project actions with the right arguments", () => {
  for (const [operation, ...rest] of [
    ["rename", name],
    ["add", page.url],
    ["remove", page.url],
    ["delete"],
  ]) {
    expect(action.safeParse(["project", [operation, project.id, ...rest]]).success).toBeTrue();
    expect(action.safeParse(["project", [operation, "bad", ...rest]]).success).toBeFalse();
  }
  expect(action.safeParse(["openProject", project.id]).success).toBeTrue();
  expect(action.safeParse(["openProject", "bad"]).success).toBeFalse();
  expect(action.safeParse(["project", ["create", name, page.url]]).success).toBeTrue();
  expect(action.safeParse(["project", ["create", name, page]]).success).toBeFalse();
});

test("shell state only includes full contents in Library and never in private windows", () => {
  const { saved, save, act } = setup();
  const id = save();
  expect(act(["add", project.id, id])).toBeTrue();
  const bookmarks = "browzer://bookmarks/";
  expect(saved.projectState(true, page.url, bookmarks)).toBeUndefined();
  for (const url of [page.url, "browzer://agents/", bookmarks]) {
    expect(saved.projectState(true, url)).toBeUndefined();
  }
  expect(saved.projectState(false, "browzer://settings/")).toBeUndefined();
  expect(saved.projectState(false, page.url)?.projects[0]).toEqual({ ...project, pages: [page] });
  expect(saved.projectState(false, "browzer://agents/")?.projects[0]).toMatchObject({
    pages: [],
    tasks: [id],
  });
  const state = saved.projectState(false, bookmarks);
  expect(saved.projectState(false, page.url, bookmarks)).toEqual(state);
  expect(state?.projects[0]?.pages).toEqual([page, next]);
  expect(state?.projectTasks).toEqual([
    { id, name: task.name, mode: task.mode, outcome: "Never run", running: false },
  ]);
  expect(saved.act(["edit", id, { ...task, mode: "shared" }], context)).toBe(true);
  expect(saved.projectState(false, bookmarks)?.projectTasks?.[0]?.mode).toBe("shared");
  expect(saved.act(["run", id], library)).toBe(true);
  expect(saved.projectState(false, bookmarks)?.projectTasks?.[0]).toMatchObject({
    outcome: "Working",
    running: true,
  });
});

test("private windows neither read nor write, even with a warm regular cache", () => {
  let reads = 0;
  const store = {
    get() {
      reads++;
      return [project];
    },
    set: mock(() => {}),
  };
  const projects = new Projects(store);
  expect(projects.list(true)).toEqual([]);
  expect(projects.change(["delete", project.id], true, page, [])).toBeFalse();
  expect(reads).toBe(0);
  expect(store.set).not.toHaveBeenCalled();
  expect(projects.list(false)).toEqual([project]);
  expect(projects.list(true)).toEqual([]);
  const { act, db, list } = setup();
  expect(act(["delete", project.id], page, true)).toBeFalse();
  expect(db.get("projects")).toEqual([project]);
  expect(act(["delete", project.id])).toBeTrue();
  expect(list()).toEqual([]);
});

test("create and rename through the shell contract, enforce both bounds, survive restart", () => {
  for (const bad of ["", "  ", "x".repeat(41)]) {
    expect(projectChange.safeParse(["create", bad]).success).toBeFalse();
    expect(projectChange.safeParse(["rename", project.id, bad]).success).toBeFalse();
  }
  const { act, db, list } = setup([]);
  const long = "x".repeat(40);
  expect(act(["create", long])).toBeTrue();
  const id = list()[0]?.id as string;
  expect(list()).toEqual([{ id, name: long, pages: [], tasks: [] }]);
  expect(act(["rename", newId(), name])).toBeFalse();
  expect(act(["rename", id, "  Saturday  "])).toBeTrue();
  expect(list()[0]?.name).toBe("Saturday");
  expect(new Projects(db).list(false)[0]?.name).toBe("Saturday");
  for (let i = 1; i < 50; i++) expect(act(["create", name + i])).toBeTrue();
  expect(act(["create", "One too many"])).toBeFalse();
  expect(new Projects(db).list(false)).toEqual(list());
  expect(list()).toHaveLength(50);
});

test("only the current web page or a real saved task can be added, even during creation", () => {
  const { act, list, db } = setup([]);
  for (const url of [
    "file:///notes",
    "browzer://settings/",
    "https://a:b@library.example/",
    "javascript:void(0)",
    `https://library.example/${"a".repeat(8192)}`,
  ]) {
    expect(act(["create", name, url], { ...page, url })).toBeFalse();
  }
  expect(act(["create", name, newId()])).toBeFalse();
  expect(act(["create", name, page.url], next)).toBeFalse();
  expect(list()).toEqual([]);
  expect(act(["create", name, page.url], { ...page, extra: 42 } as typeof page)).toBeTrue();
  const id = list()[0]?.id as string;
  expect(act(["add", id, newId()])).toBeFalse();
  act(["add", id, page.url], { ...page, title: "Changed" });
  expect(act(["add", id, next.url], next)).toBeTrue();
  expect(list()).toEqual([{ id, name, pages: [page, next], tasks: [] }]);
  expect(act(["create", "Other", page.url])).toBeTrue();
  expect(new Projects(db).list(false).every((p) => p.pages[0]?.url === page.url)).toBeTrue();
  expect(list()).toHaveLength(2);
});

test("page limit allows the 200th, refuses the 201st without losing earlier pages", () => {
  const pages = Array.from({ length: 199 }, (_, i) => ({ ...page, url: page.url + i }));
  const { act, list, db } = setup([{ ...project, pages }]);
  expect(act(["add", project.id, page.url])).toBeTrue();
  expect(act(["add", project.id, next.url], next)).toBe("This project is full.");
  expect(new Projects(db).list(false)[0]?.pages).toEqual([...pages, page]);
  expect(list()[0]?.pages).toHaveLength(200);
});

test("only live links count towards the 50-task limit", () => {
  const tasks = Array.from({ length: 50 }, newId);
  const { act, save, db } = setup([{ ...project, tasks }]);
  const id = save();
  expect(act(["add", project.id, id])).toBeTrue();
  expect(new Projects(db).list(false)).toEqual([{ ...project, tasks: [id] }]);

  const live = [...tasks, id].map((id) => ({ id }));
  const { projects, list } = setup([{ ...project, tasks: tasks.slice(1) }]);
  const add = (id: string) => projects.change(["add", project.id, id], false, page, live);
  expect(add(tasks[0] as string)).toBeTrue();
  expect(add(id)).toBe("This project is full.");
  expect(list()[0]?.tasks).toHaveLength(50);
});

test("a failed project cleanup still completes deletion, rearms routines and refreshes", () => {
  const id = newId();
  const keep = { ...task, id: newId(), schedule: "hourly" };
  const db = new Map<string, unknown>([
    ["savedTasks", [{ ...task, id }, keep]],
    ["projects", [{ ...project, tasks: [id] }]],
  ]);
  const changed = mock(() => {});
  const after = mock(() => () => {});
  const saved = new SavedTasks(
    {
      get: (key) => db.get(key),
      set(key, value) {
        if (key === "projects") throw Error("disk full");
        db.set(key, value);
      },
    },
    () => {
      throw Error("unexpected run");
    },
    changed,
    { now: Date.now, after, available: () => true },
  );
  expect(after).toHaveBeenCalledTimes(1);
  expect(saved.act(["delete", id], context)).toBe(true);
  expect(db.get("savedTasks")).toEqual([keep]);
  expect(saved.list().map((t) => t.id)).toEqual([keep.id]);
  expect(after).toHaveBeenCalledTimes(2);
  expect(changed).toHaveBeenCalledTimes(1);
});

test("remove only the reference and cascade saved task deletion across projects", () => {
  const { act, list, save, saved, db } = setup();
  const other = save(),
    id = save();
  expect(act(["create", "Weekend", id])).toBeTrue();
  const weekend = list()[0]?.id as string;
  expect(act(["add", project.id, other])).toBeTrue();
  expect(act(["add", project.id, id])).toBeTrue();
  act(["add", project.id, id]);
  const current = () => list().find((p) => p.id === project.id);
  expect(current()?.tasks).toEqual([other, id]);
  const underlying = db.get("savedTasks");
  expect(act(["remove", project.id, page.url])).toBeTrue();
  expect(act(["remove", project.id, id])).toBeTrue();
  expect(current()).toEqual({ ...project, pages: [next], tasks: [other] });
  expect(db.get("savedTasks")).toEqual(underlying);
  expect(saved.list()).toHaveLength(2);
  expect(act(["add", project.id, id])).toBeTrue();
  expect(list().every((p) => p.tasks.includes(id))).toBeTrue();
  expect(saved.act(["delete", id], context)).toBe(true);
  expect(list()).toEqual([
    { id: weekend, name: "Weekend", pages: [], tasks: [] },
    { ...project, pages: [next], tasks: [other] },
  ]);
  expect(new Projects(db).list(false)).toEqual(list());
  expect(act(["delete", project.id])).toBeTrue();
  expect(saved.list()[0]?.id).toBe(other);
});

test("Library can only run linked tasks through normal saved task checks, with no project context", () => {
  const { act, list, saved, save, inputs } = setup();
  const id = save();
  expect(saved.act(["run", id], library)).not.toBe(true);
  expect(act(["add", project.id, id])).toBeTrue();
  for (const op of ["delete", "stop", "deleteResult"])
    expect(saved.act([op, id], library)).not.toBe(true);
  expect(saved.act(["edit", id, { ...task, name: "Weekend" }], library)).not.toBe(true);
  expect(saved.act(["schedule", id, "hourly"], library)).not.toBe(true);
  expect(saved.act(["run", id], { ...library, library: false })).not.toBe(true);
  expect(saved.act(["run", id], { ...library, privateMode: true })).not.toBe(true);
  expect(saved.act(["run", id], { ...library, available: false })).toContain("isn’t ready");
  expect(saved.act(["run", id], library)).toBe(true);
  expect(saved.act(["run", id], library)).toContain("already running");
  expect(saved.act(["delete", id], context)).toContain("already running");
  expect(list()[0]?.tasks).toEqual([id]);
  expect(inputs).toEqual([
    {
      label: task.name,
      instructions: task.instructions,
      mode: task.mode,
      address: task.address,
      kind: undefined,
    },
  ]);
  saved.clearResults();
  expect(list()[0]?.tasks).toEqual([id]);
});

test("Open all uses a fresh restorable workspace, in order, without changing existing tabs", () => {
  const tabs = new Tabs();
  tabs.open("browzer://bookmarks/");
  const before = snapshot(tabs.state);
  openProject(tabs, { ...project, pages: [] });
  expect(snapshot(tabs.state)).toEqual(before);
  const name = "x".repeat(40);
  openProject(tabs, { ...project, name });
  expect(tabs.active).toMatchObject({ ...page, asleep: true });
  expect(tabs.current.tabs.map((t) => t.url)).toEqual([page.url, next.url]);
  expect(tabs.current.tabs[1]).toMatchObject({ ...next, asleep: true });
  const restored = restore([snapshot(tabs.state)])[0];
  expect(restored?.spaces).toHaveLength(2);
  expect(restored?.spaces[0]).toEqual(before.spaces[0]);
  expect(restored?.spaces[1]?.name).toBe(name);
});

test("project controls offer creation and mark existing page and task links", async () => {
  Object.assign(globalThis, { window: { browzer: {} } });
  try {
    const { createElement } = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { ProjectPicker } = await import("./agents");
    const id = newId();
    const projects = [{ ...project, tasks: [id] }];
    const render = (source: string, items = projects) =>
      renderToStaticMarkup(createElement(ProjectPicker, { source, projects: items }));
    expect(render(id, [])).toContain("New project…");
    expect(render(page.url)).toContain(`disabled="">✓ ${name}`);
    expect(render(id)).toContain(`disabled="">✓ ${name}`);
    expect(render(newId())).not.toContain("✓");
    const full = Array.from({ length: 50 }, () => ({ ...project, id: newId() }));
    expect(render(id, full)).not.toContain("New project…");
    const form = renderToStaticMarkup(
      createElement(ProjectPicker, { source: page.url, projects: [], close() {} }),
    );
    expect(form).toContain("Create and add");
    expect(form).toContain('maxLength="40"');
  } finally {
    Reflect.deleteProperty(globalThis, "window");
  }
});
