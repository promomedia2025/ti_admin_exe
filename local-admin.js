/**
 * Compatibility layer: runs the grand admin bundle (built in ../ti_grand_admin_tauri, copied
 * into ./admin-ui) inside this Electron app, instead of loading https://<domain>/admin.
 *
 * The bundle talks to its shell only through window.promoHost.invoke(command, args), the same
 * commands the Tauri app implements in Rust (src-tauri/src). This file is the Electron side of
 * those commands, so a store keeps every feature whether it runs Electron or Tauri.
 *
 * Set "ui": "remote" in %APPDATA%\Promo-Media\app-config.json to go back to the old behaviour
 * (load <domain>/admin) on one PC.
 */
const { app, ipcMain, net, protocol, safeStorage, shell } = require("electron");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

const SCHEME = "promo-admin";
const URL_ROOT = `${SCHEME}://app/`;
const UI_DIR = path.join(__dirname, "admin-ui");

/** Must run before app "ready" */
function registerScheme() {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
    },
  ]);
}

const userFile = (name) => path.join(app.getPath("userData"), name);

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), "utf8");
}

/** The bundle is shipped and this PC has not been switched back to the old remote page */
function enabled() {
  const config = readJson(userFile("app-config.json"), {});
  return config.ui !== "remote" && fs.existsSync(path.join(UI_DIR, "index.html"));
}

// ---------- settings (settings.rs) ----------

/** HTTPS only, except for a backend running on this computer. Returns the origin. */
function origin(raw) {
  const text = String(raw ?? "").trim().replace(/\/+$/, "");
  if (!text) throw "Γράψτε τη διεύθυνση του backend";
  let parsed;
  try {
    parsed = new URL(text.includes("://") ? text : `https://${text}`);
  } catch {
    throw "Μη έγκυρη διεύθυνση backend";
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol === "https:" || (parsed.protocol === "http:" && local)) return parsed.origin;
  throw "Η διεύθυνση backend πρέπει να είναι https://";
}

function loadSettings() {
  const saved = readJson(userFile("server.json"), null);
  if (!saved || typeof saved !== "object") return null;
  try {
    origin(saved.apiUrl);
  } catch {
    return null;
  }
  return {
    apiUrl: saved.apiUrl,
    pusherKey: saved.pusherKey ?? "",
    pusherCluster: saved.pusherCluster || "mt1",
    pusherHost: saved.pusherHost ?? "",
    pusherPort: Number(saved.pusherPort) || 443,
  };
}

