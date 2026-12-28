import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  screen,
  session,
  shell,
  Tray,
} from "electron";
import { ChildProcess, spawn } from "child_process";
import fs from "fs";
import http, { IncomingMessage, ServerResponse } from "http";
import net from "net";
import path from "path";
import { URL } from "url";

const APP_USER_MODEL_ID = "ai.omnistudio.desktop";
const DEFAULT_API_URL = process.env.OMNISTUDIO_API_URL || "http://127.0.0.1:8000";
const DEFAULT_DEV_UI_URL = process.env.OMNISTUDIO_DEV_UI_URL || "http://localhost:5173";
const EMBEDDED_UI_PORT = 4173;
const BG_COLOR = "#09090b";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".map": "application/json",
};

interface WindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  isMaximized?: boolean;
}

interface NotifyOptions {
  silent?: boolean;
}

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let managedApiProcess: ChildProcess | null = null;
let embeddedServer: http.Server | null = null;
let embeddedOrigin: string | null = null;
let isQuitting = false;
let shownTrayHint = false;

app.setAppUserModelId(APP_USER_MODEL_ID);

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    showMainWindow();
  });
}

function getWindowStatePath(): string {
  return path.join(app.getPath("userData"), "window-state.json");
}

function loadWindowState(): WindowState {
  const defaults: WindowState = { width: 1400, height: 900, isMaximized: false };
  try {
    const filePath = getWindowStatePath();
    if (!fs.existsSync(filePath)) return defaults;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf-8")) as Partial<WindowState>;
    const width = typeof raw.width === "number" && raw.width >= 960 ? raw.width : defaults.width;
    const height = typeof raw.height === "number" && raw.height >= 640 ? raw.height : defaults.height;
    const isMaximized = Boolean(raw.isMaximized);

    if (typeof raw.x === "number" && typeof raw.y === "number") {
      const visible = screen.getAllDisplays().some((d) => {
        const b = d.workArea;
        return (
          raw.x! + width > b.x + 80 &&
          raw.x! < b.x + b.width - 80 &&
          raw.y! + height > b.y + 40 &&
          raw.y! < b.y + b.height - 40
        );
      });
      if (visible) {
        return { width, height, x: raw.x, y: raw.y, isMaximized };
      }
    }
    return { width, height, isMaximized };
  } catch {
    return defaults;
  }
}

function saveWindowState(win: BrowserWindow): void {
  try {
    const isMaximized = win.isMaximized();
    const bounds = isMaximized ? win.getNormalBounds() : win.getBounds();
    const state: WindowState = {
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      isMaximized,
    };
    fs.mkdirSync(app.getPath("userData"), { recursive: true });
    fs.writeFileSync(getWindowStatePath(), JSON.stringify(state, null, 2), "utf-8");
  } catch {
    // Non-fatal: window state persistence failure should never block exit.
  }
}

function getAssetPath(...segments: string[]): string {
  const candidates = [
    path.join(__dirname, "..", "assets", ...segments),
    path.join(process.resourcesPath, "assets", ...segments),
    path.join(app.getAppPath(), "assets", ...segments),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function getIconPath(): string {
  if (process.platform === "win32") {
    const ico = getAssetPath("icon.ico");
    if (fs.existsSync(ico)) return ico;
  }
  return getAssetPath("icon.png");
}

function isAllowedExternalProtocol(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" || parsed.protocol === "http:" || parsed.protocol === "mailto:";
  } catch {
    return false;
  }
}

function getTrustedOrigins(): Set<string> {
  const origins = new Set<string>([
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:4173",
    "http://127.0.0.1:4173",
  ]);
  for (const raw of [DEFAULT_API_URL, DEFAULT_DEV_UI_URL, process.env.OMNISTUDIO_UI_URL, embeddedOrigin]) {
    if (!raw) continue;
    try {
      origins.add(new URL(raw).origin);
    } catch {
      // ignore invalid URL
    }
  }
  return origins;
}

function isTrustedUrl(rawUrl: string): boolean {
  if (rawUrl.startsWith("data:text/html") || rawUrl === "about:blank") return true;
  try {
    return getTrustedOrigins().has(new URL(rawUrl).origin);
  } catch {
    return false;
  }
}

function checkHttpAlive(targetUrl: string, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (!settled) {
        settled = true;
        resolve(ok);
      }
    };
    try {
      const req = http.get(targetUrl, { timeout: timeoutMs }, (res) => {
        res.resume();
        const code = res.statusCode ?? 0;
        finish(code >= 200 && code < 500);
      });
      req.on("timeout", () => {
        req.destroy();
        finish(false);
      });
      req.on("error", () => finish(false));
    } catch {
      finish(false);
    }
  });
}

