import type { ServiceEvent } from "@pool/protocol";
import { CircleStop, Plus, ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  type AgentState,
  type Approval,
  activity,
  type Card,
  type Centre,
  group,
  labels,
  pending,
  reviewText,
} from "./agent-model";
import type { AgentAction } from "./contract";
import { run, useArming } from "./ui";

type Act = (...args: AgentAction) => Promise<boolean>;
const at = (ms: number) => new Date(ms).toLocaleTimeString();
const agentName = (data: Centre, id: string) =>
  data.agents.find((a) => a.id === id)?.name || "Agent";
const operation = { purchase: "Make a purchase", delete: "Delete", submit: "Submit", send: "Send" };
const grants = { ...operation, identity: "Use identity", upload: "Upload file" };

function elapsed(card: Card, now: number) {
  const end = card.live ? now : card.last?.at;
  if (!end || !card.start) return "Time unavailable";
  const seconds = Math.max(0, Math.floor((end - card.start) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function Review({
  request,
  name,
  act,
  arming,
}: {
  request: Approval;
  name: string;
  act: Act;
  arming: ReturnType<typeof useArming>;
}) {
  const { armed, guard } = arming;
  const { review, expiresAt, id } = request;
  const { text, digest } = reviewText(review.details);
  const [busy, setBusy] = useState(false);
  async function decide(choice: "approve_once" | "reject") {
    if (!pending(request, Date.now()) || busy) return;
    setBusy(true);
    if (!(await act(choice, id))) setBusy(false);
  }
  return (
    <section aria-label="Approval" className="agent-card review">
      <div className="agent-row">
        <ShieldCheck className="review-icon" size={17} />
        <strong>
          <bdi>{name}</bdi> wants your approval <small>· {review.agentId.slice(0, 8)}</small>
        </strong>
        <time className="subtle ml-auto">Expires at {at(expiresAt)}</time>
      </div>
      <p className="mt-3">
        {operation[review.operation]} to <bdi>{URL.parse(review.destination)?.origin}</bdi>
      </p>
      <bdi className="block font-mono mt-1">{review.destination}</bdi>
      {review.actionLabel && (
        <p className="subtle mt-1">
          Page label · <bdi>{review.actionLabel}</bdi>
        </p>
      )}
      <p className="subtle mt-3">Page text</p>
      <div className="review-detail" dir="auto">
        {text}
      </div>
      {digest && (
        <details className="subtle mb-2">
          <summary>Review fingerprint</summary>
          <code>{digest}</code>
        </details>
      )}
      <div className="agent-row justify-end">
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => decide("reject")}
        >
          Reject
        </button>
        <button
          type="button"
          className="primary"
          disabled={!armed || busy}
          {...guard}
          onClick={() => decide("approve_once")}
        >
          Approve once
        </button>
      </div>
    </section>
  );
}

function Timeline({ card }: { card: Card }) {
  const [events, set] = useState<ServiceEvent[]>([]);
  const { id, revision } = card;
  useEffect(() => {
    let active = true;
    if (revision)
      void window.pool.timeline(id).then((rows) => {
        if (active) set(rows);
      });
    return () => {
      active = false;
    };
  }, [id, revision]);
  return (
    <ol aria-label="Task activity">
      {events.map((e, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the log is append-only and timestamps can coincide.
        <li className="agent-row" key={`${e.at}-${i}`}>
          <time className="subtle">{at(e.at)}</time>
          <bdi>{activity(e)}</bdi>
        </li>
      ))}
    </ol>
  );
}

function LiveView({ tabId }: { tabId: string }) {
  const image = useRef<HTMLImageElement>(null);
  const [status, setStatus] = useState("Connecting…");
  const watching = status === "Connecting…" || status === "Live";
  useEffect(() => {
    if (!watching) return;
    return window.pool.preview(tabId, (frame) => {
      if (!image.current) return;
      if (typeof frame === "string") {
        image.current.removeAttribute("src");
        setStatus(frame === "paused" ? "Preview paused" : "Preview unavailable");
      } else {
        image.current.src = `data:image/jpeg;base64,${frame.base64}`;
      }
    });
  }, [tabId, watching]);
  return (
    <section aria-label="Page preview" className="mt-3">
      <div className="agent-row mb-2">
        <span role="status">{status}</span>
        {!watching && (
          <button type="button" className="secondary" onClick={() => setStatus("Connecting…")}>
            {status === "Preview paused" ? "Resume preview" : "Try again"}
          </button>
        )}
      </div>
      <div className="aspect-video rounded-lg overflow-hidden bg-[var(--field)]">
        <img
          ref={image}
          alt="Live view of the agent’s tab"
          draggable={false}
          hidden={status !== "Live"}
          className="size-full object-contain"
          onLoad={() => setStatus("Live")}
        />
      </div>
    </section>
  );
}

function Task({
  card,
  data,
  act,
  now,
  selected,
  select,
}: {
  card: Card;
  data: Centre;
  act: Act;
  now: number;
  selected: string;
  select: (tabId: string) => void;
}) {
  const { id, state, live, last } = card;
  const tabs = card.tabs.length;
  const [open, setOpen] = useState(false);
  const site = data.approvals.find((a) => a.review.taskId === id)?.review.destination;
  const stopped = ["Failed", "Finished"].includes(group(state));
  return (
    <section className="agent-card" data-task={id}>
      <div className="agent-row">
        <strong>
          <bdi>{agentName(data, card.agent.id)}</bdi>
        </strong>
        <span className="agent-status" data-group={group(state)}>
          {labels[state]}
        </span>
        <small className="ml-auto">Task {id.slice(0, 8)}</small>
      </div>
      <p className="subtle mt-1">
        {live && tabs ? (
          <>
            <bdi>{card.currentOrigin ?? "Site unavailable"}</bdi> ·{" "}
          </>
        ) : null}
        {site && (
          <>
            Destination · <bdi>{URL.parse(site)?.host}</bdi> ·{" "}
          </>
        )}
        {tabs} {tabs === 1 ? "tab" : "tabs"} · {elapsed(card, now)}
      </p>
      {last && (
        <p className="mt-3">
          <bdi>{activity(last)}</bdi>
        </p>
      )}
      {state === "outcome_unknown" && (
        <p className="warning">
          Pool could not confirm whether this went through. Check the site before retrying.
        </p>
      )}
      {!live && !stopped && <p>This task was interrupted and hasn’t resumed.</p>}
      {!!tabs && (
        <div className="agent-row mt-3">
          {card.tabs.map((tabId, i) => (
            <button
              key={tabId}
              type="button"
              className="secondary"
              aria-expanded={selected === tabId}
              onClick={() => select(selected === tabId ? "" : tabId)}
            >
              {selected === tabId ? "Close preview" : `Watch tab ${i + 1}`}
            </button>
          ))}
        </div>
      )}
      {card.tabs.includes(selected) && <LiveView key={selected} tabId={selected} />}
      <div className="agent-row mt-3">
        <button
          type="button"
          className="link mr-auto"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? "Hide activity" : "View activity"}
        </button>
        {live && (
          <button
            type="button"
            className="secondary"
            onClick={() => act(state === "paused" ? "resume" : "pause", id)}
          >
            {state === "paused" ? "Resume" : "Pause"}
          </button>
        )}
        {!stopped && (
          <button type="button" className="secondary warning" onClick={() => act("stop", id)}>
            Stop
          </button>
        )}
      </div>
      {open && <Timeline card={card} />}
    </section>
  );
}

function Grants({ data, act }: { data: Centre; act: Act }) {
  const [creating, create] = useState(false);
  const [kind, choose] = useState<"identity" | "upload">("upload");
  const [busy, setBusy] = useState(false);
  return (
    <>
      <div className="agent-row mt-8">
        <h2>Grants</h2>
        {!creating && (
          <button
            type="button"
            className="secondary agent-row ml-auto"
            onClick={() => create(true)}
          >
            <Plus size={14} /> New grant
          </button>
        )}
      </div>
      <p className="subtle mt-1 mb-3">What agents may do without asking you first.</p>
      {creating && (
        <form
          className="agent-card grid gap-3"
          onSubmit={async (e) => {
            e.preventDefault();
            const fields = new FormData(e.currentTarget);
            setBusy(true);
            if (
              await act(
                "grant",
                String(fields.get("agent")),
                kind,
                String(fields.get("resource")),
                fields.has("reuse"),
              )
            )
              create(false);
            setBusy(false);
          }}
        >
          <label>
            Agent
            <select className="block w-full mt-1" name="agent" required>
              <option value="">Choose an agent</option>
              {data.agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name ?? "Agent"} · {a.id.slice(0, 8)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Allow
            <select
              className="block w-full mt-1"
              value={kind}
              onChange={(e) => choose(e.target.value === "identity" ? "identity" : "upload")}
            >
              <option value="upload">Upload a file</option>
              <option value="identity">Use an identity</option>
            </select>
          </label>
          <label>
            {kind === "identity" ? "Identity ID" : "File path"}
            <input
              key={kind}
              className="field block w-full mt-1"
              required
              maxLength={256}
              name="resource"
              pattern=".*\S.*"
            />
          </label>
          <label>
            <input type="checkbox" name="reuse" /> Allow more than one use
          </label>
          <div className="agent-row">
            <span className="subtle mr-auto">Expires in one hour</span>
            <button type="button" className="secondary" onClick={() => create(false)}>
              Cancel
            </button>
            <button type="submit" className="primary" disabled={busy}>
              Create grant
            </button>
          </div>
        </form>
      )}
      {!data.grants.length && !creating && <p>No active grants.</p>}
      {data.grants.map((g) => (
        <div className="row" key={g.id}>
          <div>
            <strong>
              <bdi>{agentName(data, g.agentId)}</bdi>
            </strong>{" "}
            <small>· {g.agentId.slice(0, 8)}</small> · {grants[g.operation]} ·{" "}
            <bdi>{g.resources.join(", ")}</bdi>
            <p className="subtle">
              {g.reusable ? "Reusable" : "Once"} · Expires {new Date(g.expiresAt).toLocaleString()}
            </p>
          </div>
          <button type="button" onClick={() => act("revoke", g.id)}>
            Revoke
          </button>
        </div>
      ))}
    </>
  );
}

export function Agents({ state }: { state: AgentState }) {
  const { status, centre: data } = state;
  const arming = useArming(data?.approvals.map((a) => a.id).join(","));
  const [filter, setFilter] = useState("All tasks");
  const [selected, select] = useState("");
  const [now, setNow] = useState(Date.now);
  const live = data?.cards.some((card) => card.live);
  const [error, setError] = useState(false);
  useEffect(() => {
    void window.pool.agent("refresh");
  }, []);
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  async function act(...args: AgentAction) {
    setError(false);
    const ok = await window.pool.agent(...args);
    if (!ok && !["approve_once", "reject"].includes(args[0])) setError(true);
    return ok;
  }
  const cards = data?.cards.filter((t) => filter === "All tasks" || group(t.state) === filter);
  return (
    <article className="agents">
      <div className="agent-row agent-heading">
        <h1 className="mr-auto">Agents</h1>
        {status === "connected" && !!data?.agents.length && (
          <button
            type="button"
            className="secondary warning agent-row"
            title="Command or Control + Option or Alt + Shift + ."
            onClick={() => run("stopAgents")}
          >
            <CircleStop size={16} /> Stop all agents <kbd>⌘⌥⇧.</kbd>
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="warning">
          Pool couldn’t make that change. Check the task and try again.
        </p>
      )}
      {status === "starting" && <p role="status">Connecting to the agent service…</p>}
      {status === "external" && (
        <>
          <p>
            Agents are running without a control centre. Restarting will stop all their tasks so you
            can manage new ones here.
          </p>
          <button className="secondary warning mt-4" type="button" onClick={() => act("replace")}>
            Stop all tasks and restart service
          </button>
        </>
      )}
      {status === "disconnected" && (
        <>
          <p role="alert">Agent service disconnected. Restarting won’t resume interrupted tasks.</p>
          <button className="primary mt-4" type="button" onClick={() => act("restart")}>
            Restart service
          </button>
        </>
      )}
      {status === "connected" &&
        data &&
        (!data.agents.length ? (
          <>
            <p>No agents connected yet.</p>
            <p className="subtle">
              Run <code>pool setup</code> in your terminal to connect one.
            </p>
          </>
        ) : (
          <>
            {!!data.approvals.length && <h2>Waiting on you</h2>}
            {data.approvals.map((a) => (
              <Review
                key={a.id}
                arming={arming}
                request={a}
                name={agentName(data, a.review.agentId)}
                act={act}
              />
            ))}
            <div className="agent-row mb-3 mt-6">
              <h2 className="mr-auto">Tasks</h2>
              <select
                aria-label="Filter tasks"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              >
                {[
                  "All tasks",
                  "Running",
                  "Waiting on you",
                  "Paused",
                  "Recovering",
                  "Finished",
                  "Failed",
                ].map((f) => (
                  <option key={f}>{f}</option>
                ))}
              </select>
            </div>
            {!cards?.length && (
              <p className="subtle">
                {data.cards.length ? "No tasks match this filter." : "No tasks yet."}
              </p>
            )}
            {cards?.map((card) => (
              <Task
                key={card.id}
                card={card}
                data={data}
                act={act}
                now={now}
                selected={selected}
                select={select}
              />
            ))}
            <Grants data={data} act={act} />
            {!!data.changes.length && (
              <details className="agent-card mt-6">
                <summary>Recent connections and grants</summary>
                <ol aria-label="Agent activity">
                  {data.changes.map((e) => (
                    <li
                      className="agent-row"
                      key={
                        e.type === "connection"
                          ? `${e.connectionId}-${e.operation}`
                          : `${e.grantId}-${e.operation}`
                      }
                    >
                      <time className="subtle">{at(e.at)}</time>
                      <bdi>{agentName(data, e.agentId)}</bdi>
                      {activity(e)}
                    </li>
                  ))}
                </ol>
              </details>
            )}
          </>
        ))}
    </article>
  );
}
