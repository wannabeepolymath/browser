import { contextBridge, ipcRenderer } from "electron";
import type { Bridge, Signal, State } from "./contract";

const bridge: Bridge = {
  send: (...args) => ipcRenderer.send("action", args),
  agent: (...args) => ipcRenderer.invoke("agent", args),
  timeline: (taskId) => ipcRenderer.invoke("timeline", taskId),
  history: (q) => ipcRenderer.invoke("history", q),
  subscribe: (listener) => {
    const receive = (_: unknown, state: State, signal?: Signal) => listener(state, signal);
    ipcRenderer.on("state", receive);
    ipcRenderer.send("action", ["ready"]);
    return () => {
      ipcRenderer.off("state", receive);
    };
  },
};
contextBridge.exposeInMainWorld("pool", bridge);
