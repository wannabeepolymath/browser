// @ts-expect-error Only the package root has declarations. Keep the parser out of the preload.
import readerable from "@mozilla/readability/Readability-readerable";
import { ipcRenderer } from "electron";
import { isCode, loginFields } from "./login-fields";
import { limit, minimum } from "./strong-password";

if (process.isMainFrame)
  ipcRenderer.on("readerable", (_, reply) => {
    requestIdleCallback(() => ipcRenderer.send(reply, readerable(document)), { timeout: 700 });
  });

// Capture before page handlers. The isolated preload exposes nothing to the page.
function clicked(event: MouseEvent) {
  if (!event.isTrusted || event.button > 1) return;
  const link = event
    .composedPath()
    .find((node) => node instanceof HTMLAnchorElement || node instanceof HTMLAreaElement);
  ipcRenderer.send("page-click", link?.href ?? "");
  // The default link action follows dispatch. Expire before timers registered by handlers.
  setTimeout(() => ipcRenderer.send("page-click"), 0);
}
window.addEventListener("click", clicked, true);
window.addEventListener("auxclick", clicked, true);

if (
  process.isMainFrame &&
  process.argv.includes("--browzer-owner") &&
  location.protocol === "https:"
) {
  const edited = new WeakMap<HTMLInputElement, string>();
  let intent: HTMLFormElement | null = null;
  function arm(form: HTMLFormElement | null) {
    intent = form;
    setTimeout(() => {
      intent = null;
    }, 0);
  }
  window.addEventListener(
    "input",
    (event) => {
      const field = event.target;
      if (event.isTrusted && field instanceof HTMLInputElement && field.type === "password") {
        if (field === generated?.password || field === generated?.confirm) generated = undefined;
        edited.set(field, field.value);
      }
    },
    true,
  );
  window.addEventListener(
    "click",
    (event) => {
      if (!event.isTrusted || event.button !== 0) return;
      const button = event.target instanceof Element && event.target.closest("button,input");
      if (
        (button instanceof HTMLButtonElement || button instanceof HTMLInputElement) &&
        (button.type === "submit" || button.type === "image")
      )
        arm(button.form);
    },
    true,
  );
  window.addEventListener(
    "keydown",
    (event) => {
      if (
        event.isTrusted &&
        event.key === "Enter" &&
        !event.isComposing &&
        !event.repeat &&
        event.target instanceof HTMLInputElement
      )
        arm(event.target.form);
    },
    true,
  );
  // requestSubmit() also fires a trusted submit event. Require the owner's gesture as well.
  window.addEventListener(
    "submit",
    (event) => {
      const form = event.target;
      if (!event.isTrusted || !(form instanceof HTMLFormElement) || form !== intent) return;
      intent = null;
      const saved = generated?.form === form ? generated : undefined;
      const pair = fieldsFor(form, saved ? "generate" : "capture", event.submitter);
      if (!pair?.username) return;
      const { username, password, destination } = pair;
      if (saved) {
        if (!same(saved, pair) || password.value !== saved.value) return;
        if (pair.confirm && pair.confirm.value !== saved.value) return;
        generated = undefined;
      }
      edited.delete(password);
      ipcRenderer.send("login", {
        username: username.value,
        password: password.value,
        destination,
      });
    },
    true,
  );
  type Mode = Parameters<typeof loginFields>[2];
  function fieldsFor(form: HTMLFormElement, mode: Mode, button?: HTMLElement | null) {
    const controls = Array.from(form.elements);
    const inputs = controls.filter((e) => e instanceof HTMLInputElement);
    const fields = inputs.map((field) => ({
      type: field.type,
      autocomplete: field.autocomplete,
      visible:
        field.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
        field.offsetWidth > 0 &&
        field.offsetHeight > 0,
      editable: !field.matches(":disabled") && !field.readOnly,
      ownerEdited: edited.get(field) === field.value,
    }));
    const method = button?.getAttribute("formmethod") ?? form.method;
    const target =
      button?.getAttribute("formtarget") ??
      form.getAttribute("target") ??
      document.querySelector("base[target]")?.getAttribute("target") ??
      "";
    const action = form.action;
    if (typeof action !== "string" || typeof method !== "string") return;
    const destination =
      (button instanceof HTMLButtonElement || button instanceof HTMLInputElement) &&
      button.hasAttribute("formaction")
        ? button.formAction
        : action;
    const pair = loginFields(
      location.href,
      { method, target, action, formAction: destination, fields },
      mode,
    );
    if (!pair) return;
    const username = pair.username === undefined ? undefined : inputs[pair.username];
    const password = inputs[pair.password];
    const confirm = pair.confirm === undefined ? undefined : inputs[pair.confirm];
    if (password) return { username, password, confirm, destination, form };
  }

  function eligible(form: HTMLFormElement, mode: "generate" | "fill" | "code" = "fill") {
    const pair = fieldsFor(form, mode);
    if (!pair) return;
    for (const button of form.elements) {
      if (
        (button instanceof HTMLButtonElement || button instanceof HTMLInputElement) &&
        (button.type === "submit" || button.type === "image") &&
        !fieldsFor(form, mode, button)
      )
        return;
    }
    return pair;
  }
  type Pair = NonNullable<ReturnType<typeof eligible>>;
  let generated: (Pair & { value: string }) | undefined;
  let selection: (Pair & { token: string; length?: number; otp?: boolean }) | undefined;
  function same(a: Pair, b: Pair) {
    return a.username === b.username && a.password === b.password && a.confirm === b.confirm;
  }
  function focusedCode() {
    const el = document.activeElement;
    if (!(el instanceof HTMLInputElement) || !isCode(el)) return;
    const pair = el.form && eligible(el.form, "code");
    return pair && pair.password === el ? { ...pair, otp: true } : null;
  }
  function focused() {
    const el = document.activeElement;
    if (!(el instanceof HTMLInputElement) || !el.form) return;
    const pair = eligible(el.form, "generate");
    if (!pair || ![pair.password, pair.confirm, pair.username].includes(el)) return;
    const length = Math.min(limit(pair.password), pair.confirm ? limit(pair.confirm) : 20);
    if (length >= minimum) return { ...pair, length };
  }
  function announce() {
    ipcRenderer.send("can-generate", !!focused());
  }
  window.addEventListener("focusin", announce, true);
  window.addEventListener("focusout", () => queueMicrotask(announce), true);
  function forget() {
    generated = selection = undefined;
  }
  window.addEventListener("pagehide", forget);
  ipcRenderer.on("forget-generation", forget);
  ipcRenderer.on("fill-probe", (_, reply) => {
    const otp = focusedCode();
    const target = otp ?? focused();
    selection = undefined;
    for (const form of document.forms) {
      if (otp === null) break;
      const pair = target ?? eligible(form);
      if (!pair) continue;
      selection = { token: crypto.randomUUID(), ...pair };
      break;
    }
    ipcRenderer.send(reply, {
      token: selection?.token,
      length: selection?.length,
      otp: selection?.otp,
    });
  });
  ipcRenderer.on("fill-release", (_, reply, token, login) => {
    const chosen = selection;
    selection = undefined;
    if (!chosen || token !== chosen.token) return ipcRenderer.send(reply, "stale");
    const { form, username, password, confirm, length } = chosen;
    const current: (Pair & { length?: number }) | undefined = chosen.otp
      ? (focusedCode() ?? undefined)
      : length
        ? focused()
        : eligible(form);
    if (
      (chosen.otp && password.maxLength >= 0 && password.maxLength < login.password.length) ||
      !form.isConnected ||
      form.ownerDocument !== document ||
      !current ||
      !same(chosen, current) ||
      current.form !== form ||
      current.length !== length
    )
      return ipcRenderer.send(reply, "stale");
    // Both values are in place before any page event handler runs.
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (!set) return ipcRenderer.send(reply, "stale");
    edited.delete(password);
    if (length) {
      generated = { ...chosen, value: login.password };
      if (confirm) set.call(confirm, login.password);
    } else if (username) set.call(username, login.username);
    set.call(password, login.password);
    for (const field of length ? [password, confirm] : [username, password]) {
      if (!field) continue;
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.dispatchEvent(new Event("change", { bubbles: true }));
    }
    password.focus({ preventScroll: true });
    ipcRenderer.send(reply, "filled");
  });
}
