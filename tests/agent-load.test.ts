import { expect, test } from "bun:test";
import { BrowzerError, type Client } from "../packages/sdk";
import { type LoadEvent, runAgent } from "./agent-load";

function fixture(capacity: number, fail = false) {
  const events: LoadEvent[] = [];
  const live = new Set<string>();
  const disconnected: string[] = [];
  const owner: Pick<Client, "grant_create"> = {
    grant_create: async (grant) => ({ ...grant, id: "once" }),
  };
  const labels = ["Next", "Review", "Submit registration"];
  function run(agent: string, ms = 2000) {
    const client = {
      agentId: agent,
      async session_create() {
        if (live.size >= capacity) throw new BrowzerError("busy");
        live.add(agent);
        return { id: agent, task: { id: agent } };
      },
      tab_create: async () => ({ id: "tab", ownership: { generation: 0 } }),
      async action_run({ action }: { action: { kind: string } }) {
        if (fail) throw new BrowzerError("busy");
        if (action.kind === "text") return "Browser test sites Bird count Registration confirmed";
        if (action.kind === "wait") return { met: true };
        if (action.kind === "snapshot")
          return {
            text: "",
            elements: [
              ...["Full name", "Email"].flatMap((label) => [
                { label, ref: `label-${label}`, tag: "label" },
                { label, ref: label, tag: "textbox" },
              ]),
              ...labels.map((label) => ({ label, ref: label, tag: "button" })),
              { label: "Workshop", ref: "workshop", tag: "combobox" },
            ],
          };
      },
      task_complete: async () => live.delete(agent),
      stop_task: async () => live.delete(agent),
      close: async () => disconnected.push(agent),
    } as unknown as Client;
    return runAgent(
      agent,
      async () => client,
      "http://127.0.0.1:1234",
      owner,
      (e) => events.push(e),
      performance.now() + ms,
    );
  }
  return { events, run, live, disconnected };
}

test("three independent clients retry a one-session service and finish once each", async () => {
  const { run, events, live, disconnected } = fixture(1);
  expect(await Promise.all(["a", "b", "c"].map((id) => run(id)))).toEqual([true, true, true]);
  expect(events.filter((e) => e.event === "busy").length).toBeGreaterThanOrEqual(2);
  expect(events.filter((e) => e.event === "closed")).toHaveLength(3);
  expect(
    events.filter(
      (e) => e.event === "action_finished" && e.kind === "submit" && e.outcome === "ok",
    ),
  ).toHaveLength(3);
  expect(disconnected.sort()).toEqual(["a", "b", "c"]);
  expect(live.size).toBe(0);
});

test("admission deadline is a clean refusal", async () => {
  const { run, events, disconnected } = fixture(0);
  expect(await run("a", 20)).toBe(true);
  expect(events.at(-1)).toMatchObject({ event: "failed", code: "busy_deadline" });
  expect(disconnected).toEqual(["a"]);
});

test("busy after admission fails without replaying the action", async () => {
  const { run, events, live } = fixture(1, true);
  expect(await run("a")).toBe(false);
  expect(events.filter((e) => e.event === "action_started")).toHaveLength(1);
  expect(events.at(-2)).toMatchObject({ event: "action_finished", outcome: "error" });
  expect(events.at(-1)).toMatchObject({ event: "failed", code: "busy" });
  expect(live.size).toBe(0);
});
