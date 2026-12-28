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
