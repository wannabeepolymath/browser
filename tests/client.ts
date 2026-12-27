import type { AgentSession } from "../packages/browser-runtime";
import type { Action, Agent, Observation } from "../packages/protocol";

export function client(session: AgentSession, tabId: string, agent: Agent, generation = 0) {
  const run = (action: Action) => session.run(agent, { tabId, action, generation });
  return {
    run,
    goto: (url: string) => run({ kind: "goto", url }),
    text: () => run({ kind: "text" }),
    async observe() {
      const result = (await run({ kind: "snapshot" })) as Observation;
      return (id: string) => {
        const ref = result.elements.find((e) => e.testId === id)?.ref;
        if (!ref) throw new Error(`Missing ${id} at ${result.url}`);
        return ref;
      };
    },
    click: (ref: string) => run({ kind: "click", ref }),
    fill: (ref: string, value: string) => run({ kind: "fill", ref, value }),
  };
}

export async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 80; i++) {
    if (await check()) return;
    await Bun.sleep(25);
  }
  throw new Error("Timed out waiting for fixture");
}
