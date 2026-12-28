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
  process.argv.includes("--pool-owner") &&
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
      const button = event.submitter;
      const inputs = Array.from(form.elements).filter((e) => e instanceof HTMLInputElement);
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
      const destination =
        (button instanceof HTMLButtonElement || button instanceof HTMLInputElement) &&
        button.hasAttribute("formaction")
          ? button.formAction
          : action;
      const pair = loginFields(
        location.href,
        { method, target, action, formAction: destination, fields },
        "capture",
      );
      if (!pair) return;
      const username = inputs[pair.username];
      const password = inputs[pair.password];
      if (!username || !password) return;
      edited.delete(password);
      ipcRenderer.send("login", {
        username: username.value,
        password: password.value,
        destination,
      });
    },
    true,
  );
}
