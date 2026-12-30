import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export function validKeys(keys) {
  return Array.isArray(keys) && keys.length <= 12 && new Set(keys).size === keys.length &&
    keys.every(key => typeof key === "string" && (key === "mouse" ||
      /^(?:[1-9]|1[0-5]):(?:32|4[89]|5[0-7]|6[5-9]|[78]\d|90|11[2-9]|12[0-2])$/.test(key)));
}

export function plainText(text) {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ");
}

export function setupDictation({ ipcMain, store, exe, window, origin }) {
  let helper, configuring, active = false, cancelled = false;
  let keys = validKeys(store.config.voiceKeys) ? store.config.voiceKeys : [];
  let failed = [];
  const trusted = e => e.sender === window()?.webContents && e.senderFrame === e.sender.mainFrame &&
    e.senderFrame.url.startsWith(origin + "/");
  const notify = cmd => window()?.webContents.send("voice:command", cmd);
  const send = line => helper?.stdin.write(line + "\n");

  function launch() {
    const child = helper = spawn(exe, [], { windowsHide: false, stdio: ["pipe", "pipe", "ignore"] });
    child.stdin.on("error", () => child.kill());
    const lost = () => {
      if (helper !== child) return;
      helper = null;
      failed = keys;
      configuring?.reject(new Error("Dictation unavailable. Restart or reinstall Bridge."));
      configuring = null;
      if (active) { cancelled = true; notify("cancel"); }
    };
    child.on("error", lost);
    child.on("exit", lost);
    createInterface({ input: child.stdout }).on("line", line => {
      if (helper !== child) return;
      if (line.startsWith("config") && configuring) {
        failed = line.split(",").slice(1);
        configuring.resolve();
        configuring = null;
      } else if (line === "start") {
        if (!store.paired || active || !window() || window().webContents.isLoadingMainFrame()) {
          return send("end Bridge is busy or disconnected");
        }
        active = true;
        cancelled = false;
        notify("start");
      } else if (active && (line === "stop" || line === "cancel")) {
        if (line === "cancel") cancelled = true;
        notify(line);
      }
    });
  }
  async function configure(next, save) {
    if (configuring || active) throw new Error("Wait for dictation to finish.");
    if (!validKeys(next)) throw new Error("Use up to 12 distinct shortcuts.");
    if (!helper && next.length) launch();
    if (helper) await new Promise((resolve, reject) => {
      configuring = { resolve, reject };
      send("keys " + next.join(","));
    });
    keys = next;
    if (save) store.saveConfig({ voiceKeys: keys });
    if (!keys.length && helper) { helper.stdin.end(); helper = null; }
  }
  const ready = configure(keys, false).catch(() => { failed = keys; });
  ipcMain.handle("voice:settings", async (e, next) => {
    if (!trusted(e)) throw new Error("Invalid window.");
    await ready;
    if (next !== undefined) await configure(next, true);
    return { keys, failed };
  });
  function end(message) {
    if (active && !cancelled) send("end " + message);
    active = false;
  }
  ipcMain.on("voice:state", (e, state, text) => {
    if (!trusted(e) || !active) return;
    if (state === "done") return end("Dictation off");
    if (state === "error") return end("Dictation unavailable - check Live voice");
    if (cancelled) return;
    if (state === "listening" || state === "closing") send(state);
    if (state === "text" && typeof text === "string" && text.length)
      send("type " + Buffer.from(plainText(text)).toString("base64"));
  });
  return {
    reset: () => end("Dictation stopped"),
    close: () => helper?.stdin.end(),
  };
}
