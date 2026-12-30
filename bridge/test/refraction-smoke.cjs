// Only on a disposable CI desktop. Use a generated pattern, never a user's desktop.
const { app, BrowserWindow, ipcMain, screen } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const assert = require("node:assert/strict");
if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") {
  throw Error("This test requires a disposable GitHub-hosted Windows runner.");
}
const dir = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP, "bridge-lens-"));
process.env.BRIDGE_DATA_DIR = dir;
app.setPath("userData", dir);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
setTimeout(() => app.exit(2), 45000);
app.whenReady().then(async () => {
  const { startUi } = await import("../src/ui.js");
  const { Store } = await import("../src/store.js");
  const { desktopFrame } = await import("../src/window-glass.js");
  const { attachRefraction } = await import("../electron/refraction.js");
  const store = new Store(dir);
  store.saveConfig({ token: "demo", folder: dir, glass: { enabled: true, transparency: 100, look: { frost: 0, refraction: 0 } } });
  const port = 47821;
  await startUi({ status: {}, connectionState: () => ({ state: "connected" }) }, store, { port });
  const origin = "http://127.0.0.1:" + port;
  const backdrop = new BrowserWindow({ ...screen.getPrimaryDisplay().bounds, frame: false, backgroundColor: "#203040" });
  await backdrop.loadURL("data:text/html," + encodeURIComponent('<body style="background:repeating-linear-gradient(45deg,#fff 0 12px,#111 12px 24px)">'));
  const win = new BrowserWindow({
    ...desktopFrame(true), x: 8, y: 8, width: 800, height: 580, show: false,
    webPreferences: { preload: path.resolve("electron/preload.cjs"), sandbox: true, contextIsolation: true, backgroundThrottling: false },
  });
  win.removeMenu();
  attachRefraction(win, origin);
  ipcMain.handle("voice:settings", () => ({ keys: [], failed: [] }));
  const wc = win.webContents;
  wc.on("console-message", e => { if (e.level === "error") console.log(e.message); });
  const run = s => wc.executeJavaScript(s);
  await wc.loadURL(origin + "/");
  win.show();
  win.focus();
  await pause(1200);
  assert.ok(win.isFocused());
  assert.equal(win.isContentProtected(), false);
  await run('go("settings"); $("lensStart").scrollIntoView({block:"center"})');
  await pause(450);
  const point = await run('(()=>{ const b=$("lensStart").getBoundingClientRect();return { x:Math.round(b.x+b.width/2), y:Math.round(b.y+b.height/2) }})()');
  console.log("Lens button:",point, await run("document.elementFromPoint("+point.x+","+point.y+").id"));
  wc.sendInputEvent({ type: "mouseDown", ...point, button: "left", clickCount: 1 });
  wc.sendInputEvent({ type: "mouseUp", ...point, button: "left", clickCount: 1 });
  for (let i = 0; i < 50; i++) {
    if (await run('document.body.classList.contains("bending")')) break;
    await pause(240);
  }
  console.log("Capture status:", await run('$("lensMessage").textContent'));
  assert.ok(await run('document.body.classList.contains("bending")'));
  assert.ok(win.isContentProtected());
  await pause(750);
  // Compare only the first 14 pixels of the window, through the outer lens.
  const sample = async () => (await wc.capturePage({ x: 0, y: 100, width: 14, height: 350 })).toBitmap();
  const clear = await sample();
  await run("changingLook=true; displayLook({frost:0,refraction:90,tint:40})");
  await pause(600);
  const bent = await sample();
  let changes = 0;
  for (let i = 0; i < bent.length; i += 4) if (Math.abs(bent[i] - clear[i]) > 35) changes++;
  console.log("Refracted test pattern pixels:", changes);
  assert.ok(changes > 100);
  win.hide();
  await pause(500);
  assert.equal(win.isContentProtected(), false);
  assert.equal(await run('document.body.classList.contains("bending")'), false);
  app.exit(0);
}).catch(err => { console.error(err); app.exit(1); });
