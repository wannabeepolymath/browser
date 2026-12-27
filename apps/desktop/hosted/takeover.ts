import type { WebContents } from "electron";
import type { HumanInput } from "../../../packages/browser-runtime/input";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { Control, Refusal, Slots } from "../../../packages/core/index.ts";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { keyEvent } from "./actions.ts";
import type { observations } from "./observe";

type Input = Exclude<HumanInput, { kind: "options" | "select" }>;
const flags = { left: 1, right: 2, middle: 4 };
export function takeover(
  wc: WebContents,
  {
    reset,
    markInput,
    menu,
    subframes,
  }: Pick<ReturnType<typeof observations>, "reset" | "markInput" | "subframes" | "menu">,
) {
  const driver = { id: "hosted" };
  const control = new Control(driver);
  const queue = new Slots(1);
  const send = wc.debugger.sendCommand.bind(wc.debugger);
  const keys = new Set<string>();
  const buttons = new Set<keyof typeof flags>();
  let point = { x: 0, y: 0 };
  const human = () => control.ownership.controller === "human";
  let settled: number | undefined;
  let pending = new AbortController();
  const emulated = new Set<string>();
  // A cross-site editor has its own renderer. Main-frame focus emulation doesn't
  // reach it, so the isolated selector would miss the field during "mark".
  async function focusFrames(enabled: boolean) {
    for (const session of subframes()) {
      if (emulated.has(session) === enabled) continue;
      await send("Emulation.setFocusEmulationEnabled", { enabled }, session);
      if (enabled) emulated.add(session);
      else emulated.delete(session);
    }
    if (!enabled) emulated.clear();
  }
  async function exclusive<T>(
    act: () => Promise<T>,
    priority = true,
    signal = AbortSignal.timeout(2000),
  ) {
    const release = await queue.acquire(signal, priority);
    try {
      return await act();
    } finally {
      release();
    }
  }
  function agent<A extends unknown[], T>(
    run: (...args: A) => Promise<T>,
    mode: "read" | "browse" = "browse",
  ) {
    return async (...args: A) => {
      const { generation } = control.ownership;
      control.check(driver, generation, mode);
      return exclusive(
        async () => {
          control.check(driver, generation, mode);
          const result = await run(...args);
          if (mode === "read") control.observed(driver, generation);
          return result;
        },
        false,
        pending.signal,
      );
    };
  }
  function asHuman<T>(generation: number, run: () => Promise<T>) {
    return exclusive(async () => {
      if (settled === undefined || generation !== settled)
        throw new Refusal("stale", "Ownership changed");
      return run();
    });
  }
  function modifiers() {
    return (
      +keys.has("Alt") + 2 * +keys.has("Control") + 4 * +keys.has("Meta") + 8 * +keys.has("Shift")
    );
  }
  async function input(event: Input) {
    const { kind } = event;
    if ("text" in event) return void (await send("Input.insertText", { text: event.text }));
    if ("key" in event) {
      const data = keyEvent(event.key);
      const down = kind === "keyDown";
      if (down) keys.add(event.key);
      else keys.delete(event.key);
      const mods = modifiers();
      try {
        await send("Input.dispatchKeyEvent", {
          ...data,
          type: kind,
          modifiers: mods,
          text: !down || mods & 7 ? "" : mods & 8 ? data.text.toUpperCase() : data.text,
        });
      } catch (error) {
        if (!down) keys.add(event.key);
        throw error;
      }
      return;
    }
    point = { x: event.x, y: event.y };
    const move = (type: string, extra: object = {}) =>
      send("Input.dispatchMouseEvent", {
        type,
        ...point,
        buttons: [...buttons].reduce((n, b) => n | flags[b], 0),
        modifiers: modifiers(),
        ...extra,
      });
    await move("mouseMoved");
    if (kind === "move") return;
    if (kind === "wheel")
      return void (await move("mouseWheel", { deltaX: event.deltaX, deltaY: event.deltaY }));
    const button = event.button ?? "left";
    if (kind === "down") buttons.add(button);
    else buttons.delete(button);
    try {
      await move(kind === "down" ? "mousePressed" : "mouseReleased", {
        button,
        clickCount: event.clickCount ?? 1,
      });
    } catch (error) {
      if (kind === "up") buttons.add(button);
      throw error;
    }
  }
  return {
    human,
    agent,
    asHuman,
    generation: () => settled,
    owner: () => control.ownership,
    transferAgent() {
      pending.abort();
      pending = new AbortController();
      reset();
      return control.transfer(driver);
    },
    async takeover() {
      // A new human generation must drain any running mouse press before replacing it.
      if (human())
        return exclusive(async () => {
          if (!human()) throw new Refusal("stale", "Ownership changed");
          reset();
          if (settled === undefined) {
            await send("Emulation.setFocusEmulationEnabled", { enabled: true });
            await focusFrames(true);
          }
          settled = control.transfer("human");
          return { generation: settled, settled: true };
        });
      pending.abort();
      pending = new AbortController();
      reset();
      const generation = control.transfer("human");
      // The deadline bounds the reply. Preparation stays ahead of all incoming input.
      const ready = exclusive(
        async () => {
          await send("Emulation.setFocusEmulationEnabled", { enabled: true });
          await focusFrames(true);
          settled = generation;
          return true;
        },
        true,
        pending.signal,
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 2000);
      });
      try {
        return { generation, settled: await Promise.race([ready, deadline]) };
      } finally {
        clearTimeout(timer);
      }
    },
    humanInput: (event: HumanInput, generation: number, before?: (dispatch?: boolean) => void) =>
      asHuman(generation, async () => {
        if (event.kind === "options" || event.kind === "select")
          return menu(event, generation, before);
        if (event.kind === "keyDown" || "text" in event) {
          await focusFrames(true); // Includes frames added since takeover.
          await markInput(undefined, () => before?.(false));
        }
        before?.();
        return input(event);
      }),
    handback: (generation: number, check?: () => void) =>
      asHuman(generation, async () => {
        for (const key of keys) {
          check?.();
          await input({ kind: "keyUp", key });
        }
        for (const button of buttons) {
          check?.();
          await input({ kind: "up", button, ...point });
        }
        check?.();
        await focusFrames(false);
        check?.();
        await send("Emulation.setFocusEmulationEnabled", { enabled: false });
        check?.();
        settled = undefined;
        reset();
        return control.transfer(driver);
      }),
  };
}
