import {
  type Action,
  canvasHint,
  description,
  type Operation,
  operations,
} from "@browzer/protocol";

const names = (Object.keys(operations) as Operation[]).filter(
  (n) => operations[n].role !== "human",
);
export const catalog = names.map((name) => ({ name, description: description(name) }));

// Only the JSON Schema keywords used by these strict object inputs.
type Schema = {
  type?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  anyOf?: Schema[];
  enum?: string[];
  const?: string;
  minimum?: number;
  minLength?: number;
  maxLength?: number;
  maxItems?: number;
  format?: string;
};

const schema = (name: Operation) => operations[name].input.toJSONSchema({ io: "input" }) as Schema;
const choices = (s: Schema) => s.enum ?? (s.const ? [s.const] : []);
const kinds = (s: Schema) => choices(s.properties?.kind ?? {});
const actions = schema("action_run").properties?.action?.anyOf ?? [];
export const actionKinds = [...new Set(actions.flatMap(kinds))];

function sample(s: Schema, values: Record<string, string | number>) {
  const data: Record<string, unknown> = {};
  for (const key of s.required ?? []) {
    const field = s.properties?.[key] ?? {};
    if (field.anyOf) {
      const branch =
        field.anyOf.find((b) => kinds(b).includes(String(values.kind))) ?? field.anyOf[0];
      if (branch) data[key] = sample(branch, values);
    } else if (field.format === "uri") data[key] = "https://example.com";
    else if (field.format === "uuid") data[key] = "00000000-0000-4000-8000-000000000000";
    else data[key] = values[key] ?? choices(field)[0] ?? field.minimum ?? key;
  }
  return data;
}

export function example(
  name: Operation,
  kind?: string,
  sessionId = "SESSION",
  { tabId = "TAB", generation = 0, approvalId = "approvalId", tableRef = "" } = {},
) {
  const values = { sessionId: sessionId || "SESSION", tabId, generation, approvalId, x: 0, y: 600 };
  const input = sample(schema(name), kind ? { ...values, kind } : values);
  if (tableRef) Object.assign(input.action as Action, { ref: tableRef });
  if (name === "approval_status")
    input.waitMs = operations.approval_status.input.shape.waitMs.unwrap().maxValue;
  return callCommand(name, sessionId, input);
}

export function callCommand(name: Operation, sessionId: string, input: object) {
  const session =
    !sessionId || name === "session_create" || name === "status" ? "" : ` --session ${sessionId}`;
  return `browzer${session} call ${name} '${JSON.stringify(input).replaceAll("'", "\\u0027")}'`;
}

export const examples = [
  example("tab_create"),
  ...(["goto", "text", "snapshot", "click", "fill"] satisfies Action["kind"][]).map((kind) =>
    example("action_run", kind),
  ),
  example("approval_status"),
  example("tab_list"),
  "browzer session close SESSION",
];

const pages = {
  goto: ["<address>", "Open an HTTP or HTTPS address and show the page."],
  snapshot: ["", "Show the page with fresh refs. This replaces all earlier refs."],
  text: ["", "Read visible page text without replacing refs."],
  wait: [
    '<ms> | wait --text "<text>"',
    "Wait 0–30000 ms or up to 5 seconds for a case-sensitive match in visible text. A text wait returns met: false on timeout. Waiting does not refresh refs.",
  ],
  screenshot: [
    "<file.png> [<ref>]",
    "See entered values and visual state that snapshots omit. Saving a PNG replaces an existing file.",
  ],
  click: [
    "<ref> [<x> <y>]",
    "Click a control and show the page. Only canvas clicks accept x and y in CSS pixels from the padding box’s top-left.",
  ],
  fill: [
    "<ref> <value>",
    'Set a field and show the page. Snapshots mark nonempty text fields as "filled" and omit entered values.',
  ],
  select: ["<ref> <value>", "Choose an option by label or value and show the page."],
  submit: ["<ref>", "Submit a form using a field or submit button and show the page."],
  scroll: [
    "[<ref>] <pixels>",
    "Scroll the page or an element and show the page. Use whole CSS pixels, positive for down and negative for up.",
  ],
  downloads: ["", "List downloads. Check again while in_progress. Completed files have an ID."],
  export: ["<download-id>", "Save a completed download and print its path, name and bytes."],
} as const;
export type PageCommand = keyof typeof pages;
export function isPageCommand(name?: string): name is PageCommand {
  return !!name && Object.hasOwn(pages, name);
}

const changes =
  "With --since <snapshot-id>, unchanged lines may be omitted. Use the fresh refs shown, or run snapshot for the full page.";

export function pageHelp(kind: PageCommand) {
  const [args, description] = pages[kind];
  return [
    `browzer --session SESSION [--tab TAB] ${kind} ${args}`.trimEnd(),
    `${description} Use --tab to switch the current tab.`,
    !["text", "wait", "screenshot", "downloads", "export"].includes(kind) && changes,
    !["text", "wait", "snapshot", "downloads"].includes(kind) && reviewHelp,
    (kind === "click" || kind === "submit") && verifyHint,
  ]
    .filter(Boolean)
    .join("\n");
}

const reviewHelp =
  "Short actions wait up to 30 seconds for owner review. Use --no-wait to return immediately.";