function findApiRoot(): string | null {
  const candidates = [
    process.env.OMNISTUDIO_API_DIR,
    path.join(process.resourcesPath, "api"),
    path.resolve(__dirname, "..", "..", "api"),
    path.resolve(process.cwd(), "apps", "api"),
    path.resolve(process.cwd(), "..", "api"),
  ].filter((p): p is string => Boolean(p));

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "app", "main.py"))) {
      return dir;
    }
  }
  return null;
}

function findPythonExecutable(apiRoot: string): string {
  const winVenv = path.join(apiRoot, ".venv", "Scripts", "python.exe");
  if (fs.existsSync(winVenv)) return winVenv;
  const unixVenv = path.join(apiRoot, ".venv", "bin", "python");
  if (fs.existsSync(unixVenv)) return unixVenv;
  return process.platform === "win32" ? "python" : "python3";
}

async function ensureBackendApi(): Promise<boolean> {
  const healthUrl = new URL("/health", DEFAULT_API_URL).toString();
  if (await checkHttpAlive(healthUrl, 1200)) {
    return true;
  }

  if (process.env.OMNISTUDIO_AUTO_START_API === "0") {
    return false;
  }

  const apiRoot = findApiRoot();
  if (!apiRoot) {
    return false;
  }

  const parsedApi = new URL(DEFAULT_API_URL);
  const host = parsedApi.hostname || "127.0.0.1";
  const port = parsedApi.port || (parsedApi.protocol === "https:" ? "443" : "8000");
  const pythonExe = findPythonExecutable(apiRoot);

  try {
    const child = spawn(
      pythonExe,
      ["-m", "uvicorn", "app.main:app", "--host", host, "--port", port],
      {
        cwd: apiRoot,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, PYTHONUNBUFFERED: "1" },
      }
    );
    managedApiProcess = child;

    child.stdout?.on("data", (chunk: Buffer) => {
      process.stdout.write(`[api] ${chunk.toString()}`);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      process.stderr.write(`[api] ${chunk.toString()}`);
    });
    child.on("exit", (code) => {
      if (managedApiProcess === child) {
        managedApiProcess = null;
      }
      if (!isQuitting && code !== 0 && code !== null) {
        console.warn(`[desktop] Managed API process exited with code ${code}`);
      }
    });
    child.on("error", (err) => {
      console.error("[desktop] Failed to spawn API process:", err.message);
      if (managedApiProcess === child) {
        managedApiProcess = null;
      }
    });

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && managedApiProcess === child) {
      if (await checkHttpAlive(healthUrl, 1000)) {
        return true;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    return await checkHttpAlive(healthUrl, 1000);
  } catch (err) {
    console.error("[desktop] Error starting managed API:", err);
    return false;
  }
}

function stopManagedApi(): void {
  const child = managedApiProcess;
  managedApiProcess = null;
  if (!child || child.exitCode !== null || child.pid === undefined) return;

  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    // Ignore errors during teardown.
  }
}

function findWebDistDir(): string | null {
  const candidates = [
    path.join(process.resourcesPath, "web-dist"),
    path.resolve(__dirname, "..", "web-dist"),
    path.resolve(__dirname, "..", "..", "web", "dist"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "index.html"))) {
      return dir;
    }
  }
  return null;
}

function proxyHttpRequest(req: IncomingMessage, res: ServerResponse, apiBase: URL): void {
  const targetPort = Number(apiBase.port || (apiBase.protocol === "https:" ? 443 : 80));
  const proxyReq = http.request(
    {
      hostname: apiBase.hostname,
      port: targetPort,
      path: req.url || "/",
      method: req.method,
      headers: {
        ...req.headers,
        host: apiBase.host,
      },
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
      proxyRes.pipe(res, { end: true });
    }
  );
  proxyReq.on("error", (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "application/json" });
    }
    res.end(JSON.stringify({ detail: `Backend API unreachable: ${err.message}` }));
  });
  req.pipe(proxyReq, { end: true });
}

