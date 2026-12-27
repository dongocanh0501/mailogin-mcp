#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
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
const browserRefsByKey = new Map();
const androidRefsByDevice = new Map();
let uiRefreshSupported = null;

async function notifyUi(scope = "all") {
  if (uiRefreshSupported === false) return false;
  try {
    const res = await fetch(`${API_BASE}/api/v1/ui/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope }),
      signal: AbortSignal.timeout(1500),
    });
    if (res.status === 404 || res.status === 405) {
      uiRefreshSupported = false;
      return false;
    }
    if (res.ok) {
      uiRefreshSupported = true;
      return true;
    }
  } catch {
    // best-effort; never fail writes
  }
  return false;
}

function storeBrowserRefs(profileId, targetId, elements) {
  const map = new Map();
  for (const el of elements || []) {
    if (el.ref) {
      map.set(el.ref, { selector: el.selector, x: el.x, y: el.y, tag: el.tag });
    }
  }
  browserRefsByKey.set(`${profileId}:${targetId}`, map);
}

function resolveBrowserRef(profileId, targetId, ref) {
  const map = browserRefsByKey.get(`${profileId}:${targetId}`);
  const entry = map?.get(ref);
  if (!entry) {
    throw new Error(
      `Unknown browser ref "${ref}". Call mailogin_browser_snapshot first to refresh refs.`
    );
  }
  return entry;
}

function storeAndroidRefs(deviceId, elements) {
  const map = new Map();
  for (const el of elements || []) {
    if (el.ref) {
      map.set(el.ref, {
        x: el.x,
        y: el.y,
        text: el.text,
        resourceId: el.resourceId,
        contentDesc: el.contentDesc,
      });
    }
  }
  androidRefsByDevice.set(deviceId, map);
}

function resolveAndroidRef(deviceId, ref) {
  const map = androidRefsByDevice.get(deviceId);
  const entry = map?.get(ref);
  if (!entry) {
    throw new Error(
      `Unknown Android ref "${ref}". Call mailogin_android_ui_snapshot first to refresh refs.`
    );
  }
  return entry;
}

function tcpPing(host, port, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const start = Date.now();
    const socket = new net.Socket();
    let done = false;
    const finish = (ok, errMsg = null) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve({ ok, latencyMs: Date.now() - start, error: errMsg });
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false, "Connection timed out"));
    socket.once("error", (err) => finish(false, err.message));
    socket.connect(port, host);
  });
}

function fetchViaHttpProxy(host, port, targetUrl, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host,
        port,
        method: "GET",
        path: targetUrl,
        timeout: timeoutMs,
        headers: { Host: new URL(targetUrl).host },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => { body += chunk.toString(); });
        res.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch {
            reject(new Error(`Non-JSON proxy response (HTTP ${res.statusCode})`));
          }
        });
      }
    );
    req.on("timeout", () => { req.destroy(new Error("Proxy HTTP timeout")); });
    req.on("error", reject);
    req.end();
  });
}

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
      return okJson({ ...status, selectedProfileId, selectedAndroidId });
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_doctor",
  "Run a comprehensive health check of Node.js, MaiLogin Local API, SQLite DB, settings, Chromium/Camoufox binaries, Android SDK/ADB/Emulator, system images, and ADBKeyboard.",
  {},
  async () => {
    try {
      let apiStatus = null;
      let apiError = null;
      try {
        apiStatus = await apiRequest("/api/v1/status");
      } catch (e) {
        apiError = e.message;
      }

      const dbExists = fs.existsSync(db.DB_PATH);
      let settings = {};
      if (dbExists) {
        try {
          settings = db.getSettings();
        } catch {
          settings = {};
        }
      }

      const chromePath = settings.default_browser_path || null;
      const firefoxPath = settings.firefox_browser_path || null;
      const androidInfo = await android.getAndroidDoctorInfo().catch((e) => ({ error: e.message }));

      const wrapperScript =
        process.platform === "win32"
          ? path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "scripts", "mailogin-camoucat-wrapper.cmd")
          : path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "scripts", "mailogin-camoucat-wrapper");

      return okJson({
        platform: process.platform,
        nodeVersion: process.version,
        dataDir: db.DATA_DIR,
        dbPath: db.DB_PATH,
        dbExists,
        localApi: apiStatus ? { ok: true, ...apiStatus, uiRefreshSupported } : { ok: false, url: API_BASE, error: apiError },
        settings: {
          local_api_enabled: settings.local_api_enabled ?? null,
          local_api_port: settings.local_api_port ?? null,
          auto_cdp_on_launch: settings.auto_cdp_on_launch ?? null,
          default_browser_path: chromePath,
          firefox_browser_path: firefoxPath,
        },
        browsers: {
          chromiumExists: chromePath ? fs.existsSync(chromePath) : false,
          camoufoxExists: firefoxPath ? fs.existsSync(firefoxPath) : false,
          camoufoxWrapperPath: wrapperScript,
          camoufoxWrapperExists: fs.existsSync(wrapperScript),
        },
        android: androidInfo,
      });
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
      const { running } = await apiRequest("/api/v1/running").catch(() => ({ running: [] }));
      const liveEntry = (running || []).find((r) => r.id === pid || r.profileId === pid);
      const liveCdpUrl = liveEntry?.cdpUrl || (liveEntry?.cdpPort ? `http://127.0.0.1:${liveEntry.cdpPort}` : null);
      if (liveCdpUrl) {
        cdp.closeSessionsForBaseUrl(liveCdpUrl);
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
      for (const k of Array.from(browserRefsByKey.keys())) {
        if (k.startsWith(`${pid}:`)) browserRefsByKey.delete(k);
      }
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
  "mailogin_proxy_create",
  "Create a proxy entry in MaiLogin SQLite (unauthenticated/IP-whitelisted; password-protected proxies must be added in MaiLogin UI).",
  {
    name: z.string().min(1),
    protocol: z.enum(["http", "https", "socks5"]).optional().default("http"),
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    username: z.string().nullable().optional(),
    password: z.string().optional().describe("Not supported via SQLite; omit for unauthenticated proxies"),
    enabled: z.boolean().optional().default(true),
  },
  async (args) => {
    try {
      const created = db.createProxy(args);
      const uiNotified = await notifyUi("proxies");
      return okJson({ proxy: created, uiNotified });
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_proxy_update",
  "Update a proxy's name, protocol, host, port, username, or enabled flag in MaiLogin SQLite.",
  {
    proxyId: z.string().min(1),
    name: z.string().min(1).optional(),
    protocol: z.enum(["http", "https", "socks5"]).optional(),
    host: z.string().min(1).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    username: z.string().nullable().optional(),
    enabled: z.boolean().optional(),
  },
  async ({ proxyId, ...rest }) => {
    try {
      const updated = db.updateProxy(proxyId, rest);
      const uiNotified = await notifyUi("proxies");
      return okJson({ proxy: updated, uiNotified });
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_proxy_delete",
  "Delete an unassigned proxy from MaiLogin SQLite.",
  {
    proxyId: z.string().min(1),
  },
  async ({ proxyId }) => {
    try {
      const res = db.deleteProxy(proxyId);
      const uiNotified = await notifyUi("proxies");
      return okJson({ ...res, uiNotified });
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_proxy_check",
  "Check TCP reachability, latency, and (for unauthenticated HTTP proxies) exit IP/geo metadata, saving results to MaiLogin SQLite.",
  {
    proxyId: z.string().min(1),
    timeoutMs: z.number().int().min(1000).max(15000).optional().default(5000),
  },
  async ({ proxyId, timeoutMs }) => {
    try {
      const proxy = db.getProxyById(proxyId);
      if (!proxy) throw new Error(`Proxy not found: ${proxyId}`);
      const ping = await tcpPing(proxy.host, proxy.port, timeoutMs);
      let checkData = {
        status: ping.ok ? "alive" : "dead",
        latencyMs: ping.latencyMs,
      };
      let geoError = null;
      if (ping.ok && proxy.protocol === "http" && !proxy.username) {
        try {
          const geo = await fetchViaHttpProxy(
            proxy.host,
            proxy.port,
            "http://ip-api.com/json/?fields=status,country,countryCode,city,timezone,isp,query",
            timeoutMs
          );
          if (geo && geo.status === "success") {
            checkData = {
              status: "alive",
              latencyMs: ping.latencyMs,
              exitIp: geo.query || null,
              country: geo.country || null,
              countryCode: geo.countryCode || null,
              city: geo.city || null,
              timezone: geo.timezone || null,
              isp: geo.isp || null,
            };
          }
        } catch (err) {
          geoError = err.message;
        }
      }
      const updated = db.updateProxyCheckResult(proxyId, checkData);
      await notifyUi("proxies");
      return okJson({ proxy: updated, tcpOk: ping.ok, tcpError: ping.error, geoError });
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
    os: z
      .enum(["linux", "windows", "macos"])
      .optional()
      .default(
        process.platform === "win32"
          ? "windows"
          : process.platform === "darwin"
            ? "macos"
            : "linux"
      ),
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
      const uiNotified = await notifyUi("profiles");
      return okJson({ ...created, uiNotified });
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
      const uiNotified = await notifyUi("profiles");
      return okJson({ ...updated, uiNotified });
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
      for (const k of Array.from(browserRefsByKey.keys())) {
        if (k.startsWith(`${pid}:`)) browserRefsByKey.delete(k);
      }
      const uiNotified = await notifyUi("profiles");
      return okJson({ ...res, uiNotified });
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
      else {
        cdp.closeSession(target.webSocketDebuggerUrl);
        await cdp.closeTab(cdpUrl, target.id);
      }
      if (selectedTabByProfile.get(pid) === target.id) selectedTabByProfile.delete(pid);
      browserRefsByKey.delete(`${pid}:${target.id}`);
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
  "Capture a compact DOM snapshot (title, URL, visible text excerpt, and interactive elements with short refs like e1/e2, CSS selectors, and coordinates).",
  {
    profileId: z.string().optional(),
    tabIndex: z.number().int().min(0).optional(),
    maxElements: z.number().int().min(1).max(200).optional().default(80),
    maxTextChars: z.number().int().min(200).max(20000).optional().default(4000),
  },
  async ({ profileId, tabIndex, maxElements, maxTextChars }) => {
    try {
      const { driver, profileId: pid, wsUrl, target } = await resolveBrowserTarget(profileId, tabIndex);
      const snap =
        driver === "bidi"
          ? await bidi.snapshot(wsUrl, target.id, maxElements, maxTextChars)
          : await cdp.snapshot(target.webSocketDebuggerUrl, maxElements, maxTextChars);
      storeBrowserRefs(pid, target.id, snap.elements);
      return okJson(snap);
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_browser_click",
  "Click an element by short snapshot ref (e.g. 'e1'), CSS selector, or viewport (x, y) coordinates via real browser input events.",
  {
    ref: z.string().optional().describe("Short element ref from mailogin_browser_snapshot (e.g. 'e1')"),
    selector: z.string().optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    profileId: z.string().optional(),
    tabIndex: z.number().int().min(0).optional(),
  },
  async ({ ref, selector, x, y, profileId, tabIndex }) => {
    try {
      const { driver, profileId: pid, wsUrl, target } = await resolveBrowserTarget(profileId, tabIndex);
      let sel = selector;
      let cx = x;
      let cy = y;
      if (ref) {
        const mapped = resolveBrowserRef(pid, target.id, ref);
        sel = mapped.selector;
        if (cx === undefined) cx = mapped.x;
        if (cy === undefined) cy = mapped.y;
      }
      const res =
        driver === "bidi"
          ? await bidi.click(wsUrl, target.id, { selector: sel, x: cx, y: cy })
          : await cdp.click(target.webSocketDebuggerUrl, { selector: sel, x: cx, y: cy });
      return okJson({ ...res, ref: ref || null });
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_browser_type",
  "Focus an input/textarea by short snapshot ref (e.g. 'e1') or CSS selector, optionally clear it, type text, and optionally press Enter.",
  {
    ref: z.string().optional().describe("Short element ref from mailogin_browser_snapshot (e.g. 'e1')"),
    selector: z.string().optional(),
    text: z.string(),
    clear: z.boolean().optional().default(true),
    pressEnter: z.boolean().optional().default(false),
    profileId: z.string().optional(),
    tabIndex: z.number().int().min(0).optional(),
  },
  async ({ ref, selector, text, clear, pressEnter, profileId, tabIndex }) => {
    try {
      const { driver, profileId: pid, wsUrl, target } = await resolveBrowserTarget(profileId, tabIndex);
      let sel = selector;
      if (ref) {
        sel = resolveBrowserRef(pid, target.id, ref).selector;
      }
      if (!sel) throw new Error("Provide either ref or selector");
      const res =
        driver === "bidi"
          ? await bidi.typeText(wsUrl, target.id, { selector: sel, text, clear, pressEnter })
          : await cdp.typeText(target.webSocketDebuggerUrl, { selector: sel, text, clear, pressEnter });
      return okJson({ ...res, ref: ref || null });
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
  "Capture a PNG or compressed JPEG screenshot of the active tab. Pass savePath to save to disk, or omit to return base64 image.",
  {
    fullPage: z.boolean().optional().default(false),
    format: z.enum(["png", "jpeg"]).optional().default("png"),
    quality: z.number().int().min(1).max(100).optional().describe("JPEG quality (1..100, default 75 when format='jpeg')"),
    savePath: z.string().optional(),
    profileId: z.string().optional(),
    tabIndex: z.number().int().min(0).optional(),
  },
  async ({ fullPage, format, quality, savePath, profileId, tabIndex }) => {
    try {
      const { driver, wsUrl, target } = await resolveBrowserTarget(profileId, tabIndex);
      const res =
        driver === "bidi"
          ? await bidi.screenshot(wsUrl, target.id, { fullPage, savePath })
          : await cdp.screenshot(target.webSocketDebuggerUrl, { fullPage, savePath, format, quality });
      if (res.base64) {
        return {
          content: [{ type: "image", data: res.base64, mimeType: res.mimeType || "image/png" }],
        };
      }
      return okJson(res);
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_browser_cookies",
  "Get, set, or clear cookies for the active browser profile tab.",
  {
    action: z.enum(["get", "set", "clear"]),
    urls: z.array(z.string()).optional().describe("Optional URL filters for action='get' (CDP)"),
    cookies: z.array(z.record(z.any())).optional().describe("Cookies array for action='set'"),
    profileId: z.string().optional(),
    tabIndex: z.number().int().min(0).optional(),
  },
  async ({ action, urls, cookies, profileId, tabIndex }) => {
    try {
      const { driver, wsUrl, target } = await resolveBrowserTarget(profileId, tabIndex);
      if (action === "get") {
        const list =
          driver === "bidi"
            ? await bidi.getCookies(wsUrl, target.id)
            : await cdp.getCookies(target.webSocketDebuggerUrl, urls);
        return okJson({ driver, count: list.length, cookies: list });
      }
      if (action === "set") {
        if (!Array.isArray(cookies) || cookies.length === 0) {
          throw new Error("Provide non-empty cookies array for action='set'");
        }
        const res =
          driver === "bidi"
            ? await bidi.setCookies(wsUrl, cookies)
            : await cdp.setCookies(target.webSocketDebuggerUrl, cookies);
        return okJson({ driver, ...res });
      }
      const res =
        driver === "bidi"
          ? await bidi.clearCookies(wsUrl)
          : await cdp.clearCookies(target.webSocketDebuggerUrl);
      return okJson({ driver, ...res });
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_browser_batch",
  "Execute up to 20 browser actions sequentially in a single MCP call (navigate, wait, click, type, press_key, evaluate, snapshot).",
  {
    profileId: z.string().optional(),
    tabIndex: z.number().int().min(0).optional(),
    stopOnError: z.boolean().optional().default(true),
    steps: z
      .array(
        z.object({
          action: z.enum(["navigate", "wait", "click", "type", "press_key", "evaluate", "snapshot"]),
          url: z.string().optional(),
          waitMs: z.number().int().min(0).max(15000).optional(),
          ref: z.string().optional(),
          selector: z.string().optional(),
          text: z.string().optional(),
          x: z.number().optional(),
          y: z.number().optional(),
          clear: z.boolean().optional(),
          pressEnter: z.boolean().optional(),
          key: z.string().optional(),
          expression: z.string().optional(),
          timeoutMs: z.number().int().min(200).max(30000).optional(),
          maxElements: z.number().int().min(1).max(200).optional(),
          maxTextChars: z.number().int().min(200).max(20000).optional(),
        })
      )
      .min(1)
      .max(20),
  },
  async ({ profileId, tabIndex, stopOnError, steps }) => {
    try {
      const { driver, profileId: pid, wsUrl, target } = await resolveBrowserTarget(profileId, tabIndex);
      const results = [];
      for (let i = 0; i < steps.length; i++) {
        const s = steps[i];
        try {
          let out;
          if (s.action === "navigate") {
            if (!s.url) throw new Error("url required for navigate");
            out =
              driver === "bidi"
                ? await bidi.navigate(wsUrl, target.id, s.url, s.waitMs ?? 1500)
                : await cdp.navigate(target.webSocketDebuggerUrl, s.url, s.waitMs ?? 1500);
          } else if (s.action === "wait") {
            if (!s.selector && !s.text) throw new Error("selector or text required for wait");
            out =
              driver === "bidi"
                ? await bidi.waitFor(wsUrl, target.id, { selector: s.selector, text: s.text, timeoutMs: s.timeoutMs ?? 10000 })
                : await cdp.waitFor(target.webSocketDebuggerUrl, { selector: s.selector, text: s.text, timeoutMs: s.timeoutMs ?? 10000 });
          } else if (s.action === "click") {
            let sel = s.selector;
            let cx = s.x;
            let cy = s.y;
            if (s.ref) {
              const mapped = resolveBrowserRef(pid, target.id, s.ref);
              sel = mapped.selector;
              if (cx === undefined) cx = mapped.x;
              if (cy === undefined) cy = mapped.y;
            }
            out =
              driver === "bidi"
                ? await bidi.click(wsUrl, target.id, { selector: sel, x: cx, y: cy })
                : await cdp.click(target.webSocketDebuggerUrl, { selector: sel, x: cx, y: cy });
          } else if (s.action === "type") {
            let sel = s.selector;
            if (s.ref) sel = resolveBrowserRef(pid, target.id, s.ref).selector;
            if (!sel) throw new Error("ref or selector required for type");
            out =
              driver === "bidi"
                ? await bidi.typeText(wsUrl, target.id, { selector: sel, text: s.text || "", clear: s.clear ?? true, pressEnter: s.pressEnter ?? false })
                : await cdp.typeText(target.webSocketDebuggerUrl, { selector: sel, text: s.text || "", clear: s.clear ?? true, pressEnter: s.pressEnter ?? false });
          } else if (s.action === "press_key") {
            if (!s.key) throw new Error("key required for press_key");
            out =
              driver === "bidi"
                ? await bidi.pressKey(wsUrl, target.id, s.key)
                : await cdp.pressKey(target.webSocketDebuggerUrl, s.key);
          } else if (s.action === "evaluate") {
            if (!s.expression) throw new Error("expression required for evaluate");
            out =
              driver === "bidi"
                ? { value: await bidi.evaluate(wsUrl, target.id, s.expression) }
                : { value: await cdp.evaluate(target.webSocketDebuggerUrl, s.expression) };
          } else if (s.action === "snapshot") {
            const snap =
              driver === "bidi"
                ? await bidi.snapshot(wsUrl, target.id, s.maxElements ?? 80, s.maxTextChars ?? 4000)
                : await cdp.snapshot(target.webSocketDebuggerUrl, s.maxElements ?? 80, s.maxTextChars ?? 4000);
            storeBrowserRefs(pid, target.id, snap.elements);
            out = snap;
          }
          results.push({ step: i, action: s.action, ok: true, result: out });
        } catch (err) {
          results.push({ step: i, action: s.action, ok: false, error: err.message });
          if (stopOnError) break;
        }
      }
      return okJson({ driver, profileId: pid, completed: results.length, total: steps.length, results });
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
      const uiNotified = await notifyUi("android");
      return okJson({ device, avdFiles, uiNotified });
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
      const uiNotified = await notifyUi("android");
      return okJson({ ...updated, uiNotified });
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
      androidRefsByDevice.delete(device.id);
      const uiNotified = await notifyUi("android");
      return okJson({ ...res, uiNotified });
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
      const proxy = device.proxyId ? db.getProxyById(device.proxyId) : null;
      const res = await android.startDevice(device, { headless, waitBoot, timeoutMs, proxy });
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
  "Dump the active Android screen UI hierarchy via uiautomator (with retries) into compact elements with short refs (a1/a2), text, resourceId, contentDesc, and center (x, y).",
  {
    deviceId: z.string().optional(),
    maxElements: z.number().int().min(1).max(200).optional().default(100),
    interactiveOnly: z.boolean().optional().default(true),
  },
  async ({ deviceId, maxElements, interactiveOnly }) => {
    try {
      const { device, serial } = await resolveAndroidTarget(deviceId);
      const snap = await android.uiSnapshot(serial, { maxElements, interactiveOnly });
      storeAndroidRefs(device.id, snap.elements);
      return okJson(snap);
    } catch (e) {
      return errText(e);
    }
  }
);

server.tool(
  "mailogin_android_tap",
  "Tap an Android UI element by short snapshot ref (e.g. 'a1'), text, resourceId, contentDesc, snapshot index, or (x, y) coordinates. Supports longPressMs.",
  {
    ref: z.string().optional().describe("Short element ref from mailogin_android_ui_snapshot (e.g. 'a1')"),
    text: z.string().optional(),
    resourceId: z.string().optional(),
    contentDesc: z.string().optional(),
    index: z.number().int().min(0).optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    longPressMs: z.number().int().min(0).max(10000).optional().default(0),
    deviceId: z.string().optional(),
  },
  async ({ deviceId, ref, ...opts }) => {
    try {
      const { device, serial } = await resolveAndroidTarget(deviceId);
      if (ref) {
        const mapped = resolveAndroidRef(device.id, ref);
        opts.x = mapped.x;
        opts.y = mapped.y;
      }
      const res = await android.tap(serial, opts);
      return okJson({ ...res, ref: ref || null });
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
  "Type text into an Android input field (optionally tapping by short ref, textSelector, resourceId, or index first). Supports Vietnamese/Unicode via ADBKeyboard.",
  {
    text: z.string(),
    ref: z.string().optional().describe("Short element ref from mailogin_android_ui_snapshot (e.g. 'a1')"),
    textSelector: z.string().optional(),
    resourceId: z.string().optional(),
    index: z.number().int().min(0).optional(),
    clear: z.boolean().optional().default(false),
    pressEnter: z.boolean().optional().default(false),
    deviceId: z.string().optional(),
  },
  async ({ deviceId, ref, ...opts }) => {
    try {
      const { device, serial } = await resolveAndroidTarget(deviceId);
      if (ref) {
        const mapped = resolveAndroidRef(device.id, ref);
        await android.tap(serial, { x: mapped.x, y: mapped.y });
        await new Promise((r) => setTimeout(r, 250));
      }
      const res = await android.typeText(serial, opts);
      return okJson({ ...res, ref: ref || null });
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

server.tool(
  "mailogin_android_batch",
  "Execute up to 20 Android actions sequentially in a single MCP call (tap, swipe, type, press_key, wait_for, app, ui_snapshot).",
  {
    deviceId: z.string().optional(),
    stopOnError: z.boolean().optional().default(true),
    steps: z
      .array(
        z.object({
          action: z.enum(["tap", "swipe", "type", "press_key", "wait_for", "app", "ui_snapshot"]),
          ref: z.string().optional(),
          text: z.string().optional(),
          textSelector: z.string().optional(),
          resourceId: z.string().optional(),
          contentDesc: z.string().optional(),
          index: z.number().int().min(0).optional(),
          x: z.number().optional(),
          y: z.number().optional(),
          longPressMs: z.number().int().min(0).max(10000).optional(),
          direction: z.enum(["up", "down", "left", "right"]).optional(),
          x1: z.number().optional(),
          y1: z.number().optional(),
          x2: z.number().optional(),
          y2: z.number().optional(),
          durationMs: z.number().int().min(50).max(5000).optional(),
          clear: z.boolean().optional(),
          pressEnter: z.boolean().optional(),
          key: z.string().optional(),
          timeoutMs: z.number().int().min(500).max(30000).optional(),
          appAction: z.enum(["list", "install", "uninstall", "open", "open_url", "stop", "clear", "current"]).optional(),
          packageName: z.string().optional(),
          activity: z.string().optional(),
          apkPath: z.string().optional(),
          url: z.string().optional(),
          maxElements: z.number().int().min(1).max(200).optional(),
          interactiveOnly: z.boolean().optional(),
        })
      )
      .min(1)
      .max(20),
  },
  async ({ deviceId, stopOnError, steps }) => {
    try {
      const { device, serial } = await resolveAndroidTarget(deviceId);
      const results = [];
      for (let i = 0; i < steps.length; i++) {
        const s = steps[i];
        try {
          let out;
          if (s.action === "tap") {
            let tx = s.x;
            let ty = s.y;
            if (s.ref) {
              const mapped = resolveAndroidRef(device.id, s.ref);
              tx = mapped.x;
              ty = mapped.y;
            }
            out = await android.tap(serial, {
              text: s.text,
              resourceId: s.resourceId,
              contentDesc: s.contentDesc,
              index: s.index,
              x: tx,
              y: ty,
              longPressMs: s.longPressMs,
            });
          } else if (s.action === "swipe") {
            out = await android.swipe(serial, {
              direction: s.direction,
              x1: s.x1,
              y1: s.y1,
              x2: s.x2,
              y2: s.y2,
              durationMs: s.durationMs ?? 300,
            });
          } else if (s.action === "type") {
            if (s.ref) {
              const mapped = resolveAndroidRef(device.id, s.ref);
              await android.tap(serial, { x: mapped.x, y: mapped.y });
              await new Promise((r) => setTimeout(r, 250));
            }
            out = await android.typeText(serial, {
              text: s.text || "",
              textSelector: s.textSelector,
              resourceId: s.resourceId,
              index: s.index,
              clear: s.clear ?? false,
              pressEnter: s.pressEnter ?? false,
            });
          } else if (s.action === "press_key") {
            if (!s.key) throw new Error("key required for press_key");
            out = await android.pressKey(serial, s.key);
          } else if (s.action === "wait_for") {
            out = await android.waitFor(serial, {
              text: s.text,
              resourceId: s.resourceId,
              contentDesc: s.contentDesc,
              timeoutMs: s.timeoutMs ?? 10000,
            });
          } else if (s.action === "app") {
            out = await android.appAction(serial, {
              action: s.appAction || "current",
              packageName: s.packageName,
              activity: s.activity,
              apkPath: s.apkPath,
              url: s.url,
            });
          } else if (s.action === "ui_snapshot") {
            const snap = await android.uiSnapshot(serial, {
              maxElements: s.maxElements ?? 100,
              interactiveOnly: s.interactiveOnly ?? true,
            });
            storeAndroidRefs(device.id, snap.elements);
            out = snap;
          }
          results.push({ step: i, action: s.action, ok: true, result: out });
        } catch (err) {
          results.push({ step: i, action: s.action, ok: false, error: err.message });
          if (stopOnError) break;
        }
      }
      return okJson({ deviceId: device.id, serial, completed: results.length, total: steps.length, results });
    } catch (e) {
      return errText(e);
    }
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