export const quickStart = `browzer session start --url https://example.com/reports "Save the report"
browzer --session SESSION click DOWNLOAD_REF
browzer --session SESSION downloads
browzer --session SESSION export DOWNLOAD_ID
browzer --session SESSION call task_complete '{"taskId":"TASK","result":"Report saved"}'

Use the returned session and task IDs, fresh refs and the completed download’s ID. Verify success before task_complete (result up to ${operations.task_complete.input.shape.result.unwrap().maxLength} characters).
browzer --session SESSION [--tab TAB] ${Object.entries(pages)
  .map(([name, [args]]) => (args ? `${name} ${args}` : name))
  .join(" | ")}
${reviewHelp}
Run browzer help <command> for arguments.
${changes}`;

function fields(s: Schema, prefix = ""): string[] {
  return Object.entries(s.properties ?? {}).flatMap(([key, field]) => {
    const required = s.required?.includes(key) ? "required" : "optional";
    const options = choices(field).join(" | ");
    const { minLength: min, maxLength: max, maxItems } = field;
    let limit = "";
    if (min && max) limit = ` ${min}–${max} characters`;
    else if (max) limit = ` at most ${max} characters`;
    else if (min) limit = ` at least ${min} character`;
    else if (maxItems) limit = ` at most ${maxItems} items`;
    return [
      `${prefix}${key}: ${field.type ?? "object"} (${required})${limit}${options && ` = ${options}`}`,
      ...fields(field, `${prefix}${key}.`),
      ...(field.anyOf ?? []).map((b) => `  ${fields(b).join(", ")}`),
    ];
  });
}

export const pauseHint =
  "CLI disconnects pause the session between commands, and the next --session action tries to resume it, but only the owner can lift an owner pause.";

export const verifyHint =
  "The page may still be updating, so use wait with the expected text or take a fresh snapshot to confirm the outcome before repeating a click or submit.";

function guidance(name: Operation, kind?: string) {
  if (name === "session_status") return [pauseHint];
  if (name !== "action_run") return [];
  const tips = [];
  if (!kind || kind === "table")
    tips.push(
      "Without ref, table lists tables and their refs, and with ref it returns columns and rows.",
    );
  if (!kind || kind === "snapshot")
    tips.push("After a truncated snapshot, since returns a full snapshot with the same cap.");
  if (!kind || kind === "click") tips.push(canvasHint);
  if (!kind || kind === "scroll")
    tips.push("Scroll in CSS pixels. Positive x goes right, positive y down. Negatives reverse.");
  if (!kind || kind === "select")
    tips.push("For select, value accepts the option label or its value attribute.");
  if (!kind || ["click", "fill", "select", "submit"].includes(kind))
    tips.push(
      'Click, fill, select and submit return null on success. Add "observe":"snapshot" beside action to get the page immediately afterward.',
    );
  if (!kind || kind === "fill")
    tips.push(
      "Snapshots omit entered values, so check visible page feedback and, after submitting, look for fields marked invalid.",
      "An invalid marker can appear immediately after a fill, so observe the page after filling and fix the field before clicking Submit or Pay.",
    );
  if (!kind || kind === "click" || kind === "submit")
    tips.push(
      verifyHint,
      "If nothing changes after a submit, take a snapshot and look for fields marked invalid before repeating the action or asking again.",
    );
  return tips;
}

export function operationHelp(name: Operation, json: boolean, kind?: string) {
  const input = schema(name);
  if (kind) {
    const action = input.properties?.action;
    if (!action?.anyOf || !actionKinds.includes(kind)) return;
    action.anyOf = action.anyOf.filter((b) => kinds(b).includes(kind));
    for (const b of action.anyOf)
      if (b.properties) b.properties.kind = { type: "string", const: kind };
  }
  if (json) return JSON.stringify(input);
  return [
    `${name}  ${description(name).split(/(?<=\.) /)[0]}`,
    ...fields(input),
    ...guidance(name, kind),
    name === "session_create"
      ? 'Use browzer session start "<objective>" to save the resume token for later --session commands.'
      : example(name, kind),
    ...(kind === "table" ? [example(name, kind, "SESSION", { tableRef: "REF" })] : []),
  ].join("\n");
}

function distance(a: string, b: string) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (const char of a.slice(0, 64)) {
    const next = [Number(row[0]) + 1];
    for (const [i, cost] of row.slice(0, -1).entries()) {
      const edit = cost + Number(char !== b[i]);
      next.push(Math.min(edit, Number(next[i]) + 1, Number(row[i + 1]) + 1));
    }
    row = next;
  }
  return Number(row[b.length]);
}

export function suggest(name: string) {
  const aliases = new Map([
    ["navigate", "goto"],
    ["tab_navigate", "goto"],
    ["tab_goto", "goto"],
    ["read", "text"],
  ]);
  const kind = aliases.get(name) ?? name;
  const best = actionKinds.includes(kind)
    ? `action_run ${kind}`
    : names
        .toSorted((a, b) => distance(name, a) - distance(name, b))
        .slice(0, 2)
        .join(" or browzer help ");
  return `Unknown operation. Try browzer help ${best}. List all with browzer operations.`;
}
