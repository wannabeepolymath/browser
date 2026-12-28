import { ipcRenderer } from "electron";
import { loginFields } from "./login-fields";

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
      if (event.isTrusted && field instanceof HTMLInputElement && field.type === "password")
        edited.set(field, field.value);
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
      const pair = fieldsFor(form, "capture", event.submitter);
      if (!pair) return;
      const { username, password, destination } = pair;
      edited.delete(password);
      ipcRenderer.send("login", {
        username: username.value,
        password: password.value,
        destination,
      });
    },
    true,
  );
  function fieldsFor(form: HTMLFormElement, mode: "fill" | "capture", button?: HTMLElement | null) {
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
    const username = inputs[pair.username];
    const password = inputs[pair.password];
    if (username && password) return { username, password, destination };
  }

  function eligible(form: HTMLFormElement) {
    const pair = fieldsFor(form, "fill");
    if (!pair) return;
    for (const button of form.elements) {
      if (
        (button instanceof HTMLButtonElement || button instanceof HTMLInputElement) &&
        (button.type === "submit" || button.type === "image") &&
        !fieldsFor(form, "fill", button)
      )
        return;
    }
    return pair;
  }
  let selection:
    | {
        token: string;
        form: HTMLFormElement;
        username: HTMLInputElement;
        password: HTMLInputElement;
      }
    | undefined;
  ipcRenderer.on("fill-probe", (_, reply) => {
    selection = undefined;
    for (const form of document.forms) {
      const pair = eligible(form);
      if (!pair) continue;
      selection = { token: crypto.randomUUID(), form, ...pair };
      break;
    }
    ipcRenderer.send(reply, selection?.token ?? "none");
  });
  ipcRenderer.on("fill-release", (_, reply, token, login) => {
    const chosen = selection;
    selection = undefined;
    if (!chosen || token !== chosen.token) return ipcRenderer.send(reply, "stale");
    const { form, username, password } = chosen;
    const current = eligible(form);
    if (
      ![form, username, password].every((el) => el.isConnected && el.ownerDocument === document) ||
      current?.username !== username ||
      current.password !== password
    )
      return ipcRenderer.send(reply, "stale");
    // Both values are in place before any page event handler runs.
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (!set) return ipcRenderer.send(reply, "stale");
    edited.delete(password);
    set.call(username, login.username);
    set.call(password, login.password);
    for (const field of [username, password]) {
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.dispatchEvent(new Event("change", { bubbles: true }));
    }
    password.focus({ preventScroll: true });
    ipcRenderer.send(reply, "filled");
  });
}
