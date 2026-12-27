# mailogin-mcp

MCP (Model Context Protocol) server for **MaiLogin** antidetect desktop browser (`antibrowser`).

Provides **35 MCP tools** to manage browser profiles, Android emulators, and proxies via MaiLogin's local SQLite WAL database & Local HTTP API (`127.0.0.1:50325`), and automate uniformly across:
- **Chromium C++** (`Fingerprint Chromium`) via raw **CDP** (`WebSocket` + HTTP)
- **Camoufox (`firefox`)** via **W3C WebDriver BiDi** (`navigator.webdriver === false`)
- **Android Emulators** via **AVD / `emulator` / `adb` / `uiautomator`** (including auto-attach to emulators launched from the MaiLogin UI)

Zero heavy browser-automation dependencies (no Playwright/Puppeteer required — uses Node.js 24 built-in `node:sqlite`, `fetch`, and `WebSocket`).

---

## Requirements

- **Node.js >= 24** (for built-in `node:sqlite` and global `WebSocket`)
- **MaiLogin** running locally with Local API enabled (default `http://127.0.0.1:50325`)
- For Chromium automation: **Fingerprint Chromium C++** installed in MaiLogin Settings + **Auto CDP on Launch** enabled
- For Camoufox automation: **Camoufox** installed + `scripts/mailogin-camoucat-wrapper` configured as `firefox_browser_path`
- For Android automation: **Android SDK** (`~/Android/Sdk` with `emulator`, `platform-tools/adb`, and a system image such as `android-34`) + `/dev/kvm` on Linux. *(Optional: install **ADBKeyboard** `com.android.adbkeyboard/.AdbIME` on the emulator for Vietnamese/Unicode text input.)*

---

## Installation

```bash
git clone https://github.com/dongocanh0501/mailogin-mcp.git
cd mailogin-mcp
npm install
chmod +x src/index.mjs scripts/mailogin-camoucat-wrapper
```

Register in your MCP client config (e.g. `~/.gemini/config/mcp_config.json`, Claude Desktop, or Cursor):

```json
{
  "mcpServers": {
    "mailogin": {
      "command": "node",
      "args": ["--no-warnings", "/path/to/mailogin-mcp/src/index.mjs"]
    }
  }
}
```

Optional environment variables:
- `MAILOGIN_API_URL` (default: `http://127.0.0.1:50325`)
- `MAILOGIN_DATA_DIR` (default: `~/.local/share/com.antibrowser.desktop`)

---

## Camoufox (Firefox) WebDriver BiDi Setup

MaiLogin launches Camoufox (`camoucat`) without `--remote-debugging-port` by default. To enable MCP browser control on Camoufox profiles while keeping MaiLogin's proxy/fingerprint injection and `navigator.webdriver === false`:

1. Install the wrapper script on your `PATH` (or reference it directly):
   ```bash
   ln -sf /path/to/mailogin-mcp/scripts/mailogin-camoucat-wrapper ~/.local/bin/mailogin-camoucat-wrapper
   ```
2. In **MaiLogin → Settings**, set the Camoufox/Firefox executable path to `~/.local/bin/mailogin-camoucat-wrapper` (or update `settings.firefox_browser_path` in `antibrowser.db`).

> The wrapper uses pure Bash builtins and `unset LD_LIBRARY_PATH` so it won't hit `libsystemd.so.0` / `liblzma.so.5` mismatches when spawned from MaiLogin's AppImage environment.

---

## Available MCP Tools (35)

### Lifecycle & Local API
| Tool | Description |
| :--- | :--- |
| `mailogin_status` | Check MaiLogin Local API status, version, running count, and selected profile |
| `mailogin_profiles_list` | List all profiles merged with live running/CDP state and DB metadata |
| `mailogin_running_list` | List currently running browser profiles and CDP ports |
| `mailogin_browser_start` | Start a profile by UUID or exact name, auto-select it, and return CDP/BiDi info |
| `mailogin_browser_stop` | Stop a running profile cleanly and close any active BiDi session |
| `mailogin_browser_select` | Select a running profile as the active target for subsequent browser commands |

