import { expect, mock, spyOn, test } from "bun:test";
import * as React from "react";
import { query } from "./contract";

test("history requests accept search terms and complete visit positions", () => {
  const q = "archive";
  const after = { time: 1730000000000, rowid: 41 };
  for (const value of [q, { q }, { q, after }, { q, after, day: "2024-02-29" }])
    expect(query.parse(value)).toEqual(value);
  for (const day of ["2025-02-29", "today", "2026-03-08T00:00:00Z"])
    expect(query.safeParse({ q, day }).success).toBeFalse();
  for (const value of [
    { time: after.time },
    { rowid: 1 },
    { ...after, rowid: 0 },
    { ...after, rowid: 1.5 },
    { ...after, time: "today" },
  ])
    expect(query.safeParse({ q, after: value }).success).toBeFalse();
  expect(query.safeParse({ q: "a".repeat(8193) }).success).toBeFalse();
});

test("open suggestions follow saved visits and clearing, not unrelated paints", async () => {
  const visits = ["Library archive"];
  const history = mock(async (q: string) =>
    visits.filter((title) => title.includes(q)).map((title) => ({ title })),
  );
  Object.assign(globalThis, { window: { browzer: { history } } });
  // Run the hook across renders with one state slot and React's dependency comparison.
  let deps: React.DependencyList = [];
  const slot: ReturnType<typeof React.useState> = [
    [],
    (value) => {
      slot[0] = value;
    },
  ];
  const state = spyOn(React, "useState").mockReturnValue(slot);
  const effect = spyOn(React, "useEffect").mockImplementation((run, next = []) => {
    if (next.some((v, i) => !Object.is(v, deps[i]))) run();
    deps = next;
  });
  try {
    const { useHistory: renderHistory } = await import("./library");
    let revision = 1;
    async function render(q = "Library") {
      renderHistory(q, true, revision);
      await Promise.resolve();
      return renderHistory(q, true, revision).map((row) => row.title);
    }
    // The new title has painted, but a pending resource still blocks did-finish-load.
    expect(await render()).toEqual(["Library archive"]);
    await render();
    expect(history).toHaveBeenCalledTimes(1);
    visits.unshift("Library guide");
    revision++;
    expect(await render()).toEqual(visits);
    // A keystroke followed by Enter must not select a previous query's visit.
    expect(renderHistory("guide", true, revision)).toEqual([]);
    expect(await render("guide")).toEqual(["Library guide"]);
    expect(renderHistory("guide", false, revision)).toEqual([]);
    visits.length = 0;
    revision++;
    expect(await render("guide")).toEqual([]);
    expect(history).toHaveBeenCalledTimes(4);
  } finally {
    state.mockRestore();
    effect.mockRestore();
    Reflect.deleteProperty(globalThis, "window");
  }
});
