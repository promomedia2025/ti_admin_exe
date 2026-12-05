// Moves this PC from this Electron app to the Tauri app (ti_grand_admin_tauri), at start, before
// any window opens, so no order is on screen and no store is closed.
//
// Only when the newest Tauri release says so ("electron_migrate": true in its latest.json, set by
// `MIGRATE_ELECTRON=1 npm run release` there). Then: download that release's installer, check its
// signature (the same key the Tauri app checks its own updates with), install it silently for this
// Windows user, copy the backend link, open the Tauri app and quit. Any failure: nothing changes,
// this app opens as usual and tries again next start.
//
// Afterwards, opening this app just opens the Tauri app. To keep a PC on Electron, add
// "stayOnElectron": true to %APPDATA%\Promo-Media\app-config.json.
//
// Testing an unpackaged app: PROMO_TEST_MOVE=1; PROMO_TEST_MANIFEST=<url> and PROMO_TEST_PUBKEY=<key> for a test release.
const { app, BrowserWindow } = require("electron");
const { spawn, execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const minisign = require("./minisign");

const TAURI_EXE = path.join(process.env.LOCALAPPDATA || "", "Promo-Media-Grand-Admin", "promo-grand-admin.exe");
const TAURI_SETTINGS = () => path.join(app.getPath("appData"), "com.promomedia.grand", "server.json");
const CONFIG = () => path.join(app.getPath("userData"), "app-config.json");

const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
};
const log = (...args) => console.log("[move-to-tauri]", ...args);
const timeout = (ms, what) =>
  new Promise((_, reject) => setTimeout(() => reject(new Error(`${what}: no answer in ${ms / 1000}s`)), ms));

/** Address of the Tauri releases and their public key, copied from ti_grand_admin_tauri at build (scripts/get-admin-ui.mjs). */
function handover() {
  return readJson(path.join(__dirname, "admin-ui", "handover.json"), {});
}

function saveConfig(changes) {
  const config = readJson(CONFIG(), {});
  fs.writeFileSync(CONFIG(), JSON.stringify({ ...config, ...changes }, null, 2), "utf8");
}

function tauriRunning() {
  return new Promise((resolve) =>
    execFile("tasklist", ["/FI", "IMAGENAME eq promo-grand-admin.exe", "/NH"], { windowsHide: true }, (error, out) =>
      resolve(!error && /promo-grand-admin\.exe/i.test(out)),
    ),
  );
}

async function openTauri() {
  // Already open (e.g. this shortcut clicked again): do not open a second copy
  if (await tauriRunning()) return;
  spawn(TAURI_EXE, [], { detached: true, stdio: "ignore" }).unref();
}

/** The backend link, so the Tauri app goes straight to sign-in. Never overwrites its own. */
function copySettings() {
  const from = path.join(app.getPath("userData"), "server.json");
  const to = TAURI_SETTINGS();
  if (fs.existsSync(to) || !fs.existsSync(from)) return;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  log("backend link copied");
}

function splash() {
  const win = new BrowserWindow({ width: 460, height: 170, frame: false, resizable: false, center: true, show: true, backgroundColor: "#1a1a1a" });
  const html = `<body style="margin:0;display:grid;place-items:center;height:100vh;background:#1a1a1a;color:#fff;font:16px system-ui;text-align:center">
    <div><b>Μεταφορά στη νέα εφαρμογή Promo Media</b><p style="color:#bbb;font-size:14px">Λίγα δευτερόλεπτα... Μην κλείσετε τον υπολογιστή.</p></div></body>`;
  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  return win;
}

async function install(release, pubkey) {
  const platform = release.platforms?.["windows-x86_64-nsis"] ?? release.platforms?.["windows-x86_64"];
  if (!platform?.url || !platform?.signature) throw new Error("latest.json has no Windows installer");

  const reply = await fetch(platform.url, { signal: AbortSignal.timeout(180_000) });
  if (!reply.ok) throw new Error(`installer download: HTTP ${reply.status}`);
  const bytes = Buffer.from(await reply.arrayBuffer());
  minisign.verify(bytes, platform.signature, pubkey); // throws unless signed with our key
  log(`installer ${release.version} downloaded and verified (${bytes.length} bytes)`);

  const file = path.join(os.tmpdir(), `promo-grand-admin-${release.version}-setup.exe`);
  fs.writeFileSync(file, bytes);
  try {
    // /S: silent, for this Windows user only (no admin rights needed)
    const code = await Promise.race([
      new Promise((resolve, reject) => spawn(file, ["/S"], { windowsHide: true }).on("exit", resolve).on("error", reject)),
      timeout(180_000, "installer"),
    ]);
    if (code !== 0) throw new Error(`installer exit code ${code}`);
  } finally {
    fs.rm(file, { force: true }, () => {});
  }
  if (!fs.existsSync(TAURI_EXE)) throw new Error(`installed, but ${TAURI_EXE} is missing`);
}

/**
 * moved: the Tauri app has been opened and this app should quit without opening a window.
 * Otherwise call close() once this app's own window is open: closing the progress window
 * earlier would leave no window, which quits the app.
 */
async function run() {
  let win = null;
  const close = () => win && !win.isDestroyed() && win.destroy();
  const moved = await attempt((w) => (win = w));
  return { moved, close };
}

async function attempt(showing) {
  if (!app.isPackaged && !process.env.PROMO_TEST_MOVE) return false;
  const config = readJson(CONFIG(), {});
  if (config.stayOnElectron || config.ui === "remote") return false;

  // Moved before: hand over straight away
  if (config.movedToTauri && fs.existsSync(TAURI_EXE)) {
    log("already moved, opening the Tauri app");
    await openTauri();
    return true;
  }

  const { manifest, pubkey: builtIn } = handover();
  const pubkey = (!app.isPackaged && process.env.PROMO_TEST_PUBKEY) || builtIn;
  const url = process.env.PROMO_TEST_MANIFEST || manifest;
  if (!url || !pubkey) return false; // built before the Tauri app had an update key

  try {
    const reply = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!reply.ok) return false; // no Tauri release yet
    const release = await reply.json();
    if (release.electron_migrate !== true) return false;

    log(`moving to the Tauri app ${release.version}`);
    showing(splash());
    if (!fs.existsSync(TAURI_EXE)) await install(release, pubkey);
    copySettings();
    saveConfig({ movedToTauri: { version: release.version, at: new Date().toISOString() } });
    await openTauri();
    return true;
  } catch (error) {
    log("staying on Electron:", error.message);
    return false;
  }
}

module.exports = { run, TAURI_EXE };
