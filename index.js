const {
  app,
  BrowserWindow,
  ipcMain,
  protocol,
  dialog,
  Menu,
  session,
} = require("electron");
const { autoUpdater } = require("electron-updater");
const path = require("path");
const fs = require("fs");
const https = require("https");
const http = require("http");
const { spawn } = require("child_process");
const net = require("net");
const sound = require("sound-play");
const ptp = require("pdf-to-printer");
// Testing only: PROMO_USER_DATA=<folder> keeps settings, login and cookies away from the real profile
if (process.env.PROMO_USER_DATA) app.setPath("userData", process.env.PROMO_USER_DATA);

// As the Tauri app (src-tauri/src/lib.rs): only one copy runs. A second start (the Startup
// folder shortcut and the app's own start-with-Windows, or a double click) shows the open window.
const isFirstCopy = app.requestSingleInstanceLock();
if (!isFirstCopy) {
  app.quit();
} else {
  app.on("second-instance", () => focusWindow());
}

// As the Tauri app (tauri.conf.json): a minimized or covered window keeps full speed, so the
// live-order connection and the ringtone are never slowed down.
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion,IntensiveWakeUpThrottling");

/** When the app started: an update found soon after is installed at once (update-downloaded). */
const startedAt = Date.now();
const INSTALL_AT_START_MS = 3 * 60 * 1000;
/** Version downloaded and waiting to be installed (update_ready in local-admin.js) */
let pendingUpdate = null;
// Runs the admin screens shipped inside the app (./admin-ui) instead of <domain>/admin
const localAdmin = require("./local-admin");
const moveToTauri = require("./move-to-tauri");
localAdmin.registerScheme();

// Get app version
const appVersion = app.getVersion();

const ESC_POS_VIRTUAL_PRINTER = "ESC_POS_Virtual_Printer";
const ESC_POS_VIRTUAL_HOST = "127.0.0.1";
const ESC_POS_VIRTUAL_PORT = 9100;

function isVirtualEscPosPrinter(deviceName) {
  return (
    typeof deviceName === "string" &&
    deviceName.trim().toLowerCase() === ESC_POS_VIRTUAL_PRINTER.toLowerCase()
  );
}

function printEscPosToVirtualPrinter(payload) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({
      host: ESC_POS_VIRTUAL_HOST,
      port: ESC_POS_VIRTUAL_PORT,
    });
    const fail = (error) => {
      socket.destroy();
      reject(error);
    };
    socket.once("error", fail);
    socket.once("connect", () => {
      socket.write(payload, (error) => {
        if (error) {
          fail(error);
          return;
        }
        socket.end();
        resolve({
          success: true,
          printer: ESC_POS_VIRTUAL_PRINTER,
          endpoint: `${ESC_POS_VIRTUAL_HOST}:${ESC_POS_VIRTUAL_PORT}`,
        });
      });
    });
  });
}

let mainWindow;

// Function to get the full app config from userData
function getAppConfig() {
  try {
    const userDataPath = app.getPath("userData");
    const configPath = path.join(userDataPath, "app-config.json");
    if (fs.existsSync(configPath)) {
      return JSON.parse(fs.readFileSync(configPath, "utf8"));
    }
  } catch (error) {
    console.warn("⚠️ Failed to read app config:", error.message);
  }
  return {};
}

// Function to get the saved domain from userData
function getSavedDomain() {
  const config = getAppConfig();
  if (config.domain && config.domain.trim() !== "") {
    return config.domain.trim();
  }
  return null;
}

function getSavedNotificationOutputDevice() {
  const config = getAppConfig();
  const id = config.notificationOutputDeviceId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

function saveNotificationOutputDevice(deviceId) {
  try {
    const userDataPath = app.getPath("userData");
    const configPath = path.join(userDataPath, "app-config.json");
    const config = getAppConfig();
    config.notificationOutputDeviceId =
      deviceId == null || deviceId === "" ? undefined : deviceId;
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), "utf8");
    return true;
  } catch (error) {
    console.warn("⚠️ Failed to save notification output device:", error.message);
    return false;
  }
}

// Function to save domain to userData (merges with existing config)
function saveDomain(domain) {
  try {
    const userDataPath = app.getPath("userData");
    const configPath = path.join(userDataPath, "app-config.json");

    // Clean up domain: remove protocol and path if included
    let cleanedDomain = domain
      .trim()
      .replace(/^https?:\/\//i, "")
      .replace(/\/admin\/?$/i, "")
      .trim();

    const config = getAppConfig();
    config.domain = cleanedDomain;
    config.savedAt = new Date().toISOString();

    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), "utf8");
    console.log("✅ Domain saved:", cleanedDomain);
    return cleanedDomain;
  } catch (error) {
    console.error("❌ Failed to save domain:", error.message);
    throw error;
  }
}

// Function to delete saved domain (for uninstall)
function deleteSavedDomain() {
  try {
    const userDataPath = app.getPath("userData");
    const configPath = path.join(userDataPath, "app-config.json");

    if (fs.existsSync(configPath)) {
      fs.unlinkSync(configPath);
      console.log("✅ Saved domain deleted");
    }
  } catch (error) {
    console.warn("⚠️ Failed to delete saved domain:", error.message);
  }
}

// Function to get the configured URL
function getConfiguredURL() {
  const defaultDomain = "localhost:3001";
  const protocol = "http://";
  const urlPath = "/admin";

  const savedDomain = getSavedDomain();
  const domain = savedDomain || defaultDomain;

  // Construct full URL: https://[domain]/admin
  const fullURL = `${protocol}${domain}${urlPath}`;
  console.log("🌐 Full URL:", fullURL);
  return fullURL;
}

let settingsWindow = null;

/** Native Cut/Copy/Paste on right-click for inputs and selected text (Electron does not enable this by default for all cases). */
function attachTextContextMenu(webContents) {
  webContents.on("context-menu", (event, params) => {
    const ef = params.editFlags || {};
    const hasSelection =
      typeof params.selectionText === "string" &&
      params.selectionText.trim().length > 0;
    const template = [];

    if (params.isEditable) {
      template.push(
        { role: "undo", enabled: !!ef.canUndo },
        { role: "redo", enabled: !!ef.canRedo },
        { type: "separator" },
        { role: "cut", enabled: !!ef.canCut },
        { role: "copy", enabled: !!ef.canCopy },
        { role: "paste", enabled: !!ef.canPaste },
        { role: "pasteAndMatchStyle", enabled: !!ef.canPaste },
        { role: "delete", enabled: !!ef.canDelete },
        { type: "separator" },
        { role: "selectAll", enabled: !!ef.canSelectAll },
      );
    } else if (hasSelection || ef.canCopy) {
      template.push({
        role: "copy",
        enabled: hasSelection || !!ef.canCopy,
      });
      if (ef.canSelectAll) {
        template.push({ type: "separator" });
        template.push({ role: "selectAll", enabled: true });
      }
    }

    if (template.length === 0) {
      return;
    }

    event.preventDefault();
    const win = BrowserWindow.fromWebContents(webContents);
    Menu.buildFromTemplate(template).popup({ window: win || undefined });
  });
}