function startEmbeddedWebServer(webDistDir: string): Promise<string> {
  if (embeddedServer && embeddedOrigin) {
    return Promise.resolve(embeddedOrigin);
  }
  const rootResolved = path.resolve(webDistDir);
  const apiBase = new URL(DEFAULT_API_URL);
  const apiPort = Number(apiBase.port || (apiBase.protocol === "https:" ? 443 : 80));

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = req.url || "/";
      const pathname = reqUrl.split("?")[0];

      // Proxy API and health requests cleanly to backend (preserves SSE unbuffered streaming)
      if (pathname.startsWith("/api/") || pathname === "/health") {
        proxyHttpRequest(req, res, apiBase);
        return;
      }

      const decodedPath = decodeURIComponent(pathname === "/" ? "/index.html" : pathname);
      const safeRel = decodedPath.replace(/^[/\\]+/, "");
      let filePath = path.resolve(rootResolved, safeRel);

      if (!filePath.startsWith(rootResolved + path.sep) && filePath !== path.join(rootResolved, "index.html")) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }

      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        // SPA fallback for BrowserRouter routes (/share/:token, etc.)
        filePath = path.join(rootResolved, "index.html");
      }

      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || "application/octet-stream";
      res.writeHead(200, { "Content-Type": contentType });
      fs.createReadStream(filePath).pipe(res);
    });

    // Forward WebSocket upgrades (e.g., /api/v1/voice/duplex)
    server.on("upgrade", (req, clientSocket, head) => {
      const upstream = net.connect(apiPort, apiBase.hostname, () => {
        const lines: string[] = [`${req.method || "GET"} ${req.url || "/"} HTTP/1.1`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const name = req.rawHeaders[i];
          const value = req.rawHeaders[i + 1];
          lines.push(`${name}: ${name.toLowerCase() === "host" ? apiBase.host : value}`);
        }
        lines.push("", "");
        upstream.write(lines.join("\r\n"));
        if (head.length > 0) upstream.write(head);
        clientSocket.pipe(upstream).pipe(clientSocket);
      });
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
    });

    const onListen = (): void => {
      const addr = server.address();
      if (addr && typeof addr === "object") {
        embeddedServer = server;
        embeddedOrigin = `http://127.0.0.1:${addr.port}`;
        resolve(embeddedOrigin);
      } else {
        reject(new Error("Embedded server did not return a valid address"));
      }
    };

    server.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", onListen);
      } else {
        reject(err);
      }
    });

    server.listen(EMBEDDED_UI_PORT, "127.0.0.1", onListen);
  });
}

function stopEmbeddedWebServer(): void {
  if (embeddedServer) {
    try {
      embeddedServer.close();
    } catch {
      // ignore
    }
    embeddedServer = null;
    embeddedOrigin = null;
  }
}