function saveSettings({ settings = {} }) {
  const clean = {
    apiUrl: origin(settings.apiUrl),
    pusherKey: String(settings.pusherKey ?? "").trim(),
    pusherCluster: String(settings.pusherCluster ?? "").trim() || "mt1",
    pusherHost: String(settings.pusherHost ?? "")
      .trim()
      .replace(/^(wss|https):\/\//, "")
      .replace(/\/+$/, ""),
    pusherPort: Number(settings.pusherPort) || 443,
    // Typed by a technician: kept as is, not replaced by the backend's values (as settings.rs)
    pusherManual: settings.pusherManual === true,
  };
  if (!clean.pusherKey) throw "Λείπει το Pusher key";
  if (loadSettings()?.apiUrl !== clean.apiUrl) {
    cookies.clear();
    secrets.clearAll();
  }
  writeJson(userFile("server.json"), clean);
  return clean;
}

async function discoverServer({ apiUrl }) {
  const base = origin(apiUrl);
  let reply;
  try {
    reply = await fetch(`${base}/api/broadcast-config`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    throw `Δεν ήταν δυνατή η σύνδεση με ${base}: ${e.message}`;
  }
  if (!reply.ok) throw `Ο server απάντησε ${reply.status}. Είναι σωστή η διεύθυνση;`;
  const json = await reply.json().catch(() => null);
  const config = json && json.config;
  if (!config) throw "Η διεύθυνση δεν είναι backend Promo Media";
  const text = (key) => (typeof config[key] === "string" ? config[key].trim() : "");
  if (!text("pusher_key")) throw "Ο server δεν έχει ρυθμισμένο Pusher key";
  const port = Number(config.pusher_ws_port);
  return {
    apiUrl: base,
    pusherKey: text("pusher_key"),
    pusherCluster: text("pusher_cluster") || "mt1",
    pusherHost: text("pusher_ws_host"),
    pusherPort: Number.isInteger(port) && port > 0 && port < 65536 ? port : null,
  };
}

/** The website this PC used with the old remote page (e.g. dennis.gr), to suggest the backend */
function legacyDomain() {
  const domain = readJson(userFile("app-config.json"), {}).domain;
  return typeof domain === "string" && domain.trim() ? domain.trim() : null;
}

// ---------- cookies (http.rs) ----------
// As with the Next.js server in between: a request carries only the Cookie header its route
// handler set, and only the sign-in routes (/api/auth/) may change the saved cookies.
// Cookies with an expiry are saved to disk; session cookies last until the app closes.

const cookies = {
  jar: null,
  file: () => userFile("cookies.json"),
  load() {
    if (!this.jar) this.jar = readJson(this.file(), {});
    const now = Date.now();
    for (const [name, c] of Object.entries(this.jar)) if (c.expires && c.expires <= now) delete this.jar[name];
    return this.jar;
  },
  save() {
    const persistent = Object.fromEntries(Object.entries(this.jar).filter(([, c]) => c.expires));
    try {
      writeJson(this.file(), persistent);
    } catch (e) {
      console.warn("Could not save cookies:", e.message);
    }
  },
  clear() {
    this.jar = {};
    fs.rmSync(this.file(), { force: true });
  },
  header() {
    return Object.entries(this.load())
      .map(([name, c]) => `${name}=${c.value}`)
      .join("; ");
  },
  store(setCookies) {
    const jar = this.load();
    for (const line of setCookies) {
      const [pair, ...attributes] = line.split(";");
      const at = pair.indexOf("=");
      if (at <= 0) continue;
      const name = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      let expires = null;
      for (const attribute of attributes) {
        const [key, ...rest] = attribute.split("=");
        const k = key.trim().toLowerCase();
        const v = rest.join("=").trim();
        if (k === "max-age") expires = Date.now() + Number(v) * 1000;
        else if (k === "expires" && expires === null) {
          const date = Date.parse(v);
          if (!Number.isNaN(date)) expires = date;
        }
      }
      if (!value || (expires !== null && expires <= Date.now())) delete jar[name];
      else jar[name] = { value, expires };
    }
    this.save();
  },
};

const HIDDEN_REPLY_HEADERS = new Set(["set-cookie", "content-encoding", "content-length", "transfer-encoding"]);

/** The web view may only reach the backend the app was set up for. */
async function httpRequest({ url, method = "GET", headers = [], body = null }) {
  const settings = loadSettings();
  if (!settings) throw "Δεν έχει οριστεί server";
  const target = new URL(url);
  if (target.origin !== origin(settings.apiUrl)) throw `Blocked request to ${target.host}`;

  const outgoing = new Headers();
  for (const [name, value] of headers) {
    if (!["host", "content-length"].includes(String(name).toLowerCase())) outgoing.append(name, value);
  }
  let reply;
  try {
    reply = await fetch(target, {
      method,
      headers: outgoing,
      body: body ? Buffer.from(body, "base64") : undefined,
      signal: AbortSignal.timeout(60000),
    });
  } catch (e) {
    throw `Δεν ήταν δυνατή η σύνδεση: ${e.message}`;
  }
  if (target.pathname.startsWith("/api/auth/")) cookies.store(reply.headers.getSetCookie());
  const replyHeaders = [...reply.headers.entries()].filter(([name]) => !HIDDEN_REPLY_HEADERS.has(name));
  const bytes = Buffer.from(await reply.arrayBuffer());
  return { status: reply.status, headers: replyHeaders, body: bytes.toString("base64") };
}

function cookieHeader() {
  return loadSettings() ? cookies.header() : "";
}

// ---------- secrets (secrets.rs) ----------
// Windows Credential Manager in Tauri; here the same two values, encrypted by Windows (DPAPI)
// through safeStorage. If that fails the bundle falls back to its encrypted localStorage.

const SECRET_NAMES = ["credentials", "dashboard-token"];

const secrets = {
  file: () => userFile("secrets.json"),
  check(name) {
    if (!SECRET_NAMES.includes(name)) throw `Unknown secret ${name}`;
  },
  all() {
    return readJson(this.file(), {});
  },
  set({ name, value }) {
    this.check(name);
    if (!safeStorage.isEncryptionAvailable()) throw "Η κρυπτογράφηση των Windows δεν είναι διαθέσιμη";
    const all = this.all();
    all[name] = safeStorage.encryptString(String(value)).toString("base64");
    writeJson(this.file(), all);
  },
  get({ name }) {
    this.check(name);
    const stored = this.all()[name];
    if (!stored) return null;
    return safeStorage.decryptString(Buffer.from(stored, "base64"));
  },
  delete({ name }) {
    this.check(name);
    const all = this.all();
    if (!(name in all)) return;
    delete all[name];
    writeJson(this.file(), all);
  },
  clearAll() {
    fs.rmSync(this.file(), { force: true });
  },
};

// ---------- wiring ----------

/**
 * @param native the printing and window functions index.js already has:
 *   { listPrinters(), printPdf({ pdfData, deviceName, paperSize }), printEscPos(data, deviceName), focusWindow() }
 */
function install(native) {
  protocol.handle(SCHEME, async (request) => {
    const { pathname } = new URL(request.url);
    let file = path.normalize(path.join(UI_DIR, decodeURIComponent(pathname)));
    if (!file.startsWith(UI_DIR)) return new Response("Forbidden", { status: 403 });
    // Screens are client-side routes (/admin/...): they all load index.html
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(UI_DIR, "index.html");
    return net.fetch(pathToFileURL(file).toString());
  });

  const commands = {
    get_settings: () => loadSettings(),
    save_settings: saveSettings,
    discover_server: discoverServer,
    legacy_domain: legacyDomain,
    http_request: httpRequest,
    cookie_header: cookieHeader,
    secret_set: (args) => secrets.set(args),
    secret_get: (args) => secrets.get(args),
    secret_delete: (args) => secrets.delete(args),
    list_printers: async () =>
      (await native.listPrinters()).map((p) => ({ name: p.name, displayName: p.displayName || p.name, isDefault: !!p.isDefault, state: p.state || "ready" })),
    print_pdf: ({ data, printer, paperSize }) =>
      native.printPdf({ pdfData: data, deviceName: printer, paperSize, rethrow: true }),
    print_escpos: async ({ data, printer }) => {
      const result = await native.printEscPos(data, printer);
      if (result && result.success === false) throw result.error || "Η εκτύπωση απέτυχε";
    },
    window_focus: () => native.focusWindow(),
    // Updates, as src-tauri/src/updater.rs: the version downloaded and waiting; restart now
    update_ready: () => native.updateReady(),
    install_update: () => native.installUpdate(),
  };

  // Errors cross back as plain strings, as Tauri's invoke rejects with them
  ipcMain.handle("promo-host", async (event, command, args = {}) => {
    if (!event.senderFrame || !event.senderFrame.url.startsWith(URL_ROOT)) {
      return { ok: false, error: "Not allowed" };
    }
    if (!Object.hasOwn(commands, command)) return { ok: false, error: `Unknown command ${command}` };
    try {
      return { ok: true, value: (await commands[command](args)) ?? null };
    } catch (e) {
      return { ok: false, error: typeof e === "string" ? e : (e && e.message) || String(e) };
    }
  });
}

/** The bundle closes the stores before the window goes (as the Tauri app does); 7 seconds at most. */
function attach(win) {
  let allowed = false;
  let asked = false;
  const finish = () => {
    if (allowed || win.isDestroyed()) return;
    allowed = true;
    win.close();
  };
  win.on("close", (event) => {
    if (allowed) return;
    event.preventDefault();
    if (asked) return;
    asked = true;
    win.webContents.send("promo-close-requested");
    setTimeout(finish, 7000);
  });
  ipcMain.on("promo-close-ready", (event) => {
    if (!win.isDestroyed() && event.sender === win.webContents) finish();
  });

  // Links to other sites open in the browser, never inside the app
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith(URL_ROOT)) {
      event.preventDefault();
      if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    }
  });
}

module.exports = { registerScheme, enabled, install, attach, URL: URL_ROOT, _test: { origin, cookies } };
