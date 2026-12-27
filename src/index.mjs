#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as db from "./db.mjs";
import * as cdp from "./cdp.mjs";
import * as bidi from "./bidi.mjs";
import * as android from "./android.mjs";

const API_BASE = process.env.MAILOGIN_API_URL || "http://127.0.0.1:50325";

let selectedProfileId = null;
const selectedTabByProfile = new Map();
let selectedAndroidId = null;

async function apiRequest(endpoint, opts = {}) {
  const url = `${API_BASE}${endpoint}`;
  let res;
  try {
    res = await fetch(url, opts);
  } catch (err) {
    throw new Error(
      `Cannot reach MaiLogin Local API at ${API_BASE} (is MaiLogin running?): ${err.message}`
    );
  }
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { ok: res.ok, raw: text };
  }
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `MaiLogin API HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  return data;
}

async function resolveProfileId(profileIdOrName) {
  const { profiles } = await apiRequest("/api/v1/profiles");
  const list = profiles || [];
  const byId = list.find((p) => p.id === profileIdOrName);
  if (byId) return byId.id;
  const byName = list.filter((p) => p.name === profileIdOrName);
  if (byName.length === 1) return byName[0].id;
  if (byName.length > 1) {
    throw new Error(`Multiple profiles named "${profileIdOrName}"; pass the exact profile UUID.`);
  }
  return profileIdOrName;
}

function getBidiMetaPath(profileId) {
  const meta = db.listProfilesMeta().find((m) => m.id === profileId);
  const userDataDir = meta?.userDataDir || path.join(db.PROFILES_DIR, profileId);
  return path.join(userDataDir, ".mailogin-bidi.json");
}

function readBidiInfo(profileId) {
  try {
    const filePath = getBidiMetaPath(profileId);
    if (!fs.existsSync(filePath)) return null;
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (data && data.port && data.wsUrl) return data;
  } catch {
    // ignore invalid or stale metadata
  }
  return null;
}

async function waitForBidiInfo(profileId, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = readBidiInfo(profileId);
    if (info) return info;
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

async function resolveBrowserTarget(profileId, tabIndex) {
  const pid = profileId ? await resolveProfileId(profileId) : selectedProfileId;
  if (!pid) {
    throw new Error(
      "No active MaiLogin profile selected. Call mailogin_browser_start or mailogin_browser_select first."
    );
  }
  const { running } = await apiRequest("/api/v1/running");
  const entry = (running || []).find((r) => r.id === pid || r.profileId === pid);
  if (!entry) {
    throw new Error(`Profile ${pid} is not running. Start it with mailogin_browser_start.`);
  }
  const cdpUrl = entry.cdpUrl || (entry.cdpPort ? `http://127.0.0.1:${entry.cdpPort}` : null);
  let driver = null;
  let wsUrl = null;
  let targets = [];

  if (cdpUrl) {
    driver = "cdp";
    targets = await cdp.listTargets(cdpUrl);
  } else {
    const bidiInfo = readBidiInfo(pid);
    if (!bidiInfo?.wsUrl) {
      throw new Error(
        `Profile ${pid} is running without CDP or BiDi enabled (enable Auto CDP for Chromium, or restart Camoufox via mailogin-camoucat-wrapper).`
      );
    }
    driver = "bidi";
    wsUrl = bidiInfo.wsUrl;
    targets = await bidi.listTargets(wsUrl);
  }

  if (targets.length === 0) {
    throw new Error(`No open page tabs found in profile ${pid}`);
  }
  let target;
  if (typeof tabIndex === "number") {
    target = targets[tabIndex];
    if (!target) throw new Error(`Tab index ${tabIndex} out of range (0..${targets.length - 1})`);
  } else {
    const savedId = selectedTabByProfile.get(pid);
    target = targets.find((t) => t.id === savedId) || targets[0];
  }
  selectedTabByProfile.set(pid, target.id);
  return { driver, profileId: pid, cdpUrl, wsUrl, target, targets };
}