function buildFallbackHtml(apiReady: boolean): string {
  const statusBadge = apiReady
    ? '<span style="color:#4ade80;">Backend API online</span>'
    : '<span style="color:#fbbf24;">Backend API offline</span>';

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>OmniStudio AI</title>
  <style>
    body { margin: 0; font-family: "Segoe UI", system-ui, sans-serif; background: ${BG_COLOR}; color: #f4f4f5;
      display: grid; place-items: center; min-height: 100vh; }
    .card { max-width: 520px; padding: 32px; border: 1px solid #27272a; border-radius: 16px;
      background: #111114; box-shadow: 0 20px 60px rgba(0,0,0,0.45); }
    h1 { margin: 0 0 12px; font-size: 22px; }
    p { margin: 8px 0; color: #a1a1aa; line-height: 1.55; font-size: 14px; }
    code { background: #18181b; color: #e4e4e7; padding: 2px 6px; border-radius: 6px; font-size: 12px; }
    a.btn { display: inline-block; margin-top: 18px; padding: 9px 16px; border-radius: 8px;
      background: #6366f1; color: white; text-decoration: none; font-weight: 600; font-size: 13px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>OmniStudio AI</h1>
    <p>Status: ${statusBadge}</p>
    <p>Could not locate a running web UI or bundled <code>web-dist/index.html</code>.</p>
    <p>In development, start the stack with <code>scripts/start-dev.ps1</code> or build the packaged frontend with <code>scripts/build-desktop.ps1</code>.</p>
    <a class="btn" href="${DEFAULT_DEV_UI_URL}">Retry Dev UI</a>
  </div>
</body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

async function resolveStartUrl(apiReady: boolean): Promise<string> {
  if (process.env.OMNISTUDIO_UI_URL) {
    return process.env.OMNISTUDIO_UI_URL;
  }

  const isDev = !app.isPackaged && process.env.OMNISTUDIO_DEV !== "0";
  if (isDev && (await checkHttpAlive(DEFAULT_DEV_UI_URL, 1200))) {
    return DEFAULT_DEV_UI_URL;
  }

  const webDist = findWebDistDir();
  if (webDist) {
    try {
      return await startEmbeddedWebServer(webDist);
    } catch (err) {
      console.error("[desktop] Failed to start embedded web server:", err);
    }
  }

  if (apiReady) {
    return DEFAULT_API_URL;
  }

  return buildFallbackHtml(apiReady);
}

function showMainWindow(): void {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

function createTray(): void {
  if (tray) return;
  const trayAsset = fs.existsSync(getAssetPath("tray-icon.png"))
    ? getAssetPath("tray-icon.png")
    : getIconPath();
  let icon = nativeImage.createFromPath(trayAsset);
  if (!icon.isEmpty() && process.platform === "win32") {
    icon = icon.resize({ width: 16, height: 16 });
  }

  tray = new Tray(icon);
  tray.setToolTip("OmniStudio AI");

  const contextMenu = Menu.buildFromTemplate([
    {
      label: "Open OmniStudio AI",
      click: () => showMainWindow(),
    },
    {
      label: "Hide",
      click: () => mainWindow?.hide(),
    },
    { type: "separator" },
    {
      label: "Start Voice",
      click: () => {
        showMainWindow();
        mainWindow?.webContents.send("omnistudio:start-voice");
      },
    },
    { type: "separator" },
    {
      label: "Quit",
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(contextMenu);
  tray.on("click", () => {
    if (!mainWindow) return;
    if (mainWindow.isVisible() && mainWindow.isFocused()) {
      mainWindow.hide();
    } else {
      showMainWindow();
    }
  });
  tray.on("double-click", () => showMainWindow());
}

function createMainWindow(startUrl: string): BrowserWindow {
  const state = loadWindowState();

  const win = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 960,
    minHeight: 640,
    title: "OmniStudio AI",
    backgroundColor: BG_COLOR,
    show: false,
    autoHideMenuBar: true,
    icon: getIconPath(),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.once("ready-to-show", () => {
    if (state.isMaximized) {
      win.maximize();
    }
    win.show();
  });

  win.on("close", (event) => {
    saveWindowState(win);
    if (!isQuitting) {
      event.preventDefault();
      win.hide();
      if (!shownTrayHint && Notification.isSupported()) {
        shownTrayHint = true;
        new Notification({
          title: "OmniStudio AI is running in the background",
          body: "Use the system tray icon to reopen or quit.",
          icon: getIconPath(),
          silent: true,
        }).show();
      }
    }
  });

  win.on("closed", () => {
    mainWindow = null;
  });

  // Open external links in the default system browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalProtocol(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  win.webContents.on("will-navigate", (event, url) => {
    if (!isTrustedUrl(url)) {
      event.preventDefault();
      if (isAllowedExternalProtocol(url)) {
        void shell.openExternal(url);
      }
    }
  });

  void win.loadURL(startUrl);
  return win;
}

function registerIpcHandlers(): void {
  ipcMain.handle(
    "omnistudio:notify",
    (_event, title: unknown, body: unknown, options?: NotifyOptions): boolean => {
      if (!Notification.isSupported()) return false;
      const safeTitle = typeof title === "string" ? title.slice(0, 120) : "OmniStudio AI";
      const safeBody = typeof body === "string" ? body.slice(0, 500) : "";
      const notification = new Notification({
        title: safeTitle,
        body: safeBody,
        silent: Boolean(options?.silent),
        icon: getIconPath(),
      });
      notification.on("click", () => showMainWindow());
      notification.show();
      return true;
    }
  );

  ipcMain.handle("omnistudio:open-external", async (_event, rawUrl: unknown): Promise<boolean> => {
    if (typeof rawUrl !== "string" || !isAllowedExternalProtocol(rawUrl)) return false;
    await shell.openExternal(rawUrl);
    return true;
  });

  ipcMain.handle("omnistudio:get-version", (): string => app.getVersion());
}

function configurePermissions(): void {
  const allowed = new Set(["media", "notifications", "clipboard-read", "display-capture"]);
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    const url = webContents.getURL();
    callback(allowed.has(permission) && isTrustedUrl(url));
  });
}

if (gotSingleInstanceLock) {
  app.whenReady().then(async () => {
    configurePermissions();
    registerIpcHandlers();
    createTray();

    const apiReady = await ensureBackendApi();
    const startUrl = await resolveStartUrl(apiReady);
    mainWindow = createMainWindow(startUrl);

    app.on("activate", () => {
      if (!mainWindow) {
        void resolveStartUrl(apiReady).then((url) => {
          mainWindow = createMainWindow(url);
        });
      } else {
        showMainWindow();
      }
    });
  });

  app.on("before-quit", () => {
    isQuitting = true;
    if (mainWindow) {
      saveWindowState(mainWindow);
    }
    stopEmbeddedWebServer();
    stopManagedApi();
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin" && isQuitting) {
      app.quit();
    }
  });
}
