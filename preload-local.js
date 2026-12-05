// Preload for the local admin bundle (see local-admin.js). It exposes only window.promoHost;
// the bundle builds window.electron itself on top of it, the same way it does in Tauri.
const { contextBridge, ipcRenderer } = require("electron");

const version = (process.argv.find((a) => a.startsWith("--promo-version=")) || "").split("=")[1] || "";

let closeHandler = null;
ipcRenderer.on("promo-close-requested", async () => {
  try {
    if (closeHandler) await closeHandler();
  } catch (e) {
    console.error("Close handler failed:", e);
  } finally {
    ipcRenderer.send("promo-close-ready");
  }
});

contextBridge.exposeInMainWorld("promoHost", {
  version,
  invoke: async (command, args) => {
    const reply = await ipcRenderer.invoke("promo-host", command, args || {});
    if (!reply.ok) throw reply.error;
    return reply.value;
  },
  onCloseRequested: (handler) => {
    closeHandler = handler;
  },
});
