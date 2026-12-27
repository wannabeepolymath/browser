import { Refusal } from "@pool/core";
import type { Page } from "playwright-core";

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
  | ({ kind: "select"; index: number } & Point)
  | ({ kind: "options" } & Point);
export type SelectOption = { label: string; value: string; selected: boolean; disabled: boolean };
export type FileRequest = { tabId: string; id: string; multiple: boolean };

export async function sendInput(page: Page, input: HumanInput) {
  const { mouse, keyboard } = page;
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
      const node = await page.$(`poolnode=select:${input.x},${input.y}`);
      if (!node) return [];
      try {
        const data = await node.$("poolnode=options");
        if (!data) return [];
        const options: SelectOption[] = JSON.parse(String(await data.textContent()));
        await data.dispose();
        if (input.kind === "options") return options;
        const choice = options[input.index];
        if (!choice || choice.disabled) throw new Refusal("denied", "Option unavailable");
        await node.selectOption({ index: input.index });
        return;
      } finally {
        await node.dispose();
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
