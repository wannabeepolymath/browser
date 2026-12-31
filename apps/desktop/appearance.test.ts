import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appearance,
  defaultLayout,
  generatedTheme,
  hex,
  pack,
  palette,
  preset,
  presets,
  ratio,
  resolveLook,
  sharePack,
  theme,
} from "./appearance";
import { type Action, action } from "./contract";
import { defaults, preferences } from "./model";
import { contribute, gallery, publish, pull, readThemeFile } from "./theme-files";

test("old preferences keep workspace colors, native layout and system mode", () => {
  expect(preferences.parse(defaults)).toEqual(defaults);
  expect(resolveLook({ ...defaults, layout: "horizontal" }, "")).toEqual({
    scheme: "system",
    chosen: undefined,
    icon: "Dot",
    arrangement: { ...defaultLayout, tabs: "Top" },
  });
  expect(action.safeParse(["bounds", 20, 40, 15, 18]).success).toBe(true);
  expect(action.safeParse(["bounds", 20, 40, 15, -1]).success).toBe(false);
});
test("every preset gives readable colors in both modes including extreme backgrounds", () => {
  for (const name of presets)
    for (const dark of [false, true])
      for (const contrast of [true, false]) {
        const normal = preset(name);
        for (const t of [
          normal,
          {
            ...normal,
            colors: ["#000000", "#ffffff", "#ff0000"],
            intensity: 100,
            siteAccent: true,
          },
        ]) {
          expect(theme.parse(t)).toEqual(t);
          const p = palette(t, dark, { contrast }, "example.org");
          for (const bg of [...p.backgrounds, p.paper]) {
            for (const fg of [p.ink, p.muted, p.accent])
              expect(ratio(fg, bg)).toBeGreaterThanOrEqual(contrast ? 7 : 4.5);
          }
        }
      }
});
test("local schedule boundaries wrap midnight and workspace overrides stay independent", () => {
  const dayTheme = preset("Paper"),
    nightTheme = preset("Midnight"),
    id = crypto.randomUUID();
  const schedule = { day: "19:00", night: "06:00", dayTheme, nightTheme };
  const p = {
    ...defaults,
    appearance: appearance.parse({
      schedule,
      workspaces: {
        [id]: {
          theme: preset("Glass"),
          mode: "system",
          icon: "Leaf",
          layout: { ...defaultLayout, tabs: "Right" },
        },
      },
    }),
  };
  for (const [hour, name] of [
    [0, "Paper"],
    [5, "Paper"],
    [6, "Midnight"],
    [18, "Midnight"],
    [19, "Paper"],
  ] as const) {
    const now = new Date(2026, 0, 1, hour);
    expect(resolveLook(p, "", now).chosen?.preset).toBe(name);
    expect(resolveLook(p, id, now)).toMatchObject({
      scheme: "system",
      icon: "Leaf",
      arrangement: { tabs: "Right" },
      chosen: { preset: "Glass" },
    });
  }
  expect(appearance.safeParse({ schedule: { ...schedule, day: "06:00" } }).success).toBe(false);
  expect(appearance.safeParse({ schedule: { ...schedule, day: "25:30" } }).success).toBe(false);
});
test("portable files exclude local identifiers, private settings and styles outside the supported controls", () => {
  const theme = preset("Professional");
  const sample = pack(
    {
      theme,
      wallpaper: crypto.randomUUID(),
      workspaces: { [crypto.randomUUID()]: { icon: "Star" } },
    },
    "light",
  );
  expect(sharePack.parse(sample).appearance).toEqual({ theme });
  for (const extra of [
    { wallpaper: crypto.randomUUID() },
    { sites: {} },
    { chatMemory: true },
    { theme: { ...theme, colors: ["url(https://example.org)"] } },
    { scale: 0 },
    { layout: { ...defaultLayout, toolbar: ["Back", "Back"] } },
  ]) {
    expect(
      sharePack.safeParse({ ...sample, appearance: { ...sample.appearance, ...extra } }).success,
    ).toBe(false);
  }
  expect(hex.safeParse("#ABCd09").success).toBe(true);
  expect(hex.safeParse("#abc").success).toBe(false);
});
test("shared gallery and sync round trip without loading malformed contributions, links or oversized files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "browzer-theme-"));
  try {
    const item = { name: "Reading", theme: preset("Paper") };
    await contribute(dir, item);
    await writeFile(join(dir, "corrupt.browzer.json"), "{broken");
    await writeFile(join(dir, "large.browzer.json"), "x".repeat(65537));
    await writeFile(join(dir, "other.json"), JSON.stringify({ ...item, name: "Other" }));
    await symlink(join(dir, "other.json"), join(dir, "alias.browzer.json"));
    expect(await gallery(dir)).toEqual([item]);
    await expect(readThemeFile(join(dir, "large.browzer.json"))).rejects.toThrow();
    await expect(
      contribute(dir, { ...item, theme: { ...item.theme, frame: -1 } }),
    ).rejects.toThrow();
    const first = pack({ saved: [item], theme: item.theme }, "system");
    await publish(dir, first);
    expect(await pull(dir)).toEqual(first);
    const second = pack({ theme: preset("Glass") }, "dark");
    await publish(dir, second);
    expect(await pull(dir)).toEqual(second);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("display edits are scoped, validated and support clearing individual overrides", () => {
  const edit: Action = [
    "display",
    { appearance: { wallpaper: undefined }, sites: { readerSpacing: "relaxed" } },
  ];
  expect(action.parse(edit)).toEqual(edit);
  expect(action.safeParse(["display", { chatMemory: true }]).success).toBe(false);
  expect(action.safeParse(["display", { appearance: { scale: 400 } }]).success).toBe(false);
  expect(
    action.safeParse(["adjustLayout", null, { groups: ["Agent tasks", "Tab list"] }]).success,
  ).toBe(true);
  expect(action.safeParse(["adjustLayout", crypto.randomUUID(), { width: 248 }]).success).toBe(
    true,
  );
  expect(
    action.safeParse(["adjustLayout", null, { groups: ["Tab list", "Tab list"] }]).success,
  ).toBe(false);
  expect(action.safeParse(["adjustLayout", null, { width: 10 }]).success).toBe(false);
  const space = crypto.randomUUID();
  for (const edit of [{ icon: "Globe" }, { mode: "light" }, { theme: preset("Glass") }] as const) {
    expect(action.parse(["adjustWorkspace", space, edit])[2]).toEqual(edit);
  }
  const clear = action.parse(["adjustWorkspace", space, { mode: undefined }]);
  expect(clear[0] === "adjustWorkspace" && Object.hasOwn(clear[2], "mode")).toBe(true);
  expect(action.safeParse(["adjustWorkspace", null, { mode: "dark" }]).success).toBe(false);
  expect(action.safeParse(["adjustWorkspace", space, { icon: "other" }]).success).toBe(false);
  expect(action.safeParse(["adjustWorkspace", space, { scale: 105 }]).success).toBe(false);
});
test("generated themes accept only complete visual settings, including fenced JSON", () => {
  const item = preset("Glass");
  expect(generatedTheme("```json\n" + JSON.stringify(item) + "\n```")).toEqual(item);
  expect(generatedTheme(JSON.stringify(item))).toEqual(item);
  for (const text of [
    "Text",
    "{}",
    JSON.stringify({ ...item, colors: ["red"] }),
    JSON.stringify({ ...item, sites: {} }),
  ])
    expect(() => generatedTheme(text)).toThrow();
  expect(
    resolveLook({ ...defaults, theme: "light", appearance: { theme: preset("Midnight") } }, "")
      .scheme,
  ).toBe("light");
});