function createSettingsWindow() {
  // Check if settings window already exists
  if (settingsWindow) {
    settingsWindow.focus();
    return;
  }

  settingsWindow = new BrowserWindow({
    width: 600,
    height: 500,
    resizable: false,
    center: true,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
    },
  });

  // Load settings page - works in both development and production
  const settingsPath = path.join(__dirname, "settings.html");
  settingsWindow.loadFile(settingsPath);
  attachTextContextMenu(settingsWindow.webContents);

  settingsWindow.on("closed", () => {
    settingsWindow = null;
  });
}

/** The admin screens shipped inside the app; the backend link is asked there, not here. */
function createLocalWindow() {
  mainWindow = new BrowserWindow({
    width: 1920,
    height: 1080,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      preload: path.join(__dirname, "preload-local.js"),
      additionalArguments: [`--promo-version=${appVersion}`],
      autoplayPolicy: "no-user-gesture-required",
      backgroundThrottling: false,
    },
  });
  mainWindow.setTitle(`Promo Media v${appVersion}`);
  // Keep the version (and update progress) in the title instead of the page's title
  mainWindow.on("page-title-updated", (event) => event.preventDefault());
  localAdmin.attach(mainWindow);
  mainWindow.loadURL(localAdmin.URL);
  attachTextContextMenu(mainWindow.webContents);
  mainWindow.webContents.on("before-input-event", (event, input) => {
    if (
      input.key === "F1" ||
      (input.control && input.key.toLowerCase() === "i")
    ) {
      event.preventDefault();
      showAboutDialog();
    }
  });
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

function createWindow() {
  if (localAdmin.enabled()) {
    console.log("🧩 Using the admin screens shipped with the app");
    createLocalWindow();
    return;
  }

  // In development, always use default domain (skip settings)
  if (!app.isPackaged) {
    console.log("🔧 Development mode: using default domain");
    const url = getConfiguredURL();

    // Create the browser window in fullscreen mode
    mainWindow = new BrowserWindow({
      width: 1920,
      height: 1080,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: false,
        preload: path.join(__dirname, "preload.js"),
        // Allow autoplay in media elements
        autoplayPolicy: "no-user-gesture-required",
        backgroundThrottling: false,
      },
    });

    // Set window title with version
    mainWindow.setTitle(`Promo Media v${appVersion}`);

    // Load the URL
    mainWindow.loadURL(url);
    attachTextContextMenu(mainWindow.webContents);

    // Open DevTools (optional - remove this line if you don't want DevTools)
    // mainWindow.webContents.openDevTools();

    // Add keyboard shortcut to show About dialog (F1 or Ctrl+I)
    mainWindow.webContents.on("before-input-event", (event, input) => {
      if (input.key === "F1") {
        event.preventDefault();
        showAboutDialog();
      }
    });

    // Send autofill data to renderer
    mainWindow.webContents.once("did-finish-load", () => {
      mainWindow.webContents.send("autofill-data", {
        username: "savedUsername",
        password: "savedPassword",
      });
      // Backup open toggle if renderer configured before page load finished.
      setTimeout(() => {
        if (
          toggleConfig.locationId ||
          (Array.isArray(toggleConfig.locationIds) &&
            toggleConfig.locationIds.length > 0)
        ) {
          sendToggleSchedulesRequest(2);
        } else {
          console.log(
            "ℹ️ Toggle config not ready yet; waiting for renderer setToggleConfig",
          );
        }
      }, 3000);
    });

    mainWindow.on("closed", () => {
      mainWindow = null;
    });
    return;
  }

  // Production mode: Check if domain is configured
  const savedDomain = getSavedDomain();

  if (!savedDomain) {
    // No domain configured, show settings page
    console.log("📝 No domain configured, showing settings page");
    createSettingsWindow();
    return;
  }

  // Domain is configured, load the main application
  const url = getConfiguredURL();

  // Create the browser window in fullscreen mode
  mainWindow = new BrowserWindow({
    width: 1920,
    height: 1080,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      preload: path.join(__dirname, "preload.js"),
      // Allow autoplay in media elements
      autoplayPolicy: "no-user-gesture-required",
      backgroundThrottling: false,
    },
  });

  // Set window title with version
  mainWindow.setTitle(`Promo Media v${appVersion}`);

  // Load the URL
  mainWindow.loadURL(url);
  attachTextContextMenu(mainWindow.webContents);

  // Open DevTools (optional - remove this line if you don't want DevTools)
  // mainWindow.webContents.openDevTools();

  // Add keyboard shortcut to show About dialog (F1 or Ctrl+I)
  mainWindow.webContents.on("before-input-event", (event, input) => {
    if (
      input.key === "F1" ||
      (input.control && input.key.toLowerCase() === "i")
    ) {
      event.preventDefault();
      showAboutDialog();
    }
  });

    // Send autofill data to renderer
    mainWindow.webContents.once("did-finish-load", () => {
      mainWindow.webContents.send("autofill-data", {
        username: "savedUsername",
        password: "savedPassword",
      });
      // Backup open toggle if renderer configured before page load finished.
      setTimeout(() => {
        if (
          toggleConfig.locationId ||
          (Array.isArray(toggleConfig.locationIds) &&
            toggleConfig.locationIds.length > 0)
        ) {
          sendToggleSchedulesRequest(2);
        } else {
          console.log(
            "ℹ️ Toggle config not ready yet; waiting for renderer setToggleConfig",
          );
        }
      }, 3000);
    });

    mainWindow.on("closed", () => {
      mainWindow = null;
    });
  }

// Brings the window in front of every other window (new order, or a second start of the app).
// Windows does not let an app in the background simply take the front; it only flashes the
// taskbar button. A window that is "always on top" for a moment is put in front anyway, and
// after that other windows can cover it again as usual. Same as the Tauri app (lib.rs show_window).
let releaseOnTop = null;
function focusWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }

  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.setAlwaysOnTop(true, "screen-saver");
  mainWindow.show();
  mainWindow.moveTop();
  mainWindow.focus();
  if (!mainWindow.isFocused()) {
    mainWindow.flashFrame(true);
    mainWindow.once("focus", () => mainWindow && !mainWindow.isDestroyed() && mainWindow.flashFrame(false));
  }

  clearTimeout(releaseOnTop);
  releaseOnTop = setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setAlwaysOnTop(false);
  }, 1500);
}

