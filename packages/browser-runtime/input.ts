import { Refusal } from "@browzer/core";
import type { ElementHandle, Page } from "playwright-core";

type Point = { x: number; y: number };
export type HumanInput =
  | ({
      kind: "move" | "down" | "up";
      button?: "left" | "middle" | "right";
      clickCount?: number;
    } & Point)
  | ({ kind: "wheel"; deltaX: number; deltaY: number } & Point)
  | { kind: "keyDown" | "keyUp"; key: string }
  | { kind: "text" | "paste"; text: string }
  | ({ kind: "select"; index: number; menuId: string } & Point)
  | ({ kind: "options" } & Point);
type Choice = { label: string; value: string; selected: boolean; disabled: boolean };
export type SelectOption = Choice & { menuId: string };
export type FileRequest = {
  tabId: string;
  id: string;
  multiple: boolean;
  extensions: string[];
  fileOrigin?: string | undefined;
};

const menus = new WeakMap<Page, { id: string; node: ElementHandle; choices: Choice[] }>();
export function clearMenu(page: Page) {
  const menu = menus.get(page);
  menus.delete(page);
  void menu?.node.dispose().catch(() => {});
}
const stale = () => new Refusal("stale", "Open the menu again");

export function editsPage({ kind }: HumanInput) {
  return ["keyDown", "keyUp", "text", "paste", "select"].includes(kind);
}

export async function sendInput(page: Page, input: HumanInput, onEdit: () => void) {
  const { mouse, keyboard } = page;
  // Selections are checked against the live menu before committing the edit.
  if (input.kind !== "select" && editsPage(input)) onEdit();
  switch (input.kind) {
    case "keyDown":
      return keyboard.down(input.key);
    case "keyUp":
      return keyboard.up(input.key);
    case "text":
    case "paste":
      return keyboard.insertText(input.text);
    case "options":
    case "select": {
      if (!Number.isFinite(input.x) || !Number.isFinite(input.y))
        throw new Refusal("invalid_request", "Invalid point");
      if (input.kind === "options") clearMenu(page);
      const node = await page.$(`browzernode=select:${input.x},${input.y}`);
      if (!node) {
        if (input.kind === "select") throw stale();
        return [];
      }
      try {
        const data = await node.$("browzernode=options");
        if (!data) throw stale();
        const choices: Choice[] = JSON.parse(String(await data.textContent()));
        await data.dispose();
        if (input.kind === "options") {
          const menuId = crypto.randomUUID();
          menus.set(page, { id: menuId, node, choices });
          return choices.map((c) => ({ ...c, menuId }));
        }
        const menu = menus.get(page);
        if (
          !menu ||
          menu.id !== input.menuId ||
          !(await node.evaluate((el, old) => el === old, menu.node).catch(() => false))
        )
          throw stale();
        const expected = menu.choices[input.index];
        if (!expected || expected.disabled) throw new Refusal("denied", "Option unavailable");
        const { label, value } = expected;
        const current = choices[input.index];
        if (!current || current.disabled || current.label !== label || current.value !== value)
          throw stale();
        clearMenu(page);
        onEdit();
        await node
          .selectOption({ index: input.index, label, value }, { timeout: 1000 })
          .catch(() => {
            throw stale();
          });
        return;
      } finally {
        if (menus.get(page)?.node !== node) await node.dispose();
      }
    }
    default:
      await mouse.move(input.x, input.y);
      if (input.kind === "wheel") return mouse.wheel(input.deltaX, input.deltaY);
      if (input.kind !== "move")
        return mouse[input.kind]({
          button: input.button ?? "left",
          clickCount: input.clickCount ?? 1,
        });
  }
}
