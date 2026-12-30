const { contextBridge, ipcRenderer } = require("electron");
if (process.isMainFrame && process.platform === "win32") {
  contextBridge.exposeInMainWorld("bridgeDesktop", true);
  contextBridge.exposeInMainWorld("dictation", {
    settings: (keys) => ipcRenderer.invoke("voice:settings", keys),
    subscribe: (fn) => { ipcRenderer.on("voice:command", (_, command) => fn(command)); },
    state: (state, text) => ipcRenderer.send("voice:state", state, text),
  });
}

// Keep the display stream in the isolated preload world. Only a physical
// activation of the visible button can request a session. No recording.
if (process.isMainFrame && process.platform === "win32") {
  window.addEventListener("DOMContentLoaded", () => {
    const start = document.getElementById("lensStart");
    const badge = document.getElementById("lensStop");
    const host = document.getElementById("behindWindow");
    const message = document.getElementById("lensMessage");
    if (!start || !badge || !host || !message) return;
    const root = host.attachShadow({ mode: "closed" });
    const video = document.createElement("video");
    video.style.cssText = "position:absolute;max-width:none;object-fit:fill;pointer-events:none";
    video.muted = true;
    video.disablePictureInPicture = true;
    video.disableRemotePlayback = true;
    root.append(video);
    let session = null;

    function stop(reason = "") {
      if (!session) return;
      clearTimeout(session.timer);
      session = null;
      video.srcObject?.getTracks().forEach(track => track.stop());
      video.srcObject = null;
      document.body.classList.remove("bending");
      start.textContent = "Start live refraction";
      start.setAttribute("aria-pressed", "false");
      badge.hidden = true;
      message.textContent = reason;
      ipcRenderer.send("lens:end");
    }
    ipcRenderer.on("lens:position", (_, rect) => {
      const scale = window.outerWidth ? window.innerWidth / window.outerWidth : 1;
      video.style.left = rect.x * scale + "px";
      video.style.top = rect.y * scale + "px";
      video.style.width = rect.width * scale + "px";
      video.style.height = rect.height * scale + "px";
    });
    ipcRenderer.on("lens:stop", () => stop("Stopped. Keep Bridge in front to use live refraction."));
    badge.onclick = () => stop();
    window.addEventListener("pagehide", () => stop());
    new MutationObserver(() => {
      if (!document.body.classList.contains("g-window") || document.getElementById("app").hidden) stop();
    }).observe(document.body, { attributes: true, attributeFilter: ["class"] });
    new MutationObserver(() => { if (document.getElementById("app").hidden) stop(); })
      .observe(document.getElementById("app"), { attributes: true, attributeFilter: ["hidden"] });
    start.onclick = async e => {
      if (session) return stop();
      if (!e.isTrusted || !document.body.classList.contains("g-window") || !document.hasFocus()) return;
      const attempt = session = {};
      attempt.timer = setTimeout(() => stop("Screen unavailable. Using clear glass."), 15000);
      start.textContent = "Cancel";
      message.textContent = "Starting local screen capture…";
      badge.hidden = false;
      try {
        const ok = await ipcRenderer.invoke("lens:arm");
        if (session !== attempt) return;
        if (!ok) return stop("Live refraction needs a compatible Windows display. Clear glass is still on.");
        const media = await navigator.mediaDevices.getDisplayMedia({
          audio: false, video: { frameRate: { ideal: 24, max: 30 }, cursor: "never" },
        });
        if (session !== attempt) { media.getTracks().forEach(t => t.stop()); return; }
        video.srcObject = media;
        media.getVideoTracks()[0].onended = () => { if (session === attempt) stop(); };
        await video.play();
        if (session !== attempt) return;
        clearTimeout(attempt.timer);
        document.body.classList.add("bending");
        start.textContent = "Stop live refraction";
        start.setAttribute("aria-pressed", "true");
        message.textContent = "Local screen capture on. Switching apps stops it.";
      } catch (err) {
        console.error("Live refraction could not start", err.name);
        if (session === attempt) stop("Screen capture unavailable. Using clear glass.");
      }
    };
  });
}