// Function to show About/Version dialog
function showAboutDialog() {
  const productName = app.getName();
  const version = app.getVersion();
  const electronVersion = process.versions.electron;
  const chromeVersion = process.versions.chrome;
  const nodeVersion = process.versions.node;

  dialog
    .showMessageBox(mainWindow || null, {
      type: "info",
      title: "About",
      message: `${productName}`,
      detail:
        `Version: ${version}\n\n` +
        `Electron: ${electronVersion}\n` +
        `Chrome: ${chromeVersion}\n` +
        `Node.js: ${nodeVersion}\n\n` +
        `To check for updates, the app automatically checks on startup and every 4 hours.`,
      buttons: ["Check for Updates", "OK"],
      defaultId: 1,
      cancelId: 1,
    })
    .then((result) => {
      if (result.response === 0) {
        // User clicked "Check for Updates"
        console.log("🔍 Manual update check triggered");
        autoUpdater.checkForUpdates().catch((err) => {
          console.error("❌ Manual update check failed:", err);
          const errorMessage = err.message || err.toString();
          dialog.showMessageBox(mainWindow || null, {
            type: "error",
            title: "Update Check Failed",
            message: "Unable to check for updates",
            detail:
              `Error: ${errorMessage}\n\n` +
              `Check the console (F12) for more details.\n` +
              `Common issues:\n` +
              `• GitHub API access\n` +
              `• Network connectivity\n` +
              `• Firewall blocking`,
            buttons: ["OK"],
          });
        });
      }
    });
}

// Configure auto-updater - FULLY AUTOMATIC
autoUpdater.autoDownload = true; // Automatically download updates
autoUpdater.autoInstallOnAppQuit = true; // Auto-install on app quit

// Configure update server (GitHub)
if (app.isPackaged) {
  // electron-updater automatically detects GitHub provider from package.json
  // For private repos, it uses GitHub API which requires authentication
  console.log("📦 App is packaged, update server configured from package.json");
  try {
    const feedURL = autoUpdater.getFeedURL();
    console.log("📦 Update server URL:", feedURL);
  } catch (err) {
    console.log("📦 Update server will be auto-detected from GitHub");
  }
} else {
  console.log("⚠️ App is not packaged, update checks disabled in development");
}

// Set cache directory to user data directory to avoid temp file permission issues
if (app.isPackaged) {
  try {
    const userDataPath = app.getPath("userData");
    const cacheDir = path.join(userDataPath, "update-cache");
    // Ensure cache directory exists
    if (!fs.existsSync(cacheDir)) {
      fs.mkdirSync(cacheDir, { recursive: true });
    }
    // electron-updater will use this automatically, but we can set it explicitly if needed
  } catch (error) {
    console.warn("⚠️ Failed to set up update cache directory:", error.message);
  }
}

// Auto-updater event handlers
autoUpdater.on("checking-for-update", () => {
  console.log("🔍 Checking for updates...");
});

autoUpdater.on("update-available", (info) => {
  console.log("✅ Update available:", info.version);
  // Automatically download - no user prompt needed
  console.log("📥 Automatically downloading update...");

  // Update window title to show update is downloading (non-intrusive)
  if (mainWindow) {
    mainWindow.setTitle(
      `Promo Media v${appVersion} - Update available, downloading...`,
    );
  }

  // Send to renderer if needed
  if (mainWindow) {
    mainWindow.webContents.send("update-available", info);
  }
});

autoUpdater.on("update-not-available", (info) => {
  console.log("ℹ️ Update not available. Current version is latest.");
  if (mainWindow) {
    mainWindow.webContents.send("update-not-available");
  }
});

autoUpdater.on("error", (err) => {
  console.error("❌ Error in auto-updater:", err);
  console.error("❌ Error details:", JSON.stringify(err, null, 2));

  // Don't show temp file errors to users - they're usually non-critical
  if (
    err.message &&
    err.message.includes("temp") &&
    err.message.includes("write")
  ) {
    console.warn("⚠️ Temp file write error (non-critical):", err.message);
    return; // Silently ignore temp file write errors
  }

  // As the Tauri app: with the shipped screens a failed check is only logged (no box to click,
  // e.g. when the PC starts before the internet is up); the next check runs in 4 hours.
  if (localAdmin.enabled()) return;

  // Show detailed error to user
  const errorMessage = err.message || err.toString();
  const errorDetails = err.stack || "";

  dialog.showMessageBox(mainWindow || null, {
    type: "error",
    title: "Update Check Failed",
    message: "Unable to check for updates",
    detail:
      `Error: ${errorMessage}\n\n` +
      `This could be due to:\n` +
      `• Network connectivity issues\n` +
      `• Firewall blocking GitHub\n` +
      `• GitHub API rate limiting\n` +
      `• Repository access issues\n\n` +
      `Check the console for more details.`,
    buttons: ["OK"],
  });

  if (mainWindow) {
    mainWindow.webContents.send("update-error", err.message);
  }
});

autoUpdater.on("download-progress", (progressObj) => {
  const message = `Download speed: ${progressObj.bytesPerSecond} - Downloaded ${progressObj.percent}% (${progressObj.transferred}/${progressObj.total})`;
  console.log("📥 Download progress:", message);

  // Update window title with progress (non-intrusive)
  if (mainWindow) {
    const percent = Math.round(progressObj.percent);
    mainWindow.setTitle(`Promo Media - Downloading update ${percent}%`);
  }

  if (mainWindow) {
    mainWindow.webContents.send("download-progress", progressObj);
  }
});

autoUpdater.on("update-downloaded", (info) => {
  console.log("✅ Update downloaded:", info.version);
  pendingUpdate = info.version;

  // As the Tauri app (src-tauri/src/updater.rs): found right after the app started (usually the
  // PC was just switched on, nobody is working yet): install and reopen now. A PC that is only
  // ever switched off would otherwise not get updates.
  if (Date.now() - startedAt < INSTALL_AT_START_MS) {
    console.log("⬆️ Update found at start: installing now");
    setImmediate(() => autoUpdater.quitAndInstall(false, true));
    return;
  }

  // The shipped screens show the same small notice as the Tauri app (UpdateNotice.tsx)
  if (localAdmin.enabled()) {
    if (mainWindow) mainWindow.webContents.send("promo-update-ready", info.version);
    return;
  }

  // Restore window title
  if (mainWindow) {
    mainWindow.setTitle(
      `Promo Media v${appVersion} - Update ready, will install on restart`,
    );
  }

  // Show non-blocking notification (optional - can be removed for completely silent updates)
  // Update will install automatically when app quits (autoInstallOnAppQuit = true)
  console.log(
    "✅ Update ready. Will install automatically when application closes.",
  );

  // Optional: Show a brief notification (non-blocking)
  if (mainWindow) {
    dialog
      .showMessageBox(mainWindow, {
        type: "info",
        title: "Update Ready",
        message: `Update ${info.version} downloaded successfully!`,
        detail:
          "The update will be installed automatically when you close the application.",
        buttons: ["OK"],
      })
      .catch(() => {
        // Ignore if window is closed
      });
  }

  if (mainWindow) {
    mainWindow.webContents.send("update-downloaded", info);
  }
});

