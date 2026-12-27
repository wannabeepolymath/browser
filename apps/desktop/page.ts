import { ipcRenderer } from "electron";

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