### Profile & Proxy Management (SQLite WAL)
| Tool | Description |
| :--- | :--- |
| `mailogin_proxies_list` | List configured proxies (never returns stored secrets/passwords) |
| `mailogin_profile_create` | Create a Chromium or Camoufox profile with a valid randomized `fingerprint_json` |
| `mailogin_profile_update` | Update name, `proxyId`, `tags`, `notes`, `startupUrl`, or randomize `seed` (`newIdentity`) |
| `mailogin_profile_delete` | Delete a stopped profile from SQLite and optionally remove its `user_data_dir` |

### Browser Automation (CDP for Chromium, BiDi for Camoufox)
| Tool | Description |
| :--- | :--- |
| `mailogin_browser_tabs` | List, open (`new`), switch (`select`), or close (`close`) tabs |
| `mailogin_browser_navigate` | Navigate the active tab to a URL |
| `mailogin_browser_snapshot` | Capture page title, URL, visible text excerpt, and interactive elements with CSS selectors |
| `mailogin_browser_click` | Click by CSS selector or viewport `(x, y)` coordinates via real browser input events |
| `mailogin_browser_type` | Focus input/textarea, optionally clear it, type text, and optionally press `Enter` |
| `mailogin_browser_press_key` | Press a keyboard key (`Enter`, `Escape`, `Tab`, `Backspace`, arrow keys, etc.) |
| `mailogin_browser_wait_for` | Wait until a CSS selector or visible text appears (up to 30s) |
| `mailogin_browser_evaluate` | Evaluate JavaScript in the active tab and return JSON-serializable result |
| `mailogin_browser_screenshot` | Capture a PNG screenshot (return base64 or save to `savePath`) |

### Android Lifecycle & ADB Automation (16 Tools)
| Tool | Description |
| :--- | :--- |
| `mailogin_android_list` | List Android devices from SQLite merged with live ADB running status |
| `mailogin_android_create` | Create an Android device in SQLite + generate AVD `config.ini` |
| `mailogin_android_update` | Update name, proxy, RAM/CPU/storage, or randomize identity (`newIdentity`) |
| `mailogin_android_delete` | Delete a stopped Android device and optionally its AVD folder |
| `mailogin_android_start` | Start emulator (headless/GUI) or auto-attach if opened from MaiLogin UI |
| `mailogin_android_stop` | Stop running Android emulator via `adb emu kill` |
| `mailogin_android_select` | Select active running Android device |
| `mailogin_android_ui_snapshot` | Dump screen UI tree via `uiautomator` into compact JSON with center `(x, y)` |
| `mailogin_android_tap` | Tap by `text`, `resourceId`, `contentDesc`, `index`, or `(x, y)` + `longPressMs` |
| `mailogin_android_swipe` | Swipe by direction (`up`/`down`/`left`/`right`) or coordinates |
| `mailogin_android_type` | Type ASCII or Unicode/Vietnamese (via ADBKeyboard) into an input field |
| `mailogin_android_press_key` | Press system key (`HOME`, `BACK`, `ENTER`, `RECENTS`, etc.) |
| `mailogin_android_wait_for` | Wait until `text`, `resourceId`, or `contentDesc` appears (up to 30s) |
| `mailogin_android_screenshot` | Capture PNG via `adb screencap` (base64 or `savePath`) |
| `mailogin_android_app` | `list`, `install` APK, `uninstall`, `open`, `open_url`, `stop`, `clear`, `current` |
| `mailogin_android_device_control` | `set_proxy`, `clear_proxy`, `set_gps`, `push_file`, `pull_file`, `get_props`, `forward_chrome_cdp`, `shell`, `broadcast_input` |

---

## Linux Troubleshooting

### 1. `No usable sandbox! ... AppArmor userns restrictions` (Ubuntu 23.10+ / 24.04)
Ubuntu restricts unprivileged user namespaces by default, which blocks Fingerprint Chromium's sandbox. For local testing you can allow userns:
```bash
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
```
*(Or create an AppArmor profile for `~/.cache/fingerprint-chromium/chrome`.)*

### 2. `tar -xJf` fails with `liblzma.so.5: version XZ_5.6.0 not found` inside AppImage
When MaiLogin's AppImage spawns host `tar`/`xz` while installing Fingerprint Chromium C++, its bundled `LD_LIBRARY_PATH` overrides system `liblzma.so.5`. Extract the archive directly with system `tar` into `~/.cache/fingerprint-chromium` outside the AppImage environment.

---

## License

MIT
