import { desktopCapturer, ipcMain, screen } from "electron";
import os from "node:os";

// One short-lived, user-initiated grant per session. Only geometry crosses
// our IPC channel. Media stays in Chromium and is never sent to the Bridge API.
export function attachRefraction(win, origin) {
  const wc = win.webContents;
  let active = null;
  const trusted = frame => frame && frame === wc.mainFrame && frame.url.startsWith(origin + "/");
  const allowed = () => !win.isDestroyed() && win.isVisible() && win.isFocused() && !win.isMinimized();
  function stop() {
    if (!active) return;
    clearTimeout(active.timer);
    active = null;
    if (!wc.isDestroyed()) wc.send("lens:stop");
    if (!win.isDestroyed()) win.setContentProtection(false);
  }
  function position() {
    if (!active) return;
    const bounds = win.getContentBounds();
    const display = screen.getDisplayMatching(bounds);
    if (display.id !== active.display) return stop();
    wc.send("lens:position", {
      x: display.bounds.x - bounds.x, y: display.bounds.y - bounds.y,
      width: display.bounds.width, height: display.bounds.height,
    });
  }
  function arm(event) {
    if (!trusted(event.senderFrame) || !allowed() || active || Number(os.release().split(".")[2]) < 19041) return false;
    // Exclude our own surface to avoid rendering successive copies of Bridge.
    win.setContentProtection(true);
    if (!win.isContentProtected()) { win.setContentProtection(false); return false; }
    active = { display: screen.getDisplayMatching(win.getContentBounds()).id, used: false, timer: setTimeout(stop, 12000) };
    position();
    return true;
  }
  ipcMain.handle("lens:arm", arm);
  const finish = event => { if (event.sender === wc) stop(); };
  ipcMain.on("lens:end", finish);
  wc.session.setDisplayMediaRequestHandler(async (request, respond) => {
    const grant = active;
    if (!grant || grant.used || !request.userGesture || !trusted(request.frame) ||
        request.audioRequested || !request.videoRequested || !allowed()) return respond({});
    grant.used = true;
    let source;
    try {
      const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } });
      source = sources.find(item => item.display_id === String(grant.display));
    } catch {}
    if (!source || grant !== active || !allowed()) {
      if (grant === active) stop();
      return respond({});
    }
    clearTimeout(grant.timer);
    respond({ video: source });
  });
  win.on("move", position);
  win.on("resize", position);
  for (const event of ["hide", "minimize", "blur", "close"]) win.on(event, stop);
  wc.on("did-start-loading", stop);
  wc.on("render-process-gone", stop);
  screen.on("display-metrics-changed", position);
  screen.on("display-removed", stop);
  win.once("closed", () => {
    screen.off("display-metrics-changed", position);
    screen.off("display-removed", stop);
    ipcMain.removeHandler("lens:arm");
    ipcMain.off("lens:end", finish);
  });
}