// IPC handlers for update control
ipcMain.handle("check-for-updates", async () => {
  try {
    const result = await autoUpdater.checkForUpdates();
    return { success: true, updateInfo: result?.updateInfo };
  } catch (error) {
    // Silently handle temp file write errors - they're non-critical
    if (
      error.message &&
      error.message.includes("temp") &&
      error.message.includes("write")
    ) {
      console.warn(
        "⚠️ Update check failed due to temp file issue (non-critical)",
      );
      return {
        success: false,
        error: "Temp file access issue - updates may not be available",
      };
    }
    console.error("Error checking for updates:", error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle("download-update", async () => {
  try {
    await autoUpdater.downloadUpdate();
    return { success: true };
  } catch (error) {
    // Silently handle temp file write errors
    if (
      error.message &&
      error.message.includes("temp") &&
      error.message.includes("write")
    ) {
      console.warn("⚠️ Update download failed due to temp file issue");
      return {
        success: false,
        error: "Temp file access issue - cannot download update",
      };
    }
    console.error("Error downloading update:", error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle("install-update", () => {
  autoUpdater.quitAndInstall(false, true);
  return { success: true };
});

// IPC handlers for settings page
ipcMain.handle("save-domain", async (event, domain) => {
  try {
    const cleanedDomain = saveDomain(domain);
    return { success: true, domain: cleanedDomain };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("get-saved-domain", async () => {
  return getSavedDomain();
});

ipcMain.handle("get-app-version", async () => {
  return {
    version: app.getVersion(),
    name: app.getName(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  };
});

ipcMain.handle("show-about", async () => {
  showAboutDialog();
  return { success: true };
});

// Native notification sound: loop until stop-notification-sound is invoked
let notificationStopRequested = false;
let notificationLoopPromise = null;
let currentNotificationProcess = null; // so we can kill it for instant stop

function resolveNotificationSoundPath(src) {
  let filePath =
    src && typeof src === "string" && src.trim().length > 0
      ? src.trim()
      : "ringtone.mp3";

  if (!path.isAbsolute(filePath)) {
    filePath = path.join(__dirname, filePath);
  }

  if (!filePath.includes(".asar")) return filePath;

  const tempDir = app.getPath("temp");
  const baseName = path.basename(filePath);
  const tempPath = path.join(tempDir, `promo-media-${baseName}`);
  try {
    fs.copyFileSync(filePath, tempPath);
  } catch (e) {
    throw e;
  }
  return tempPath;
}

// Play one time; on Windows use spawn so we can kill the process for instant stop
function playNotificationFileOnce(pathToPlay) {
  if (process.platform === "win32") {
    const escapedPath = pathToPlay.replace(/'/g, "''");
    const script =
      `Add-Type -AssemblyName presentationCore; $p = New-Object system.windows.media.mediaplayer; $p.Open('${escapedPath}'); $p.Volume = 1; $p.Play(); Start-Sleep -Milliseconds 500; while ($p.Position -lt $p.NaturalDuration.TimeSpan -and $p.Source) { Start-Sleep -Milliseconds 200 }; Exit`;
    return new Promise((resolve, reject) => {
      const child = spawn("powershell", ["-NoProfile", "-Command", script], {
        stdio: "ignore",
        windowsHide: true,
      });
      currentNotificationProcess = child;
      child.on("error", (err) => {
        currentNotificationProcess = null;
        reject(err);
      });
      child.on("exit", (code, signal) => {
        currentNotificationProcess = null;
        resolve();
      });
    });
  }
  return sound.play(pathToPlay);
}

ipcMain.handle("play-notification-sound", async (event, src) => {
  try {
    const deviceId = getSavedNotificationOutputDevice();
    console.log("[notification-sound] play requested, saved deviceId:", deviceId ?? "(none)", "mainWindow:", !!mainWindow, "destroyed:", mainWindow?.isDestroyed());

    // If user chose a specific output device, play from renderer (so setSinkId is used)
    if (deviceId && mainWindow && !mainWindow.isDestroyed()) {
      const fileName =
        src && typeof src === "string" && src.trim().length > 0
          ? src.trim()
          : "ringtone.mp3";
      console.log("[notification-sound] sending to renderer with deviceId:", deviceId, "src:", `app://${fileName}`);
      mainWindow.webContents.send("play-notification-with-device", {
        deviceId,
        src: `app://${fileName}`,
      });
      return { success: true };
    }

    if (!deviceId) console.log("[notification-sound] no device saved, using main process (default output)");
    if (!mainWindow?.isDestroyed?.()) console.log("[notification-sound] mainWindow missing or destroyed, using main process");

    notificationStopRequested = true;
    if (notificationLoopPromise) await notificationLoopPromise;

    const pathToPlay = resolveNotificationSoundPath(src);
    notificationStopRequested = false;

    notificationLoopPromise = (async () => {
      while (!notificationStopRequested) {
        await playNotificationFileOnce(pathToPlay);
        if (notificationStopRequested) break;
      }
      notificationLoopPromise = null;
    })();

    return { success: true };
  } catch (err) {
    notificationLoopPromise = null;
    return {
      success: false,
      error: err && err.message ? err.message : String(err),
    };
  }
});

ipcMain.handle("stop-notification-sound", async () => {
  notificationStopRequested = true;
  if (currentNotificationProcess) {
    currentNotificationProcess.kill();
    currentNotificationProcess = null;
  }
  if (notificationLoopPromise) await notificationLoopPromise;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("stop-notification");
  }
  return { success: true };
});

ipcMain.handle("set-notification-output-device", async (event, deviceId) => {
  console.log("[notification-sound] set output device:", typeof deviceId === "string" ? deviceId || "(default)" : deviceId);
  return { success: saveNotificationOutputDevice(deviceId) };
});

ipcMain.handle("get-notification-output-device", async () => {
  return getSavedNotificationOutputDevice();
});

// Toggle schedules config - set from renderer (Next.js) via IPC
ipcMain.handle("set-toggle-config", async (_event, payload = {}) => {
  const { url, locationId, locationIds, dashboardToken } = payload;

  toggleConfig = {
    url: url || toggleConfig.url || getToggleSchedulesDefaultUrl(),
    locationId:
      typeof locationId === "number" ? locationId : toggleConfig.locationId,
    locationIds:
      Array.isArray(locationIds) && locationIds.length > 0
        ? locationIds
        : toggleConfig.locationIds,
    dashboardToken: dashboardToken || toggleConfig.dashboardToken,
  };

  persistToggleConfig();

  console.log(
    "✅ Toggle config updated:",
    JSON.stringify({
      url: toggleConfig.url,
      locationId: toggleConfig.locationId,
      locationIds: toggleConfig.locationIds,
      hasDashboardToken: !!toggleConfig.dashboardToken,
    }),
  );

  sendToggleSchedulesRequest(2);
  return { success: true, config: toggleConfig };
});

ipcMain.handle("toggle-schedules", async (_event, payload = {}) => {
  const { status, url, locationId, locationIds, dashboardToken, storeOnly } =
    payload;

  if (url || locationId || locationIds || dashboardToken) {
    toggleConfig = {
      url: url || toggleConfig.url || getToggleSchedulesDefaultUrl(),
      locationId:
        typeof locationId === "number" ? locationId : toggleConfig.locationId,
      locationIds:
        Array.isArray(locationIds) && locationIds.length > 0
          ? locationIds
          : toggleConfig.locationIds,
      dashboardToken: dashboardToken || toggleConfig.dashboardToken,
    };
    persistToggleConfig();
  }

  // storeOnly = just remember the config (used for the close-on-quit request).
  if (storeOnly || ![0, 1, 2].includes(Number(status))) {
    return { success: true, stored: true, config: toggleConfig };
  }

  sendToggleSchedulesRequest(Number(status));
  return { success: true };
});

ipcMain.on("settings-saved", () => {
  // Close settings window and create main window
  if (settingsWindow) {
    settingsWindow.close();
    settingsWindow = null;
  }

  // Create main window with the saved domain
  if (!mainWindow) {
    createWindow();
  } else {
    // Reload main window with new domain
    const url = getConfiguredURL();
    mainWindow.loadURL(url);
    mainWindow.focus();
  }
});

ipcMain.on("settings-cancelled", () => {
  // If no domain is configured and user cancels, quit the app
  const savedDomain = getSavedDomain();
  if (!savedDomain) {
    console.log("📝 No domain configured and user cancelled, quitting app");
    app.quit();
  } else {
    // Just close settings window
    if (settingsWindow) {
      settingsWindow.close();
      settingsWindow = null;
    }
  }
});

// This method will be called when Electron has finished initialization
app.whenReady().then(async () => {
  if (!isFirstCopy) return; // a second copy only showed the first one (second-instance)

  // Hand this PC over to the Tauri app when its release asks for it (move-to-tauri.js).
  // Before any window: no order on screen, no store closed. On any failure this app opens as usual.
  const move = await moveToTauri.run();
  if (move.moved) {
    // The Tauri app starts with Windows now; this app no longer needs to
    if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: false, args: ["--autostart"] });
    app.exit(0);
    return;
  }

  // As the Tauri app: open when Windows starts, so a shop PC needs nobody to start it.
  // Set again at every start, so it comes back if it was removed. Not for development runs.
  if (app.isPackaged) {
    app.setLoginItemSettings({ openAtLogin: true, args: ["--autostart"] });
  }

  loadPersistedToggleConfig();
  localAdmin.install({
    listPrinters: () => listPrinters(null, { all: true }),
    printPdf: handlePrint,
    printEscPos: printEscPosJob,
    focusWindow,
    updateReady: () => pendingUpdate,
    installUpdate: () => {
      if (pendingUpdate) setImmediate(() => autoUpdater.quitAndInstall(false, true));
    },
  });
  // Register custom protocol for local files - must be done before creating windows
  protocol.registerFileProtocol("app", (request, callback) => {
    const filePath = request.url.replace("app://", "");
    const normalizedPath = path.normalize(path.join(__dirname, filePath));

    // Check if file exists
    fs.access(normalizedPath, fs.constants.F_OK, (err) => {
      if (err) {
        callback({ error: -6 }); // FILE_NOT_FOUND
      } else {
        callback({ path: normalizedPath });
      }
    });
  });

  createWindow();
  move.close();

  // Check for updates on app start (only in production, not in development)
  if (!app.isPackaged) {
    console.log("⚠️ Auto-updater disabled in development mode");
  } else {
    // Check for updates 5 seconds after app starts (with error handling)
    setTimeout(() => {
      autoUpdater.checkForUpdates().catch((err) => {
        // Silently handle temp file errors
        if (
          err.message &&
          err.message.includes("temp") &&
          err.message.includes("write")
        ) {
          console.warn(
            "⚠️ Update check failed due to temp file issue (non-critical)",
          );
          return;
        }
        console.error("❌ Failed to check for updates:", err.message);
      });
    }, 5000);

    // Check for updates every 4 hours (with error handling)
    setInterval(
      () => {
        autoUpdater.checkForUpdates().catch((err) => {
          // Silently handle temp file errors
          if (
            err.message &&
            err.message.includes("temp") &&
            err.message.includes("write")
          ) {
            console.warn(
              "⚠️ Update check failed due to temp file issue (non-critical)",
            );
            return;
          }
          console.error("❌ Failed to check for updates:", err.message);
        });
      },
      4 * 60 * 60 * 1000,
    );
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

// Quit when all windows are closed
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

// Toggle-all-schedules API: POST on app open (status 2) and on app close (status 0)
function getToggleSchedulesDefaultUrl() {
  const savedDomain = getSavedDomain();
  const domain = savedDomain || (app.isPackaged ? "grillboss.gr" : "localhost:3000");
  const lower = domain.toLowerCase();
  const protocol =
    lower.startsWith("localhost") || lower.startsWith("127.0.0.1")
      ? "http"
      : "https";
  return `${protocol}://${domain}/api/admin/toggle-schedule`;
}

// Dynamic config that can be set from the renderer (Next.js) via IPC
let toggleConfig = {
  url: null,
  locationId: null,
  locationIds: null,
  dashboardToken: null,
};

// Remember the last known URL + store ids across restarts so closing the app
// still closes every store even before the web app syncs again. The token is
// never written to disk.
function toggleConfigFilePath() {
  return path.join(app.getPath("userData"), "toggle-config.json");
}

function persistToggleConfig() {
  try {
    fs.writeFileSync(
      toggleConfigFilePath(),
      JSON.stringify({
        url: toggleConfig.url,
        locationIds: toggleConfig.locationIds,
      }),
    );
  } catch (error) {
    console.warn("⚠️ Could not save toggle config:", error.message);
  }
}

function loadPersistedToggleConfig() {
  try {
    const saved = JSON.parse(fs.readFileSync(toggleConfigFilePath(), "utf8"));
    if (Array.isArray(saved.locationIds) && saved.locationIds.length > 0) {
      toggleConfig.locationIds = saved.locationIds;
    }
    if (saved.url && !toggleConfig.url) {
      toggleConfig.url = saved.url;
    }
  } catch {
    // no saved config yet
  }
}

function resolveToggleLocationIds(locationIdOverride, locationIdsOverride) {
  if (Array.isArray(locationIdsOverride) && locationIdsOverride.length > 0) {
    return locationIdsOverride
      .map((id) => Number(id))
      .filter((id) => Number.isFinite(id) && id > 0);
  }

  if (Array.isArray(toggleConfig.locationIds) && toggleConfig.locationIds.length > 0) {
    return toggleConfig.locationIds;
  }

  const singleId = locationIdOverride ?? toggleConfig.locationId ?? 1;
  return [singleId];
}

function sendToggleSchedulesRequest(
  status,
  url,
  locationId,
  locationIds,
  onDone,
) {
  const targetUrl = url || toggleConfig.url || getToggleSchedulesDefaultUrl();
  const targetLocationIds = resolveToggleLocationIds(locationId, locationIds);

  if (!targetUrl) {
    console.warn("⚠️ No toggle schedules URL configured, skipping request");
    if (onDone) onDone();
    return;
  }

  if (targetLocationIds.length === 0) {
    console.warn(
      `⚠️ No location ids configured, skipping toggle status=${status}`,
    );
    if (onDone) onDone();
    return;
  }

  const body = JSON.stringify({
    status,
    location_ids: targetLocationIds,
    admin_location_ids: targetLocationIds,
  });

  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch (error) {
    console.error("⚠️ Invalid toggle schedules URL:", targetUrl, error.message);
    if (onDone) onDone();
    return;
  }

  const isHttps = parsed.protocol === "https:";
  const transport = isHttps ? https : http;
  const port = parsed.port
    ? Number(parsed.port)
    : isHttps
      ? 443
      : 80;

  const headers = {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  };

  if (toggleConfig.dashboardToken) {
    headers["X-Dashboard-Token"] = toggleConfig.dashboardToken;
  }

  const options = {
    hostname: parsed.hostname,
    port,
    path: `${parsed.pathname}${parsed.search}`,
    method: "POST",
    headers,
  };

  console.log(
    `🕒 Sending toggle schedules status=${status} to ${targetUrl} locations=${JSON.stringify(targetLocationIds)}`,
  );

  const executeRequest = () => {
    const req = transport.request(options, (res) => {
      let responseData = "";
      res.on("data", (chunk) => {
        responseData += chunk.toString();
      });
      res.on("end", () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          console.log(
            `✅ Toggle schedules status=${status} ok (${res.statusCode})`,
          );
        } else {
          console.error(
            `❌ Toggle schedules status=${status} failed (${res.statusCode}): ${responseData}`,
          );
        }
        if (onDone) onDone();
      });
    });
    req.on("error", (error) => {
      console.error(
        `❌ Toggle schedules status=${status} request error:`,
        error.message,
      );
      if (onDone) onDone();
    });
    req.setTimeout(8000, () => {
      req.destroy();
      console.error(`❌ Toggle schedules status=${status} request timed out`);
      if (onDone) onDone();
    });
    req.write(body);
    req.end();
  };

  // Upstream admin endpoint requires authenticated admin session cookie.
  // Pull cookies from the current Electron session and forward them.
  const cookieSource = mainWindow?.webContents?.session || session.defaultSession;
  cookieSource.cookies
    .get({ url: targetUrl })
    .then((cookies) => {
      if (cookies.length > 0) {
        headers.Cookie = cookies
          .map((c) => `${c.name}=${c.value}`)
          .join("; ");
      }
      executeRequest();
    })
    .catch((error) => {
      console.warn("⚠️ Failed to read Electron cookies for toggle request:", error.message);
      executeRequest();
    });
}

let isClosingWithRequest = false;
app.on("before-quit", (event) => {
  if (isClosingWithRequest) return;
  // The local admin screens close the stores themselves before the window closes
  if (localAdmin.enabled()) return;
  event.preventDefault();
  isClosingWithRequest = true;
  // Notify API that the app is closing (status 0)
  sendToggleSchedulesRequest(0, null, null, null, () => app.quit());
});

// Shared print function for both print-pdf and print-invoice
async function handlePrint(options) {
  const {
    pdfData,
    silent = true,
    printBackground,
    deviceName,
    paperSize,
  } = options;

  try {
    console.log(
      "🖨️ Print request received - Full options:",
      JSON.stringify(options, null, 2),
    );
    console.log(
      "🖨️ Extracted deviceName:",
      deviceName,
      "(type:",
      typeof deviceName,
      ")",
    );
    console.log(
      "🖨️ Extracted paperSize:",
      paperSize,
      "(type:",
      typeof paperSize,
      ")",
    );

    // Convert base64 to buffer
    const pdfBuffer = Buffer.from(pdfData, "base64");

    // Create temporary file
    const tempDir = app.getPath("temp");
    const tempFilePath = path.join(tempDir, `invoice-${Date.now()}.pdf`);

    // Write PDF to temp file
    fs.writeFileSync(tempFilePath, pdfBuffer);
    console.log("📄 PDF saved to temp file:", tempFilePath);
    console.log("📄 PDF file size:", pdfBuffer.length, "bytes");

    // Check PDF dimensions by reading the PDF header
    // PDF pages are defined in the PDF structure, but we can at least verify it's a valid PDF
    const pdfHeader = pdfBuffer.slice(0, 8).toString("ascii");
    console.log("📄 PDF header:", pdfHeader);

    // Try to extract page dimensions from PDF (basic check)
    // PDF uses points: 1 point = 1/72 inch
    // 80mm = 226.77 points = 3.15 inches
    // A4 = 595.28 × 842 points = 8.27 × 11.69 inches
    const pdfString = pdfBuffer.toString("latin1");
    const mediaBoxMatch = pdfString.match(
      /\/MediaBox\s*\[\s*([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)\s*\]/,
    );
    if (mediaBoxMatch) {
      const width = parseFloat(mediaBoxMatch[3]) - parseFloat(mediaBoxMatch[1]);
      const height =
        parseFloat(mediaBoxMatch[4]) - parseFloat(mediaBoxMatch[2]);
      const widthInches = width / 72;
      const heightInches = height / 72;
      const widthMm = widthInches * 25.4;
      const heightMm = heightInches * 25.4;
      console.log("📄 PDF page dimensions detected:", {
        width: `${width.toFixed(2)} points (${widthInches.toFixed(2)} in / ${widthMm.toFixed(2)} mm)`,
        height: `${height.toFixed(2)} points (${heightInches.toFixed(2)} in / ${heightMm.toFixed(2)} mm)`,
        expectedFor80mm: "226.77 points (3.15 in / 80.00 mm)",
        isCorrectWidth: Math.abs(widthMm - 80) < 5, // Allow 5mm tolerance
      });

      if (
        paperSize &&
        (paperSize.toLowerCase().includes("80mm") ||
          paperSize.toLowerCase().includes("80"))
      ) {
        if (Math.abs(widthMm - 80) >= 5) {
          console.warn(
            "⚠️ WARNING: PDF width is NOT 80mm! PDF appears to be wrong size.",
          );
          console.warn(
            "⚠️ This will cause printing issues. PDF should be 80mm (226.77 points) wide.",
          );
        }
      }
    } else {
      console.warn("⚠️ Could not extract PDF page dimensions from MediaBox");
    }

    // Prepare print options for pdf-to-printer
    const printOptions = {
      silent: silent !== false, // Use silent mode (default true)
    };

    // Only add printer name if it's provided, not empty, and not a placeholder string
    const trimmedDeviceName =
      deviceName && typeof deviceName === "string" ? deviceName.trim() : "";
    const isPlaceholder =
      trimmedDeviceName.toLowerCase() === "default printer" ||
      trimmedDeviceName.toLowerCase() === "default" ||
      trimmedDeviceName === "";

    if (trimmedDeviceName && !isPlaceholder) {
      printOptions.printer = trimmedDeviceName;
      console.log("🖨️ Using specific printer:", printOptions.printer);
    } else {
      console.log("🖨️ Using default printer (deviceName was:", deviceName, ")");
    }

    // Add paper size and thermal printer specific options
    if (paperSize) {
      const paperSizeLower = paperSize.toLowerCase();
      if (paperSizeLower.includes("80mm") || paperSizeLower.includes("80")) {
        printOptions.paper = "80mm";
        printOptions.orientation = "portrait";
        printOptions.margins = {
          marginType: "none",
        };
        console.log(
          "📄 Thermal printer configured: 80mm paper, no scaling, no margins",
        );
      } else if (paperSizeLower.includes("a4")) {
        printOptions.paper = "A4";
      } else if (paperSizeLower.includes("letter")) {
        printOptions.paper = "Letter";
      }
      console.log("📄 Paper size configured:", printOptions.paper);
    }

    console.log("🖨️ Print options:", JSON.stringify(printOptions, null, 2));

    // Print using pdf-to-printer library (direct PDF printing, more reliable)
    try {
      await ptp.print(tempFilePath, printOptions);
      console.log(
        "✅ PDF printed successfully to:",
        printOptions.printer || "default printer",
      );

      // Wait before deleting temp file to ensure print job completes
      setTimeout(() => {
        try {
          if (fs.existsSync(tempFilePath)) {
            fs.unlinkSync(tempFilePath);
            console.log(
              "🗑️ Temp file deleted after print completion:",
              tempFilePath,
            );
          }
        } catch (err) {
          console.warn("⚠️ Failed to delete temp file:", err.message);
          // File might still be in use, that's okay - OS will clean it up eventually
        }
      }, 10000); // Wait 10 seconds after print job is sent
    } catch (printError) {
      console.error("❌ Print job failed:", printError);
      console.error("   Printer:", printOptions.printer || "default");
      throw printError; // Re-throw to be caught by outer try-catch
    }
  } catch (error) {
    console.error("❌ Error printing PDF:", error);
    // The local admin screens show the error to the user
    if (options && options.rethrow) throw error;
  }
}

// Handler for printing PDFs silently (print-pdf channel)
ipcMain.on("print-pdf", async (event, options) => {
  await handlePrint(options);
});

// Handler for printing invoices (print-invoice channel)
ipcMain.on("print-invoice", async (event, options) => {
  await handlePrint(options);
});

function printEscPosRaw(base64Data, deviceName) {
  const payload = Buffer.from(base64Data || "", "base64");
  if (!payload.length) {
    return Promise.reject(new Error("ESC/POS payload is empty"));
  }

  const tempDir = app.getPath("temp");
  const binPath = path.join(tempDir, `escpos-${Date.now()}.bin`);
  const scriptPath = path.join(tempDir, "escpos-raw-print.ps1");
  fs.writeFileSync(binPath, payload);
  fs.copyFileSync(path.join(__dirname, "escpos-raw-print.ps1"), scriptPath);

  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        scriptPath,
        "-FilePath",
        binPath,
        "-PrinterName",
        deviceName || "",
      ],
      { windowsHide: true },
    );

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      fs.unlink(binPath, () => {});
      reject(error);
    });
    child.on("close", (code) => {
      fs.unlink(binPath, () => {});
      if (code === 0) {
        resolve({ success: true, printer: deviceName || "default" });
        return;
      }
      reject(
        new Error(
          (stderr || stdout || `RAW print failed with exit code ${code}`).trim(),
        ),
      );
    });
  });
}

ipcMain.handle("print-escpos", async (_event, options = {}) =>
  printEscPosJob(options.escPosData || options.data, options.deviceName),
);

async function printEscPosJob(data, deviceName) {
  try {
    if (isVirtualEscPosPrinter(deviceName)) {
      const payload = Buffer.from(data || "", "base64");
      if (!payload.length) {
        throw new Error("ESC/POS payload is empty");
      }
      const result = await printEscPosToVirtualPrinter(payload);
      console.log(
        "✅ ESC/POS sent to virtual printer:",
        result.endpoint,
        payload.length,
        "bytes",
      );
      return result;
    }

    const result = await printEscPosRaw(data, deviceName);
    console.log("✅ ESC/POS RAW job sent:", result.printer);
    return result;
  } catch (error) {
    console.error("❌ ESC/POS RAW print failed:", error);
    return {
      success: false,
      error: error && error.message ? error.message : String(error),
    };
  }
}

// Focus window handler
ipcMain.handle("focus-window", () => {
  focusWindow();
  return { success: true };
});

// Get printers handler
ipcMain.handle("get-printers", (event) => listPrinters(event));

// Windows PrinterStatus (Get-Printer) and "Use printer offline" as one word for the screens:
// ready, offline, paused, paper or error. Same values as the Tauri app (printing.rs state_of).
function printerState(printerStatus, workOffline) {
  const status = Number(printerStatus);
  if (workOffline === true || [8, 13, 24].includes(status)) return "offline";
  if (status === 1) return "paused";
  if ([4, 5, 7].includes(status)) return "paper";
  if ([2, 3, 12, 19, 21, 22, 23].includes(status)) return "error";
  return "ready";
}

// all: every printer with its state (the local admin screens show what is wrong).
// Without it, as before: only printers ready to print (the website admin screens).
async function listPrinters(event, { all = false } = {}) {
  try {
    let printers = [];
    let methodUsed = "";

    // Use PowerShell command as primary method on Windows
    if (process.platform === "win32") {
      console.log("✅ Using PowerShell command to get printers");
      methodUsed = "PowerShell Get-Printer";
      const { exec } = require("child_process");
      const { promisify } = require("util");
      const execAsync = promisify(exec);

      try {
        // Get default printer name first
        // Get-Printer has no Default field; Win32_Printer has (as GetDefaultPrinter in the Tauri app)
        const { stdout: defaultStdout } = await execAsync(
          "powershell -NoProfile -Command \"(Get-CimInstance Win32_Printer -Filter 'Default=TRUE').Name\"",
        );
        const defaultPrinterName = defaultStdout.trim();

        // Get all printers with Name and PrinterStatus only
        const { stdout } = await execAsync(
          'powershell -Command "Get-Printer | Select-Object Name, PrinterStatus, WorkOffline | ConvertTo-Json"',
        );
        const printerData = JSON.parse(stdout);

        printers = (Array.isArray(printerData) ? printerData : [printerData])
          .filter((p) => p && p.Name)
          .map((p) => ({
            name: p.Name,
            displayName: p.Name,
            description: p.PrinterStatus || "",
            printerStatus: p.PrinterStatus,
            state: printerState(p.PrinterStatus, p.WorkOffline),
            isDefault: p.Name === defaultPrinterName,
          }));
      } catch (cmdError) {
        console.error("❌ Error getting printers via PowerShell:", cmdError);
        printers = [];
      }
    }
    // Fallback to Electron API for non-Windows platforms
    else {
      const sender = event && event.sender;

      // Try using mainWindow.webContents.getPrintersAsync() first
      if (
        mainWindow &&
        mainWindow.webContents &&
        typeof mainWindow.webContents.getPrintersAsync === "function"
      ) {
        console.log("✅ Using mainWindow.webContents.getPrintersAsync()");
        methodUsed = "mainWindow.webContents.getPrintersAsync()";
        printers = await mainWindow.webContents.getPrintersAsync();
      }
      // Fallback to sender.getPrintersAsync() if mainWindow is not available
      else if (sender && typeof sender.getPrintersAsync === "function") {
        console.log("✅ Using sender.getPrintersAsync()");
        methodUsed = "sender.getPrintersAsync()";
        printers = await sender.getPrintersAsync();
      }
      // Fallback to app.getPrinters() if webContents method is not available
      else if (typeof app.getPrinters === "function") {
        console.log("✅ Using app.getPrinters() (fallback)");
        methodUsed = "app.getPrinters()";
        printers = app.getPrinters();
      }
    }

    // Log which method was used and all printers with their properties for debugging
    console.log(`\n🔍 Method used to get printers: ${methodUsed}`);
    console.log("📋 All printers found:", printers.length);
    printers.forEach((printer, index) => {
      console.log(`\nPrinter ${index + 1}:`, {
        name: printer.name,
        displayName: printer.displayName,
        description: printer.description,
        isDefault: printer.isDefault,
        options: printer.options,
        printerStatus: printer.printerStatus,
        printerState:
          printer.printerState ||
          "N/A (PowerShell only provides PrinterStatus)",
        fullPrinterObject: JSON.stringify(printer, null, 2),
      });
    });

    // Filter to only show active printers (online and accepting jobs)
    const activePrinters = printers.filter((printer) => {
      if (all) return true;
      let shouldInclude = true;
      let filterReason = "";

      // Check if printer is accepting jobs (most reliable indicator)
      if (
        printer.options &&
        printer.options["printer-is-accepting-jobs"] === false
      ) {
        shouldInclude = false;
        filterReason = "Not accepting jobs";
      }

      // Check printer state - filter out offline/error states
      if (
        shouldInclude &&
        printer.options &&
        printer.options["printer-state"]
      ) {
        const state = printer.options["printer-state"];
        // State 3 = idle/ready (active), state 5 = offline
        // On Windows: 0 = Ready, 1 = Paused, 2 = Error, 3 = Pending deletion, 4 = Paper jam, etc.
        // On Linux/CUPS: 3 = idle, 4 = processing, 5 = stopped
        // We want to include states that indicate the printer is operational
        if (typeof state === "string") {
          // String states like "idle", "processing" are good
          const lowerState = state.toLowerCase();
          if (
            lowerState.includes("offline") ||
            lowerState.includes("error") ||
            lowerState.includes("stopped") ||
            lowerState.includes("paused")
          ) {
            shouldInclude = false;
            filterReason = `State: ${state} (contains offline/error/stopped/paused)`;
          }
        } else if (typeof state === "number") {
          // Numeric states: 3 = idle (good), 4 = processing (good), 5 = stopped (bad)
          if (state === 5) {
            shouldInclude = false;
            filterReason = `State: ${state} (stopped/offline)`;
          }
        }
      }

      // For PowerShell, check PrinterStatus - only include status 0 (ready to print)
      // Status 0 = ready to print, all other statuses (including undefined/null) should be excluded
      if (shouldInclude) {
        const status = printer.printerStatus;
        // Only include if status is exactly 0 (as number or string "0")
        if (status !== 0 && status !== "0") {
          shouldInclude = false;
          filterReason = `PrinterStatus: ${printer.printerStatus} (only status 0 is ready to print)`;
        }
      }

      // Check PrinterState if available (for Electron API printers)
      if (
        shouldInclude &&
        printer.printerState !== undefined &&
        printer.printerState !== null
      ) {
        const state = printer.printerState;
        // Only include printers with state 0 (Idle) - active and ready
        // Exclude: 1 (Paused), 2 (Error), 3 (Pending deletion), 4 (Paper jam), etc.
        if (state !== 0) {
          shouldInclude = false;
          filterReason = `PrinterState: ${state} (0=Idle is active, ${state} is not active)`;
        }
      }

      // Fallback: check description string if no specific status fields
      if (shouldInclude && !printer.options && printer.description) {
        const status = printer.description.toLowerCase();
        if (
          status.includes("offline") ||
          status.includes("error") ||
          status.includes("paused") ||
          status.includes("stopped")
        ) {
          shouldInclude = false;
          filterReason = `Description contains offline/error/paused/stopped: ${printer.description}`;
        }
      }

      // Log filtering decision
      if (!shouldInclude) {
        console.log(
          `❌ Filtered out printer "${printer.name}": ${filterReason}`,
        );
      } else {
        console.log(`✅ Including printer "${printer.name}"`);
      }

      return shouldInclude; // Include printer if it passes all checks
    });

    console.log(
      `\n📊 Filtered results: ${activePrinters.length} active printer(s) out of ${printers.length} total`,
    );

    // Format printer list for the renderer process
    const printerList = activePrinters.map((printer) => ({
      name: printer.name, // Device name (used for printing)
      displayName: printer.displayName || printer.name, // Display name
      description: printer.description || "", // Optional description
      status: printer.isDefault ? "Default" : "", // Status indicator
      isDefault: printer.isDefault || false, // Whether it's the default printer
      state: printer.state || "ready",
    }));

    const alreadyListed = printerList.some((printer) =>
      isVirtualEscPosPrinter(printer.name),
    );
    if (!alreadyListed) {
      printerList.unshift({
        name: ESC_POS_VIRTUAL_PRINTER,
        displayName: "ESC/POS Virtual Printer",
        description: `${ESC_POS_VIRTUAL_HOST}:${ESC_POS_VIRTUAL_PORT}`,
        status: "",
        isDefault: false,
        state: "ready",
      });
    }

    console.log(
      "📤 Returning printer list:",
      JSON.stringify(printerList, null, 2),
    );

    // Return empty array on error - the UI will show a default option
    return printerList;
  } catch (error) {
    console.error("❌ Error getting printers:", error);
    // Return empty array on error - the UI will show a default option
    return [];
  }
}
