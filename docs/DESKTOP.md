# OmniStudio AI — Windows Desktop App (`.exe`)

`apps/desktop` wraps OmniStudio AI in a native Windows **Electron 33** application packaged via `electron-builder` into both:

- **NSIS Installer** (`OmniStudio-AI-Setup-<version>-x64.exe`) — interactive per-user install directory picker, Desktop & Start Menu shortcuts.
- **Portable Executable** (`OmniStudio-AI-Portable-<version>-x64.exe`) — standalone single `.exe` requiring no installation.

## Features

- **Single-instance lock**: Re-launching focuses the existing window instead of opening duplicate instances.
- **Dark-first startup (`#09090b`)**: Window stays hidden until `ready-to-show` to prevent white flashes; bounds and maximized state persist in `%APPDATA%\OmniStudio AI\window-state.json`.
- **Automatic backend detection & lifecycle**:
  - Checks `http://127.0.0.1:8000/health` on launch.
  - If unreachable (and `OMNISTUDIO_AUTO_START_API` is not `"0"`), locates `apps/api/.venv/Scripts/python.exe` and starts `uvicorn app.main:app` hidden in the background, waiting up to 20s for `/health`.
  - Terminates only the API process it spawned on quit (`taskkill /T /F` on Windows so no orphaned workers stay bound to port `8000`).
- **Embedded frontend + proxy server**: When packaged (`web-dist/index.html` bundled via `extraResources`), serves the built React SPA on `http://127.0.0.1:4173` (matching FastAPI `extra_cors_origins`), avoiding `file://` path issues, preserving `BrowserRouter` routes (e.g. `/share/:token`), streaming SSE unbuffered, and forwarding WebSocket upgrades (`/api/v1/voice/duplex`).
- **System tray icon**: Includes **Open OmniStudio AI**, **Hide**, **Start Voice**, and **Quit** actions. Closing the main window minimizes to tray so background jobs and voice remain responsive.
- **Native Windows notifications**: IPC-backed toast notifications using AppUserModelID `ai.omnistudio.desktop`; clicking focuses the app.
- **Safe external links**: `http:`, `https:`, and `mailto:` links outside trusted local origins open in the default system browser.
- **Sandboxed preload bridge**: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`.

## Building the Windows Executables

### Recommended One-Click Build

```powershell
powershell -ExecutionPolicy Bypass -File scripts/build-desktop.ps1
```

Steps executed:
1. Builds `apps/web` (`npm run build:web`).
2. Copies `apps/web/dist/*` into `apps/desktop/web-dist/`.
3. Regenerates icons in `apps/desktop/assets/` if `icon.ico` is missing.
4. Compiles `apps/desktop/src/*.ts` -> `apps/desktop/dist/*.js`.
5. Runs `npm run dist:win` (`electron-builder --win --x64 --config electron-builder.yml`).

Output artifacts appear in `apps/desktop/release/`:
- `apps/desktop/release/OmniStudio-AI-Setup-1.0.0-x64.exe`
- `apps/desktop/release/OmniStudio-AI-Portable-1.0.0-x64.exe`

Use `-SkipWebBuild` to reuse an existing `apps/web/dist` directory:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/build-desktop.ps1 -SkipWebBuild
```

### Development Mode

Start the backend & Vite dev server (`scripts/start-dev.ps1`), then run:

```powershell
npm run dev:desktop
```

In development (`!app.isPackaged`), Electron loads `http://localhost:5173` when reachable, falling back to `apps/desktop/web-dist`, `apps/web/dist`, or `http://127.0.0.1:8000`.

### Regenerating Icons

Icon assets live in `apps/desktop/assets/` (`icon.svg`, `icon.png`, `tray-icon.png`, multi-size `icon.ico`). Regenerate them at any time with Python Pillow:

```powershell
.\apps\api\.venv\Scripts\python.exe apps\desktop\scripts\generate_icons.py
```

## Preload IPC Contract (`window.omnistudioDesktop`)

`apps/desktop/src/preload.ts` exposes:

```ts
interface OmniStudioDesktopAPI {
  readonly isDesktop: true;
  notify: (title: string, body: string, options?: { silent?: boolean }) => Promise<boolean>;
  openExternal: (url: string) => Promise<boolean>;
  getVersion: () => Promise<string>;
  onStartVoice: (callback: () => void) => () => void; // returns unsubscribe function
}
```

## Environment Variable Overrides

| Variable | Default | Purpose |
| --- | --- | --- |
| `OMNISTUDIO_DEV` | auto | Set to `"0"` to test bundled `web-dist` behavior while unpackaged. |
| `OMNISTUDIO_API_URL` | `http://127.0.0.1:8000` | Backend FastAPI base URL for health checks and proxying. |
| `OMNISTUDIO_AUTO_START_API` | enabled | Set to `"0"` to disable automatic spawning of local Python API. |
| `OMNISTUDIO_API_DIR` | auto-detected | Explicit path to `apps/api` when launching the packaged `.exe` from another folder. |
| `OMNISTUDIO_UI_URL` | auto-detected | Override UI URL completely (e.g. pointing desktop shell at a Docker or LAN server). |

## Connecting Packaged `.exe` to a Remote or Docker Backend

To use the desktop `.exe` as a thin client against the Docker Compose stack or a LAN server:

```powershell
$env:OMNISTUDIO_API_URL = "http://localhost:8000"
$env:OMNISTUDIO_AUTO_START_API = "0"
.\OmniStudio-AI-Portable-1.0.0-x64.exe
```

## Troubleshooting

- **Windows SmartScreen warning**: Unsigned local builds trigger SmartScreen ("More info" -> "Run anyway"). Set `CSC_LINK` and `CSC_KEY_PASSWORD` environment variables before `dist:win` to code-sign production releases.
- **Fallback status screen shown**: Either neither Vite (`:5173`) nor bundled `web-dist/index.html` was found. Run `scripts/start-dev.ps1` (dev) or `scripts/build-desktop.ps1` (packaged).
- **Port `4173` already in use**: The embedded loopback server automatically falls back to an ephemeral `127.0.0.1` port.
- **Port `8000` still occupied after crash**: Check with `netstat -ano | findstr :8000` and terminate the stale PID via `taskkill /PID <pid> /T /F`.
- **Microphone / Camera / Screen Share permissions**: Trusted local origins (`5173`, `4173`, `8000`) are auto-approved for `media`, `notifications`, `clipboard-read`, and `display-capture` inside Electron.
