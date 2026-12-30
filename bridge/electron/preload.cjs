const { contextBridge, ipcRenderer } = require("electron");
if (process.isMainFrame && process.platform === "win32") {
  contextBridge.exposeInMainWorld("bridgeDesktop", true);
  contextBridge.exposeInMainWorld("dictation", {
    settings: (keys) => ipcRenderer.invoke("voice:settings", keys),
    subscribe: (fn) => { ipcRenderer.on("voice:command", (_, command) => fn(command)); },
    state: (state, text) => ipcRenderer.send("voice:state", state, text),
  });
}
