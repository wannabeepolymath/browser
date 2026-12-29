export function vaultOrigin(page: string) {
  const url = URL.parse(page);
  return url?.protocol === "https:" && !url.username && !url.password ? url.origin : undefined;
}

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

export const isCode = (field: { autocomplete: string }) =>
  field.autocomplete.toLowerCase().split(/\s+/).includes("one-time-code");

export function loginFields(
  pageUrl: string,
  form: Form,
  mode: "capture" | "fill" | "generate" | "code",
) {
  if (
    form.method.toLowerCase() !== "post" ||
    (form.target && form.target.toLowerCase() !== "_self")
  )
    return;
  if (!submissionOrigin(pageUrl, form.action, form.formAction)) return;

  if (mode === "code") {
    const password = form.fields.findIndex(isCode);
    const field = form.fields[password];
    if (
      field?.visible &&
      field.editable &&
      ["text", "tel", "number", "password"].includes(field.type) &&
      form.fields.filter(isCode).length === 1
    )
      return { password };
    return;
  }
  if (mode === "generate") {
    const candidates: number[] = [];
    const names: number[] = [];
    const preferred: number[] = [];
    let explicit = false;
    for (const [i, field] of form.fields.entries()) {
      const tokens = field.autocomplete.toLowerCase().split(/\s+/);
      if (tokens.includes("one-time-code")) continue;
      if (field.type === "password") {
        if (tokens.includes("current-password")) continue;
        if (!field.visible || !field.editable) return;
        if (tokens.includes("new-password")) {
          // An unmarked old password may precede the explicitly marked new one.
          if (!explicit) candidates.length = 0;
          explicit = true;
        }
        candidates.push(i);
      } else if (field.visible && (field.type === "text" || field.type === "email")) {
        names.push(i);
        if (field.type === "email" || tokens.includes("username")) preferred.push(i);
      }
    }
    const [password, confirm] = candidates;
    if (password === undefined || candidates.length > 2 || (!explicit && confirm === undefined))
      return;
    const users = preferred.length ? preferred : names;
    const username = users.length === 1 ? users[0] : undefined;
    return { username, password, confirm };
  }

  let username: number | undefined;
  let password: number | undefined;
  for (const [index, field] of form.fields.entries()) {
    if (isCode(field)) continue;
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
