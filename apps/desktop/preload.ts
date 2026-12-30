import { contextBridge, ipcRenderer } from "electron";
import type { ChatState } from "./chat/host";
import type { Bridge, PreviewUpdate, Signal, State } from "./contract";

const bridge: Bridge = {
  theme: (...args) => ipcRenderer.invoke("theme", ...args),
  update: (...args) => ipcRenderer.send("update", args),
  send: (...args) => ipcRenderer.send("action", args),
  agent: (...args) => ipcRenderer.invoke("agent", args),
  saved: (...args) => ipcRenderer.invoke("saved", args),
  savedResult: (id) => ipcRenderer.invoke("savedResult", id),
  remote: (...args) => ipcRenderer.invoke("remote", args),
  timeline: (taskId) => ipcRenderer.invoke("timeline", taskId),
  chooseChatFolder: () => ipcRenderer.invoke("chat-folder"),
  chat(listener) {
    const receive = (_: unknown, state: ChatState) => listener(state);
    ipcRenderer.on("chat-state", receive);
    ipcRenderer.send("chat-state");
    return () => {
      ipcRenderer.off("chat-state", receive);
    };
  },
  thumbnails(receive) {
    const update = (_: unknown, frame: Parameters<typeof receive>[0]) => receive(frame);
    const tick = () => ipcRenderer.send("thumbnails", !document.hidden);
    ipcRenderer.on("thumbnails", update);
    document.addEventListener("visibilitychange", tick);
    const timer = setInterval(tick, 250);
    tick();
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
      ipcRenderer.off("thumbnails", update);
      ipcRenderer.send("thumbnails", false);
    };
  },
  preview(tabId, receive) {
    const key = crypto.randomUUID();
    const update = (_: unknown, token: string, value: PreviewUpdate) => {
      if (token === key && (typeof value === "string" || value.tabId === tabId)) receive(value);
    };
    ipcRenderer.on("preview", update);
    ipcRenderer.send("preview", key, tabId);
    return () => {
      ipcRenderer.off("preview", update);
      ipcRenderer.send("preview", key, null);
    };
  },
  revealStrong: (token) => ipcRenderer.invoke("reveal-strong", token),
  answerLogin: (id, choice) => ipcRenderer.invoke("login-answer", id, choice),
  passwords: (request) => ipcRenderer.invoke("passwords", request),
  async browserImport(request, progress) {
    const update = (_: unknown, n: number) => progress?.(n);
    ipcRenderer.on("import-progress", update);
    try {
      return await ipcRenderer.invoke("browser-import", request);
    } finally {
      ipcRenderer.off("import-progress", update);
    }
  },
  history: (q) => ipcRenderer.invoke("history", q),
  historyPage: (request) => ipcRenderer.invoke("history", request),
  subscribe: (listener) => {
    const receive = (_: unknown, state: State, signal?: Signal) => listener(state, signal);
    ipcRenderer.on("state", receive);
    ipcRenderer.send("action", ["ready"]);
    return () => {
      ipcRenderer.off("state", receive);
    };
  },
};
contextBridge.exposeInMainWorld("browzer", bridge);