function okJson(obj) {
  return {
    content: [{ type: "text", text: JSON.stringify(obj, null, 2) }],
  };
}

function errText(err) {
  return {
    isError: true,
    content: [{ type: "text", text: `Error: ${err.message || String(err)}` }],
  };
}

const server = new McpServer({
  name: "mailogin",
  version: "0.1.0",
});

// 1. Local API & lifecycle tools
server.tool(
  "mailogin_status",
  "Check MaiLogin Local API status, version, running profile count, and currently selected profile.",
  {},
  async () => {
    try {
      const status = await apiRequest("/api/v1/status");
      return okJson({ ...status, selectedProfileId });
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_profiles_list",
  "List all MaiLogin profiles with live running/CDP state and DB metadata (engine, tags, proxyId, startupUrl).",
  {},
  async () => {
    try {
      const [{ profiles }, meta] = await Promise.all([
        apiRequest("/api/v1/profiles"),
        Promise.resolve(db.listProfilesMeta()),
      ]);
      const metaMap = new Map(meta.map((m) => [m.id, m]));
      const merged = (profiles || []).map((p) => {
        const m = metaMap.get(p.id) || {};
        return {
          ...p,
          browserEngine: m.browserEngine || "chromium",
          proxyId: m.proxyId ?? null,
          tags: m.tags || [],
          notes: m.notes ?? null,
          startupUrl: m.startupUrl ?? null,
          selected: p.id === selectedProfileId,
        };
      });
      return okJson({ count: merged.length, selectedProfileId, profiles: merged });
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_running_list",
  "List currently running MaiLogin browser profiles and their CDP ports/URLs.",
  {},
  async () => {
    try {
      const data = await apiRequest("/api/v1/running");
      return okJson({ selectedProfileId, ...data });
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_browser_start",
  "Start a MaiLogin profile via Local API, auto-select it for browser actions, and return its CDP port/URL.",
  {
    profileId: z.string().min(1).describe("MaiLogin profile UUID or exact profile name"),
    select: z.boolean().optional().default(true).describe("Select this profile as active"),
  },
  async ({ profileId, select }) => {
    try {
      const pid = await resolveProfileId(profileId);
      const res = await apiRequest(
        `/api/v1/profiles/${encodeURIComponent(pid)}/start`,
        { method: "POST" }
      );
      if (select !== false) {
        selectedProfileId = pid;
        selectedTabByProfile.delete(pid);
      }
      let bidiInfo = null;
      if (!res.cdpPort && !res.cdpUrl) {
        bidiInfo = await waitForBidiInfo(pid, 2500);
      }
      return okJson({
        selectedProfileId,
        ...res,
        bidiPort: bidiInfo?.port ?? null,
        bidiWsUrl: bidiInfo?.wsUrl ?? null,
      });
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_browser_stop",
  "Stop a running MaiLogin profile via Local API.",
  {
    profileId: z.string().min(1).optional().describe("MaiLogin profile UUID or exact profile name (defaults to selected profile)"),
  },
  async ({ profileId }) => {
    try {
      const pid = profileId ? await resolveProfileId(profileId) : selectedProfileId;
      if (!pid) throw new Error("Provide profileId or select a profile first");
      const bidiInfo = readBidiInfo(pid);
      if (bidiInfo?.wsUrl) {
        await bidi.closeSession(bidiInfo.wsUrl).catch(() => {});
      }
      const res = await apiRequest(
        `/api/v1/profiles/${encodeURIComponent(pid)}/stop`,
        { method: "POST" }
      );
      try {
        const metaPath = getBidiMetaPath(pid);
        if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
      } catch {
        // ignore cleanup error
      }
      if (selectedProfileId === pid) selectedProfileId = null;
      selectedTabByProfile.delete(pid);
      return okJson(res);
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_browser_select",
  "Select a running MaiLogin profile as the default target for subsequent browser commands.",
  {
    profileId: z.string().min(1).describe("Running MaiLogin profile UUID or exact profile name"),
  },
  async ({ profileId }) => {
    try {
      const pid = await resolveProfileId(profileId);
      const { running } = await apiRequest("/api/v1/running");
      const found = (running || []).find((r) => r.id === pid || r.profileId === pid);
      if (!found) throw new Error(`Profile ${pid} is not currently running`);
      selectedProfileId = pid;
      return okJson({ selectedProfileId, profile: found });
    } catch (e) {
      return errText(e);
    }
  }
);

// 2. Profile & Proxy management (SQLite WAL)
server.tool(
  "mailogin_proxies_list",
  "List proxies configured in MaiLogin (never returns passwords/secrets).",
  {},
  async () => {
    try {
      const proxies = db.listProxies();
      return okJson({ count: proxies.length, proxies });
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_profile_create",
  "Create a new MaiLogin profile directly in SQLite with a valid randomized fingerprint_json (defaults to Chromium C++ for CDP automation).",
  {
    name: z.string().min(1).describe("Profile display name"),
    browserEngine: z.enum(["chromium", "firefox"]).optional().default("chromium"),
    os: z.enum(["linux", "windows", "macos"]).optional().default("linux"),
    proxyId: z.string().optional().describe("Existing proxy ID from mailogin_proxies_list"),
    startupUrl: z.string().optional().describe("Initial URL to open on launch"),
    language: z.string().optional().default("en-US"),
    timezone: z.string().optional(),
    screenWidth: z.number().int().min(800).max(3840).optional().default(1470),
    screenHeight: z.number().int().min(600).max(2160).optional().default(956),
    notes: z.string().optional(),
    tags: z.array(z.string()).optional(),
  },
  async (args) => {
    try {
      const created = db.createProfile(args);
      return okJson(created);
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_profile_update",
  "Update a MaiLogin profile's name, proxy, tags, notes, startupUrl, or generate a new fingerprint seed.",
  {
    profileId: z.string().min(1).describe("MaiLogin profile UUID or exact profile name"),
    name: z.string().min(1).optional(),
    proxyId: z.string().nullable().optional().describe("Proxy ID, or null to unassign"),
    startupUrl: z.string().nullable().optional(),
    notes: z.string().nullable().optional(),
    tags: z.array(z.string()).optional(),
    newIdentity: z.boolean().optional().describe("Randomize fingerprint seed"),
    language: z.string().optional(),
    timezone: z.string().nullable().optional(),
  },
  async ({ profileId, ...rest }) => {
    try {
      const pid = await resolveProfileId(profileId);
      const updated = db.updateProfile(pid, rest);
      return okJson(updated);
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_profile_delete",
  "Delete a stopped MaiLogin profile from SQLite and optionally remove its local user_data_dir.",
  {
    profileId: z.string().min(1).describe("MaiLogin profile UUID or exact profile name"),
    removeDataDir: z.boolean().optional().default(true),
  },
  async ({ profileId, removeDataDir }) => {
    try {
      const pid = await resolveProfileId(profileId);
      const { running } = await apiRequest("/api/v1/running");
      if ((running || []).some((r) => r.id === pid || r.profileId === pid)) {
        throw new Error(`Profile ${pid} is running. Stop it first with mailogin_browser_stop.`);
      }
      const res = db.deleteProfile(pid, removeDataDir);
      if (selectedProfileId === pid) selectedProfileId = null;
      selectedTabByProfile.delete(pid);
      return okJson(res);
    } catch (e) {
      return errText(e);
    }
  }
);

// 3. Browser control tools (CDP for Chromium C++, WebDriver BiDi for Camoufox)
server.tool(
  "mailogin_browser_tabs",
  "List, open ('new'), switch ('select'), or close ('close') tabs in a running MaiLogin Chromium (CDP) or Camoufox (BiDi) profile.",
  {
    action: z.enum(["list", "new", "select", "close"]).default("list"),
    profileId: z.string().optional(),
    url: z.string().optional().describe("URL for action='new'"),
    index: z.number().int().min(0).optional().describe("Tab index for 'select' or 'close'"),
  },
  async ({ action, profileId, url, index }) => {
    try {
      const { driver, profileId: pid, cdpUrl, wsUrl, targets } = await resolveBrowserTarget(profileId);
      if (action === "list") {
        const activeId = selectedTabByProfile.get(pid);
        return okJson({
          driver,
          profileId: pid,
          tabs: targets.map((t) => ({
            index: t.index,
            id: t.id,
            title: t.title,
            url: t.url,
            selected: t.id === activeId,
          })),
        });
      }
      if (action === "new") {
        const created =
          driver === "bidi"
            ? await bidi.newTab(wsUrl, url || "about:blank")
            : await cdp.newTab(cdpUrl, url || "about:blank");
        selectedTabByProfile.set(pid, created.id);
        return okJson({ driver, profileId: pid, tab: created });
      }
      const target = typeof index === "number" ? targets[index] : targets[0];
      if (!target) throw new Error(`Tab index ${index} not found`);
      if (action === "select") {
        if (driver === "bidi") await bidi.activateTab(wsUrl, target.id);
        else await cdp.activateTab(cdpUrl, target.id);
        selectedTabByProfile.set(pid, target.id);
        return okJson({
          driver,
          profileId: pid,
          selectedTab: { index: target.index, id: target.id, url: target.url },
        });
      }
      if (driver === "bidi") await bidi.closeTab(wsUrl, target.id);
      else await cdp.closeTab(cdpUrl, target.id);
      if (selectedTabByProfile.get(pid) === target.id) selectedTabByProfile.delete(pid);
      return okJson({ driver, profileId: pid, closedTab: target.id });
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_browser_navigate",
  "Navigate the active tab of a running MaiLogin profile to a URL.",
  {
    url: z.string().min(1),
    profileId: z.string().optional(),
    tabIndex: z.number().int().min(0).optional(),
    waitMs: z.number().int().min(0).max(15000).optional().default(1500),
  },
  async ({ url, profileId, tabIndex, waitMs }) => {
    try {
      const { driver, wsUrl, target } = await resolveBrowserTarget(profileId, tabIndex);
      const info =
        driver === "bidi"
          ? await bidi.navigate(wsUrl, target.id, url, waitMs)
          : await cdp.navigate(target.webSocketDebuggerUrl, url, waitMs);
      return okJson(info);
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_browser_snapshot",
  "Capture a compact DOM snapshot (title, URL, visible text excerpt, and interactive elements with CSS selectors and coordinates).",
  {
    profileId: z.string().optional(),
    tabIndex: z.number().int().min(0).optional(),
    maxElements: z.number().int().min(1).max(200).optional().default(80),
    maxTextChars: z.number().int().min(200).max(20000).optional().default(4000),
  },
  async ({ profileId, tabIndex, maxElements, maxTextChars }) => {
    try {
      const { driver, wsUrl, target } = await resolveBrowserTarget(profileId, tabIndex);
      const snap =
        driver === "bidi"
          ? await bidi.snapshot(wsUrl, target.id, maxElements, maxTextChars)
          : await cdp.snapshot(target.webSocketDebuggerUrl, maxElements, maxTextChars);
      return okJson(snap);
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_browser_click",
  "Click an element by CSS selector or viewport (x, y) coordinates via real browser input events.",
  {
    selector: z.string().optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    profileId: z.string().optional(),
    tabIndex: z.number().int().min(0).optional(),
  },
  async ({ selector, x, y, profileId, tabIndex }) => {
    try {
      const { driver, wsUrl, target } = await resolveBrowserTarget(profileId, tabIndex);
      const res =
        driver === "bidi"
          ? await bidi.click(wsUrl, target.id, { selector, x, y })
          : await cdp.click(target.webSocketDebuggerUrl, { selector, x, y });
      return okJson(res);
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_browser_type",
  "Focus an input/textarea by CSS selector, optionally clear it, type text, and optionally press Enter.",
  {
    selector: z.string().min(1),
    text: z.string(),
    clear: z.boolean().optional().default(true),
    pressEnter: z.boolean().optional().default(false),
    profileId: z.string().optional(),
    tabIndex: z.number().int().min(0).optional(),
  },
  async ({ selector, text, clear, pressEnter, profileId, tabIndex }) => {
    try {
      const { driver, wsUrl, target } = await resolveBrowserTarget(profileId, tabIndex);
      const res =
        driver === "bidi"
          ? await bidi.typeText(wsUrl, target.id, { selector, text, clear, pressEnter })
          : await cdp.typeText(target.webSocketDebuggerUrl, { selector, text, clear, pressEnter });
      return okJson(res);
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_browser_press_key",
  "Press a keyboard key (Enter, Escape, Tab, Backspace, ArrowDown, ArrowUp, Space, etc.) in the active tab.",
  {
    key: z.string().min(1),
    profileId: z.string().optional(),
    tabIndex: z.number().int().min(0).optional(),
  },
  async ({ key, profileId, tabIndex }) => {
    try {
      const { driver, wsUrl, target } = await resolveBrowserTarget(profileId, tabIndex);
      const res =
        driver === "bidi"
          ? await bidi.pressKey(wsUrl, target.id, key)
          : await cdp.pressKey(target.webSocketDebuggerUrl, key);
      return okJson(res);
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_browser_wait_for",
  "Wait until a CSS selector or visible text appears on the page (up to 30s).",
  {
    selector: z.string().optional(),
    text: z.string().optional(),
    timeoutMs: z.number().int().min(200).max(30000).optional().default(10000),
    profileId: z.string().optional(),
    tabIndex: z.number().int().min(0).optional(),
  },
  async ({ selector, text, timeoutMs, profileId, tabIndex }) => {
    try {
      if (!selector && !text) throw new Error("Provide selector or text");
      const { driver, wsUrl, target } = await resolveBrowserTarget(profileId, tabIndex);
      const res =
        driver === "bidi"
          ? await bidi.waitFor(wsUrl, target.id, { selector, text, timeoutMs })
          : await cdp.waitFor(target.webSocketDebuggerUrl, { selector, text, timeoutMs });
      return okJson(res);
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_browser_evaluate",
  "Evaluate a JavaScript expression in the active tab and return its JSON-serializable result.",
  {
    expression: z.string().min(1),
    profileId: z.string().optional(),
    tabIndex: z.number().int().min(0).optional(),
  },
  async ({ expression, profileId, tabIndex }) => {
    try {
      const { driver, wsUrl, target } = await resolveBrowserTarget(profileId, tabIndex);
      const value =
        driver === "bidi"
          ? await bidi.evaluate(wsUrl, target.id, expression)
          : await cdp.evaluate(target.webSocketDebuggerUrl, expression);
      return okJson({ value });
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_browser_screenshot",
  "Capture a PNG screenshot of the active tab. Pass savePath to save to disk, or omit to return base64 image.",
  {
    fullPage: z.boolean().optional().default(false),
    savePath: z.string().optional(),
    profileId: z.string().optional(),
    tabIndex: z.number().int().min(0).optional(),
  },
  async ({ fullPage, savePath, profileId, tabIndex }) => {
    try {
      const { driver, wsUrl, target } = await resolveBrowserTarget(profileId, tabIndex);
      const res =
        driver === "bidi"
          ? await bidi.screenshot(wsUrl, target.id, { fullPage, savePath })
          : await cdp.screenshot(target.webSocketDebuggerUrl, { fullPage, savePath });
      if (res.base64) {
        return {
          content: [{ type: "image", data: res.base64, mimeType: "image/png" }],
        };
      }
      return okJson(res);
    } catch (e) {
      return errText(e);
    }
  }
);

// 4. Android Emulator & ADB tools (16 tools)
async function resolveAndroidTarget(deviceId) {
  const targetRef = deviceId || selectedAndroidId;
  if (!targetRef) {
    throw new Error(
      "No active Android device selected. Call mailogin_android_start or mailogin_android_select first."
    );
  }
  const device = db.getAndroidDevice(targetRef);
  const running = await android.listRunningEmulators();
  const live = running.find((r) => r.avdName === device.avdName);
  if (!live) {
    throw new Error(
      `Android device ${device.name} (${device.avdName}) is not running. Start it with mailogin_android_start.`
    );
  }
  selectedAndroidId = device.id;
  return { device, serial: live.serial, consolePort: live.consolePort, bootCompleted: live.bootCompleted };
}

server.tool(
  "mailogin_android_list",
  "List all MaiLogin Android devices from SQLite merged with live ADB emulator running status.",
  {},
  async () => {
    try {
      const [devices, running] = await Promise.all([
        Promise.resolve(db.listAndroidDevices()),
        android.listRunningEmulators(),
      ]);
      const runningMap = new Map(running.map((r) => [r.avdName, r]));
      const merged = devices.map((d) => {
        const live = runningMap.get(d.avdName);
        return {
          ...d,
          running: Boolean(live),
          adbSerial: live?.serial ?? null,
          consolePort: live?.consolePort ?? null,
          bootCompleted: live?.bootCompleted ?? false,
          selected: d.id === selectedAndroidId,
        };
      });
      return okJson({ count: merged.length, selectedAndroidId, devices: merged });
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_android_create",
  "Create a new MaiLogin Android device in SQLite and generate its AVD directory and config.ini.",
  {
    name: z.string().min(1),
    presetId: z
      .enum(["samsung-s24-ultra", "pixel-7a", "pixel-8-pro", "asus-rog-phone-8"])
      .optional()
      .default("samsung-s24-ultra"),
    proxyId: z.string().optional(),
    ramMb: z.number().int().min(1024).max(16384).optional().default(4096),
    cpuCores: z.number().int().min(1).max(16).optional().default(4),
    storageGb: z.number().int().min(4).max(128).optional().default(8),
    gpuMode: z.enum(["auto", "host", "swiftshader_indirect", "off"]).optional().default("auto"),
    quickBoot: z.boolean().optional().default(true),
    locale: z.string().optional().default("en-US"),
    timezone: z.string().optional(),
    notes: z.string().optional(),
  },
  async (args) => {
    try {
      const device = db.createAndroidDevice(args);
      const avdFiles = android.ensureAvdFiles(device);
      return okJson({ device, avdFiles });
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_android_update",
  "Update an Android device's name, proxy, RAM/CPU/storage, notes, or randomize its identity (serialNo, androidId, wifiMac, seed).",
  {
    deviceId: z.string().min(1).describe("Device UUID, avdName, or exact name"),
    name: z.string().min(1).optional(),
    proxyId: z.string().nullable().optional(),
    ramMb: z.number().int().min(1024).max(16384).optional(),
    cpuCores: z.number().int().min(1).max(16).optional(),
    storageGb: z.number().int().min(4).max(128).optional(),
    notes: z.string().nullable().optional(),
    newIdentity: z.boolean().optional(),
    locale: z.string().optional(),
    timezone: z.string().nullable().optional(),
  },
  async ({ deviceId, ...rest }) => {
    try {
      const device = db.getAndroidDevice(deviceId);
      const updated = db.updateAndroidDevice(device.id, rest);
      return okJson(updated);
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_android_delete",
  "Delete a stopped Android device from SQLite and optionally remove its AVD directory.",
  {
    deviceId: z.string().min(1).describe("Device UUID, avdName, or exact name"),
    removeAvdDir: z.boolean().optional().default(true),
  },
  async ({ deviceId, removeAvdDir }) => {
    try {
      const device = db.getAndroidDevice(deviceId);
      const running = await android.listRunningEmulators();
      if (running.some((r) => r.avdName === device.avdName)) {
        throw new Error(`Android device ${device.name} is running. Stop it first with mailogin_android_stop.`);
      }
      const res = db.deleteAndroidDevice(device.id, removeAvdDir);
      if (selectedAndroidId === device.id) selectedAndroidId = null;
      return okJson(res);
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_android_start",
  "Start an Android emulator (or attach if already opened from MaiLogin UI), wait for boot, and select it.",
  {
    deviceId: z.string().min(1).describe("Device UUID, avdName, or exact name"),
    headless: z.boolean().optional().default(false),
    waitBoot: z.boolean().optional().default(true),
    timeoutMs: z.number().int().min(10000).max(120000).optional().default(75000),
    select: z.boolean().optional().default(true),
  },
  async ({ deviceId, headless, waitBoot, timeoutMs, select }) => {
    try {
      const device = db.getAndroidDevice(deviceId);
      const res = await android.startDevice(device, { headless, waitBoot, timeoutMs });
      if (select !== false) selectedAndroidId = device.id;
      return okJson({ selectedAndroidId, ...res });
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_android_stop",
  "Stop a running Android emulator cleanly via adb emu kill.",
  {
    deviceId: z.string().optional().describe("Device UUID, avdName, or exact name (defaults to selected)"),
  },
  async ({ deviceId }) => {
    try {
      const { device, serial } = await resolveAndroidTarget(deviceId);
      const res = await android.stopDevice(serial);
      if (selectedAndroidId === device.id) selectedAndroidId = null;
      return okJson({ deviceId: device.id, ...res });
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_android_select",
  "Select a running Android device as the active target for subsequent ADB/UI commands.",
  {
    deviceId: z.string().min(1),
  },
  async ({ deviceId }) => {
    try {
      const target = await resolveAndroidTarget(deviceId);
      return okJson({ selectedAndroidId, ...target });
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_android_ui_snapshot",
  "Dump the active Android screen UI hierarchy via uiautomator into compact elements with text, resourceId, contentDesc, and center (x, y).",
  {
    deviceId: z.string().optional(),
    maxElements: z.number().int().min(1).max(200).optional().default(100),
  },
  async ({ deviceId, maxElements }) => {
    try {
      const { serial } = await resolveAndroidTarget(deviceId);
      return okJson(await android.uiSnapshot(serial, { maxElements }));
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_android_tap",
  "Tap an Android UI element by text, resourceId, contentDesc, snapshot index, or (x, y) coordinates. Supports longPressMs.",
  {
    text: z.string().optional(),
    resourceId: z.string().optional(),
    contentDesc: z.string().optional(),
    index: z.number().int().min(0).optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    longPressMs: z.number().int().min(0).max(10000).optional().default(0),
    deviceId: z.string().optional(),
  },
  async ({ deviceId, ...opts }) => {
    try {
      const { serial } = await resolveAndroidTarget(deviceId);
      return okJson(await android.tap(serial, opts));
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_android_swipe",
  "Swipe on the Android screen by direction ('up', 'down', 'left', 'right') or explicit (x1, y1, x2, y2) coordinates.",
  {
    direction: z.enum(["up", "down", "left", "right"]).optional(),
    x1: z.number().optional(),
    y1: z.number().optional(),
    x2: z.number().optional(),
    y2: z.number().optional(),
    durationMs: z.number().int().min(50).max(5000).optional().default(300),
    deviceId: z.string().optional(),
  },
  async ({ deviceId, ...opts }) => {
    try {
      const { serial } = await resolveAndroidTarget(deviceId);
      return okJson(await android.swipe(serial, opts));
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_android_type",
  "Type text into an Android input field (optionally tapping by textSelector/resourceId/index first). Supports Vietnamese/Unicode via ADBKeyboard.",
  {
    text: z.string(),
    textSelector: z.string().optional(),
    resourceId: z.string().optional(),
    index: z.number().int().min(0).optional(),
    clear: z.boolean().optional().default(false),
    pressEnter: z.boolean().optional().default(false),
    deviceId: z.string().optional(),
  },
  async ({ deviceId, ...opts }) => {
    try {
      const { serial } = await resolveAndroidTarget(deviceId);
      return okJson(await android.typeText(serial, opts));
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_android_press_key",
  "Press an Android system key (HOME, BACK, ENTER, RECENTS, TAB, DEL, VOLUME_UP, VOLUME_DOWN, POWER, etc.).",
  {
    key: z.string().min(1),
    deviceId: z.string().optional(),
  },
  async ({ key, deviceId }) => {
    try {
      const { serial } = await resolveAndroidTarget(deviceId);
      return okJson(await android.pressKey(serial, key));
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_android_wait_for",
  "Wait until an element matching text, resourceId, or contentDesc appears on the Android screen (up to 30s).",
  {
    text: z.string().optional(),
    resourceId: z.string().optional(),
    contentDesc: z.string().optional(),
    timeoutMs: z.number().int().min(500).max(30000).optional().default(10000),
    deviceId: z.string().optional(),
  },
  async ({ deviceId, ...opts }) => {
    try {
      if (!opts.text && !opts.resourceId && !opts.contentDesc) {
        throw new Error("Provide text, resourceId, or contentDesc");
      }
      const { serial } = await resolveAndroidTarget(deviceId);
      return okJson(await android.waitFor(serial, opts));
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_android_screenshot",
  "Capture a PNG screenshot of the Android screen via adb screencap. Pass savePath to save to disk, or omit for base64.",
  {
    savePath: z.string().optional(),
    deviceId: z.string().optional(),
  },
  async ({ savePath, deviceId }) => {
    try {
      const { serial } = await resolveAndroidTarget(deviceId);
      const res = await android.screenshot(serial, { savePath });
      if (res.base64) {
        return {
          content: [{ type: "image", data: res.base64, mimeType: "image/png" }],
        };
      }
      return okJson(res);
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_android_app",
  "Manage apps on the Android device: list, install APK, uninstall, open package, open_url, stop, clear data, or get current foreground app.",
  {
    action: z.enum(["list", "install", "uninstall", "open", "open_url", "stop", "clear", "current"]),
    packageName: z.string().optional(),
    activity: z.string().optional(),
    apkPath: z.string().optional(),
    url: z.string().optional(),
    deviceId: z.string().optional(),
  },
  async ({ deviceId, ...opts }) => {
    try {
      const { serial } = await resolveAndroidTarget(deviceId);
      return okJson(await android.appAction(serial, opts));
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_android_device_control",
  "Advanced Android control: set_proxy, clear_proxy, set_gps, push_file, pull_file, get_props, forward_chrome_cdp, shell, or broadcast_input across multiple devices.",
  {
    action: z.enum([
      "set_proxy",
      "clear_proxy",
      "set_gps",
      "push_file",
      "pull_file",
      "get_props",
      "forward_chrome_cdp",
      "shell",
      "broadcast_input",
    ]),
    host: z.string().optional(),
    port: z.number().int().optional(),
    longitude: z.number().optional(),
    latitude: z.number().optional(),
    localPath: z.string().optional(),
    remotePath: z.string().optional(),
    localPort: z.number().int().optional(),
    command: z.string().optional(),
    broadcastType: z.enum(["tap", "swipe", "type", "key"]).optional(),
    broadcastPayload: z.record(z.any()).optional(),
    deviceIds: z.array(z.string()).optional().describe("Target devices for broadcast_input (defaults to all running)"),
    deviceId: z.string().optional(),
  },
  async ({ action, deviceId, deviceIds, broadcastType, broadcastPayload, ...opts }) => {
    try {
      if (action === "broadcast_input") {
        const running = await android.listRunningEmulators();
        let serials;
        if (Array.isArray(deviceIds) && deviceIds.length > 0) {
          serials = deviceIds.map((ref) => {
            const dev = db.getAndroidDevice(ref);
            const live = running.find((r) => r.avdName === dev.avdName);
            if (!live) throw new Error(`Device ${dev.name} is not running`);
            return live.serial;
          });
        } else {
          serials = running.map((r) => r.serial);
        }
        if (serials.length === 0) throw new Error("No running Android devices for broadcast");
        return okJson(
          await android.broadcastInput(serials, {
            type: broadcastType || "key",
            payload: broadcastPayload || {},
          })
        );
      }
      const { serial } = await resolveAndroidTarget(deviceId);
      return okJson(await android.deviceControl(serial, { action, ...opts }));
    } catch (e) {
      return errText(e);
    }
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
