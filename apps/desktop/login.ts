import { vaultOrigin } from "./vault";

type Context = {
  privateMode: boolean;
  kind: "owner" | "agent" | "takeover";
  isMainFrame: boolean;
  pageUrl: string;
  frameOrigin: string;
  destination?: string;
};

function submissionOrigin(pageUrl: string, ...destinations: (string | undefined)[]) {
  const origin = vaultOrigin(pageUrl);
  if (!origin) return;
  for (const destination of destinations) {
    if (destination === undefined) continue;
    const url = URL.parse(destination, pageUrl);
    if (!url || vaultOrigin(url.href) !== origin) return;
  }
  return origin;
}

export function loginOrigin(context: Context) {
  if (context.privateMode || context.kind !== "owner" || !context.isMainFrame) return;
  const origin = submissionOrigin(context.pageUrl, context.destination);
  if (origin === context.frameOrigin) return origin;
}

type Form = {
  method: string;
  target: string;
  action: string;
  formAction?: string;
  fields: readonly {
    type: string;
    autocomplete: string;
    visible: boolean;
    editable: boolean;
    ownerEdited: boolean;
  }[];
};

export function loginFields(pageUrl: string, form: Form, mode: "capture" | "fill") {
  if (
    form.method.toLowerCase() !== "post" ||
    (form.target && form.target.toLowerCase() !== "_self")
  )
    return;
  if (!submissionOrigin(pageUrl, form.action, form.formAction)) return;

  let username: number | undefined;
  let password: number | undefined;
  for (const [index, field] of form.fields.entries()) {
    if (field.type === "password") {
      if (password !== undefined || !field.visible || !field.editable) return;
      if (field.autocomplete.toLowerCase().split(/\s+/).includes("new-password")) return;
      if (mode === "capture" && !field.ownerEdited) return;
      password = index;
    } else if (
      password === undefined &&
      field.visible &&
      field.editable &&
      (field.type === "email" || field.type === "text")
    ) {
      if (username !== undefined) return;
      username = index;
    }
  }
  if (username !== undefined && password !== undefined) return { username, password };
}

type Tab = { windowId: number; tabId: string };
type Binding = Tab & { origin: string; generation: number };
const tabKey = ({ windowId, tabId }: Tab) => `${windowId}:${tabId}`;

export function pendingLogins<T>(now: () => number) {
  const pending = new Map<
    string,
    { id: string; origin: string; generation: number; expires: number; value: T }
  >();
  return {
    put(binding: Binding, value: T) {
      const id = crypto.randomUUID();
      const { origin, generation } = binding;
      pending.set(tabKey(binding), { id, origin, generation, expires: now() + 30_000, value });
      return id;
    },
    take(id: string, binding: Binding) {
      const key = tabKey(binding);
      const item = pending.get(key);
      if (
        !item ||
        item.id !== id ||
        item.origin !== binding.origin ||
        item.generation !== binding.generation
      )
        return;
      pending.delete(key);
      return now() < item.expires ? item.value : undefined;
    },
    discard(tab: Tab) {
      pending.delete(tabKey(tab));
    },
  };
}
