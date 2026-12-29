import { type Action, description, type Operation, operations } from "@browzer/protocol";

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
  tabId = "TAB",
  generation = 0,
) {
  const input = sample(schema(name), { sessionId, tabId, generation, ...(kind && { kind }) });
  if (name === "approval_status")
    input.waitMs = operations.approval_status.input.shape.waitMs.unwrap().maxValue;
  const session = name === "session_create" || name === "status" ? "" : ` --session ${sessionId}`;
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

function fields(s: Schema, prefix = ""): string[] {
  return Object.entries(s.properties ?? {}).flatMap(([key, field]) => {
    const required = s.required?.includes(key) ? "required" : "optional";
    const options = choices(field).join(" | ");
    return [
      `${prefix}${key}: ${field.type ?? "object"} (${required})${options && ` = ${options}`}`,
      ...fields(field, `${prefix}${key}.`),
      ...(field.anyOf ?? []).map((b) => `  ${fields(b).join(", ")}`),
    ];
  });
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
    example(name, kind),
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
