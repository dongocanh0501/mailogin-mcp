import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

function defaultDataDir() {
  if (process.platform === "win32") {
    return path.join(
      process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"),
      "com.antibrowser.desktop"
    );
  }
  if (process.platform === "darwin") {
    return path.join(
      os.homedir(),
      "Library",
      "Application Support",
      "com.antibrowser.desktop"
    );
  }
  return path.join(os.homedir(), ".local", "share", "com.antibrowser.desktop");
}

export const DATA_DIR = process.env.MAILOGIN_DATA_DIR || defaultDataDir();
export const DB_PATH = path.join(DATA_DIR, "antibrowser.db");
export const PROFILES_DIR = path.join(DATA_DIR, "profiles");
export const ANDROID_AVDS_DIR = path.join(DATA_DIR, "android", "avds");

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;

function assertSafeId(id, label = "id") {
  if (!id || !SAFE_ID_RE.test(id)) {
    throw new Error(`Invalid ${label}: ${id}`);
  }
}

function openDb(readOnly = false) {
  if (!fs.existsSync(DB_PATH)) {
    throw new Error(`MaiLogin database not found at ${DB_PATH}`);
  }
  const db = new DatabaseSync(DB_PATH, { readOnly });
  if (!readOnly) {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA foreign_keys = ON;");
  }
  return db;
}

function checkpointWal(db) {
  try {
    db.exec("PRAGMA wal_checkpoint(PASSIVE);");
  } catch {
    // ignore checkpoint error if DB is busy or read-only
  }
}

function syncSleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function removeDirWithRetry(targetPath, attempts = 5, delayMs = 600) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      fs.rmSync(targetPath, { recursive: true, force: true });
      return true;
    } catch (err) {
      lastErr = err;
      const code = err?.code || "";
      if (
        (code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY" || code === "EACCES") &&
        i < attempts - 1
      ) {
        syncSleep(delayMs);
        continue;
      }
      throw err;
    }
  }
  if (lastErr) throw lastErr;
  return false;
}

export function getSettings() {
  const db = openDb(true);
  try {
    const rows = db.prepare("SELECT key, value FROM settings").all();
    const out = {};
    for (const r of rows) out[r.key] = r.value;
    return out;
  } finally {
    db.close();
  }
}

const OS_PLATFORMS = {
  linux: "Linux x86_64",
  windows: "Win32",
  macos: "MacIntel",
};

export function randomSeed() {
  return crypto.randomInt(1, 0xffffffff);
}

export function buildFingerprint(opts = {}) {
  const defaultOs =
    process.platform === "win32"
      ? "windows"
      : process.platform === "darwin"
        ? "macos"
        : "linux";
  const osName = opts.os || defaultOs;
  const lang = opts.language || "en-US";
  const baseLang = lang.includes("-") ? lang.split("-")[0] : lang;
  const languages =
    Array.isArray(opts.languages) && opts.languages.length > 0
      ? opts.languages
      : baseLang !== lang
        ? [lang, baseLang]
        : [lang];

  return {
    browserEngine: opts.browserEngine || "chromium",
    stealthMode: opts.stealthMode || "custom_seed",
    seed: Number.isInteger(opts.seed) ? opts.seed : randomSeed(),
    os: osName,
    platform: opts.platform || OS_PLATFORMS[osName] || "Linux x86_64",
    userAgent: opts.userAgent ?? null,
    language: lang,
    languages,
    timezone: opts.timezone ?? null,
    screenWidth: opts.screenWidth ?? 1470,
    screenHeight: opts.screenHeight ?? 956,
    deviceScaleFactor: opts.deviceScaleFactor ?? 2.0,
    colorDepth: opts.colorDepth ?? 24,
    deviceMemory: opts.deviceMemory ?? 8,
    hardwareConcurrency: opts.hardwareConcurrency ?? 8,
    webglVendor: opts.webglVendor ?? null,
    webglRenderer: opts.webglRenderer ?? null,
    canvasNoise: opts.canvasNoise ?? true,
    audioNoise: opts.audioNoise ?? true,
    webglNoise: opts.webglNoise ?? true,
    webrtcPolicy: opts.webrtcPolicy || "disable_non_proxied_udp",
  };
}

export function listProfilesMeta() {
  const db = openDb(true);
  try {
    const rows = db
      .prepare(
        `SELECT id, seq_id, name, notes, tags_json, proxy_id, browser_path,
                user_data_dir, fingerprint_json, startup_url, last_opened_at,
                created_at, updated_at
         FROM profiles
         ORDER BY seq_id ASC, created_at ASC`
      )
      .all();
    return rows.map((r) => {
      let fp = {};
      try {
        fp = JSON.parse(r.fingerprint_json || "{}");
      } catch {
        fp = {};
      }
      let tags = [];
      try {
        tags = JSON.parse(r.tags_json || "[]");
      } catch {
        tags = [];
      }
      return {
        id: r.id,
        seqId: r.seq_id,
        name: r.name,
        notes: r.notes,
        tags,
        proxyId: r.proxy_id,
        browserEngine: fp.browserEngine || "chromium",
        stealthMode: fp.stealthMode || "custom_seed",
        seed: fp.seed ?? null,
        os: fp.os || null,
        startupUrl: r.startup_url,
        userDataDir: r.user_data_dir,
        lastOpenedAt: r.last_opened_at,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      };
    });
  } finally {
    db.close();
  }
}

export function listProxies() {
  const db = openDb(true);
  try {
    return db
      .prepare(
        `SELECT id, name, protocol, host, port, username, enabled, status,
                exit_ip, latency_ms, country, country_code, city, timezone, isp
         FROM proxies
         ORDER BY created_at ASC`
      )
      .all();
  } finally {
    db.close();
  }
}

export function getProxyById(proxyId) {
  assertSafeId(proxyId, "proxyId");
  const db = openDb(true);
  try {
    return (
      db
        .prepare(
          `SELECT id, name, protocol, host, port, username, enabled, status,
                  exit_ip, latency_ms, country, country_code, city, timezone, isp,
                  last_checked_at, created_at, updated_at
           FROM proxies
           WHERE id = ?`
        )
        .get(proxyId) || null
    );
  } finally {
    db.close();
  }
}

export function createProxy(opts = {}) {
  if (opts.password) {
    throw new Error(
      "Creating proxies with passwords via SQLite is not supported yet because MaiLogin encrypts passwords in the `secrets` table using `master.key`. Add authenticated proxies in the MaiLogin UI, or omit `password` for unauthenticated/IP-whitelisted proxies."
    );
  }
  const name = String(opts.name || "").trim();
  const protocol = String(opts.protocol || "http").toLowerCase();
  const host = String(opts.host || "").trim();
  const port = Number(opts.port);
  const username = opts.username !== undefined && opts.username !== null ? String(opts.username).trim() || null : null;
  const enabled = opts.enabled === false ? 0 : 1;

  if (!name) throw new Error("Proxy name is required");
  if (!["http", "https", "socks5"].includes(protocol)) {
    throw new Error(`Unsupported proxy protocol: ${protocol}`);
  }
  if (!host) throw new Error("Proxy host is required");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid proxy port: ${opts.port}`);
  }

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const db = openDb(false);
  try {
    db.prepare(
      `INSERT INTO proxies (
        id, name, protocol, host, port, username, enabled, status,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'never_checked', ?, ?)`
    ).run(id, name, protocol, host, port, username, enabled, now, now);
    checkpointWal(db);
    return getProxyById(id);
  } finally {
    db.close();
  }
}

export function updateProxy(proxyId, opts = {}) {
  assertSafeId(proxyId, "proxyId");
  if (opts.password) {
    throw new Error(
      "Updating proxy passwords via SQLite is not supported yet because MaiLogin encrypts passwords in the `secrets` table using `master.key`."
    );
  }
  const db = openDb(false);
  try {
    const existing = db.prepare("SELECT * FROM proxies WHERE id = ?").get(proxyId);
    if (!existing) throw new Error(`Proxy not found: ${proxyId}`);

    const nextName = opts.name !== undefined ? String(opts.name).trim() : existing.name;
    const nextProto = opts.protocol !== undefined ? String(opts.protocol).toLowerCase() : existing.protocol;
    const nextHost = opts.host !== undefined ? String(opts.host).trim() : existing.host;
    const nextPort = opts.port !== undefined ? Number(opts.port) : existing.port;
    const nextUser =
      opts.username !== undefined
        ? opts.username === null
          ? null
          : String(opts.username).trim() || null
        : existing.username;
    const nextEnabled = opts.enabled !== undefined ? (opts.enabled ? 1 : 0) : existing.enabled;

    if (!nextName) throw new Error("Proxy name cannot be empty");
    if (!["http", "https", "socks5"].includes(nextProto)) {
      throw new Error(`Unsupported proxy protocol: ${nextProto}`);
    }
    if (!nextHost) throw new Error("Proxy host cannot be empty");
    if (!Number.isInteger(nextPort) || nextPort < 1 || nextPort > 65535) {
      throw new Error(`Invalid proxy port: ${nextPort}`);
    }

    const now = new Date().toISOString();
    db.prepare(
      `UPDATE proxies
       SET name = ?, protocol = ?, host = ?, port = ?, username = ?, enabled = ?, updated_at = ?
       WHERE id = ?`
    ).run(nextName, nextProto, nextHost, nextPort, nextUser, nextEnabled, now, proxyId);
    checkpointWal(db);
    return getProxyById(proxyId);
  } finally {
    db.close();
  }
}

export function deleteProxy(proxyId) {
  assertSafeId(proxyId, "proxyId");
  const db = openDb(false);
  try {
    const existing = db.prepare("SELECT id, name FROM proxies WHERE id = ?").get(proxyId);
    if (!existing) throw new Error(`Proxy not found: ${proxyId}`);

    const pCount = db.prepare("SELECT COUNT(*) AS c FROM profiles WHERE proxy_id = ?").get(proxyId).c;
    const aCount = db.prepare("SELECT COUNT(*) AS c FROM android_devices WHERE proxy_id = ?").get(proxyId).c;
    if (pCount > 0 || aCount > 0) {
      throw new Error(
        `Proxy "${existing.name}" is still assigned to ${pCount} profile(s) and ${aCount} Android device(s). Unassign it first.`
      );
    }

    db.prepare("DELETE FROM proxies WHERE id = ?").run(proxyId);
    checkpointWal(db);
    return { deleted: true, proxyId };
  } finally {
    db.close();
  }
}

export function updateProxyCheckResult(proxyId, res = {}) {
  assertSafeId(proxyId, "proxyId");
  const db = openDb(false);
  try {
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE proxies
       SET status = ?, exit_ip = ?, latency_ms = ?, country = ?, country_code = ?,
           city = ?, timezone = ?, isp = ?, last_checked_at = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      res.status || "error",
      res.exitIp ?? null,
      res.latencyMs ?? null,
      res.country ?? null,
      res.countryCode ?? null,
      res.city ?? null,
      res.timezone ?? null,
      res.isp ?? null,
      now,
      now,
      proxyId
    );
    checkpointWal(db);
    return getProxyById(proxyId);
  } finally {
    db.close();
  }
}

export function createProfile(opts) {
  const name = (opts.name || "").trim();
  if (!name) throw new Error("Profile name is required");

  const id = crypto.randomUUID();
  const userDataDir = path.join(PROFILES_DIR, id);
  const now = new Date().toISOString();
  const fp = buildFingerprint(opts);
  const tagsJson = JSON.stringify(Array.isArray(opts.tags) ? opts.tags : []);

  fs.mkdirSync(userDataDir, { recursive: true });

  const db = openDb(false);
  try {
    if (opts.proxyId) {
      assertSafeId(opts.proxyId, "proxyId");
      const exists = db
        .prepare("SELECT id FROM proxies WHERE id = ?")
        .get(opts.proxyId);
      if (!exists) throw new Error(`Proxy not found: ${opts.proxyId}`);
    }

    db.exec("BEGIN IMMEDIATE;");
    const row = db
      .prepare("SELECT COALESCE(MAX(seq_id), 0) AS max_seq FROM profiles")
      .get();
    const seqId = Number(row?.max_seq || 0) + 1;

    db.prepare(
      `INSERT INTO profiles (
        id, seq_id, name, notes, tags_json, proxy_id, browser_path,
        user_data_dir, fingerprint_json, startup_url, last_opened_at,
        created_at, updated_at, sync_id, sync_revision, sync_role
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, 0, NULL)`
    ).run(
      id,
      seqId,
      name,
      opts.notes ?? null,
      tagsJson,
      opts.proxyId ?? null,
      opts.browserPath ?? null,
      userDataDir,
      JSON.stringify(fp),
      opts.startupUrl ?? null,
      now,
      now
    );
    db.exec("COMMIT;");
    checkpointWal(db);

    return {
      id,
      seqId,
      name,
      proxyId: opts.proxyId ?? null,
      browserEngine: fp.browserEngine,
      seed: fp.seed,
      startupUrl: opts.startupUrl ?? null,
      userDataDir,
      createdAt: now,
    };
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // ignore rollback error
    }
    throw err;
  } finally {
    db.close();
  }
}

export function updateProfile(profileId, opts = {}) {
  assertSafeId(profileId, "profileId");
  const db = openDb(false);
  try {
    const existing = db
      .prepare("SELECT * FROM profiles WHERE id = ?")
      .get(profileId);
    if (!existing) throw new Error(`Profile not found: ${profileId}`);

    if (opts.proxyId !== undefined && opts.proxyId !== null) {
      assertSafeId(opts.proxyId, "proxyId");
      const p = db
        .prepare("SELECT id FROM proxies WHERE id = ?")
        .get(opts.proxyId);
      if (!p) throw new Error(`Proxy not found: ${opts.proxyId}`);
    }

    let fp = {};
    try {
      fp = JSON.parse(existing.fingerprint_json || "{}");
    } catch {
      fp = buildFingerprint();
    }

    if (opts.newIdentity) {
      fp.seed = randomSeed();
    }
    if (opts.browserEngine) fp.browserEngine = opts.browserEngine;
    if (opts.language) {
      fp.language = opts.language;
      const base = opts.language.split("-")[0];
      fp.languages = base !== opts.language ? [opts.language, base] : [opts.language];
    }
    if (opts.timezone !== undefined) fp.timezone = opts.timezone;

    const nextName =
      opts.name !== undefined ? String(opts.name).trim() : existing.name;
    if (!nextName) throw new Error("Profile name cannot be empty");

    const nextNotes =
      opts.notes !== undefined ? opts.notes : existing.notes;
    const nextTags =
      opts.tags !== undefined
        ? JSON.stringify(opts.tags)
        : existing.tags_json;
    const nextProxy =
      opts.proxyId !== undefined ? opts.proxyId : existing.proxy_id;
    const nextStartupUrl =
      opts.startupUrl !== undefined ? opts.startupUrl : existing.startup_url;
    const now = new Date().toISOString();

    db.prepare(
      `UPDATE profiles
       SET name = ?, notes = ?, tags_json = ?, proxy_id = ?,
           fingerprint_json = ?, startup_url = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      nextName,
      nextNotes,
      nextTags,
      nextProxy,
      JSON.stringify(fp),
      nextStartupUrl,
      now,
      profileId
    );
    checkpointWal(db);

    return {
      id: profileId,
      name: nextName,
      proxyId: nextProxy,
      browserEngine: fp.browserEngine,
      seed: fp.seed,
      startupUrl: nextStartupUrl,
      updatedAt: now,
    };
  } finally {
    db.close();
  }
}

export function deleteProfile(profileId, removeDataDir = true) {
  assertSafeId(profileId, "profileId");
  const db = openDb(false);
  let userDataDir = null;
  try {
    const existing = db
      .prepare("SELECT id, user_data_dir FROM profiles WHERE id = ?")
      .get(profileId);
    if (!existing) throw new Error(`Profile not found: ${profileId}`);
    userDataDir = existing.user_data_dir;
    db.prepare("DELETE FROM profiles WHERE id = ?").run(profileId);
    checkpointWal(db);
  } finally {
    db.close();
  }

  let removedDir = false;
  if (removeDataDir && userDataDir) {
    const resolvedBase = path.resolve(PROFILES_DIR) + path.sep;
    const resolvedTarget = path.resolve(userDataDir);
    if (resolvedTarget.startsWith(resolvedBase) && fs.existsSync(resolvedTarget)) {
      removedDir = removeDirWithRetry(resolvedTarget);
    }
  }
  return { deleted: true, profileId, removedDir };
}

export const ANDROID_PRESETS = {
  "samsung-s24-ultra": {
    presetId: "samsung-s24-ultra",
    brand: "samsung",
    manufacturer: "samsung",
    model: "SM-S928B",
    device: "e3q",
    productName: "e3qxxx",
    board: "pineapple",
    hardware: "qcom",
    buildFingerprint:
      "samsung/e3qxxx/e3q:14/UP1A.231005.007/S928BXXU1AXB5:user/release-keys",
    buildDisplayId: "UP1A.231005.007.S928BXXU1AXB5",
    securityPatch: "2024-03-01",
    carrierName: "T-Mobile",
    mccMnc: "310260",
    screenWidth: 1080,
    screenHeight: 2340,
    dpi: 450,
  },
  "pixel-7a": {
    presetId: "pixel-7a",
    brand: "google",
    manufacturer: "Google",
    model: "Pixel 7a",
    device: "lynx",
    productName: "lynx",
    board: "lynx",
    hardware: "lynx",
    buildFingerprint:
      "google/lynx/lynx:14/AP1A.240305.019.A1/11445699:user/release-keys",
    buildDisplayId: "AP1A.240305.019.A1",
    securityPatch: "2024-03-05",
    carrierName: "T-Mobile",
    mccMnc: "310260",
    screenWidth: 1080,
    screenHeight: 2400,
    dpi: 420,
  },
  "pixel-8-pro": {
    presetId: "pixel-8-pro",
    brand: "google",
    manufacturer: "Google",
    model: "Pixel 8 Pro",
    device: "husky",
    productName: "husky",
    board: "husky",
    hardware: "husky",
    buildFingerprint:
      "google/husky/husky:14/AP1A.240305.019.A1/11445699:user/release-keys",
    buildDisplayId: "AP1A.240305.019.A1",
    securityPatch: "2024-03-05",
    carrierName: "Verizon",
    mccMnc: "311480",
    screenWidth: 1344,
    screenHeight: 2992,
    dpi: 489,
  },
  "asus-rog-phone-8": {
    presetId: "asus-rog-phone-8",
    brand: "asus",
    manufacturer: "asus",
    model: "ASUS_AI2401",
    device: "AI2401",
    productName: "WW_AI2401",
    board: "pineapple",
    hardware: "qcom",
    buildFingerprint:
      "asus/WW_AI2401/AI2401:14/UKQ1.231003.002/34.1420.1420.309:user/release-keys",
    buildDisplayId: "UKQ1.231003.002.34.1420.1420.309",
    securityPatch: "2024-03-01",
    carrierName: "AT&T",
    mccMnc: "310410",
    screenWidth: 1080,
    screenHeight: 2400,
    dpi: 395,
  },
};

function randomSerialNo() {
  const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  let out = "";
  for (let i = 0; i < 12; i++) {
    out += chars[crypto.randomInt(0, chars.length)];
  }
  return out;
}

function randomAndroidId() {
  return crypto.randomBytes(8).toString("hex");
}

function randomWifiMac() {
  const bytes = crypto.randomBytes(6);
  bytes[0] = (bytes[0] & 0xfc) | 0x02;
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(":");
}

function randomAndroidSeed() {
  return crypto.randomInt(1000000000, 281474976710655);
}

export function buildAndroidFingerprint(opts = {}) {
  const presetKey = opts.presetId || "samsung-s24-ultra";
  const base = ANDROID_PRESETS[presetKey] || ANDROID_PRESETS["samsung-s24-ultra"];
  return {
    presetId: base.presetId,
    seed: Number.isInteger(opts.seed) ? opts.seed : randomAndroidSeed(),
    brand: opts.brand || base.brand,
    manufacturer: opts.manufacturer || base.manufacturer,
    model: opts.model || base.model,
    device: opts.device || base.device,
    productName: opts.productName || base.productName,
    board: opts.board || base.board,
    hardware: opts.hardware || base.hardware,
    buildFingerprint: opts.buildFingerprint || base.buildFingerprint,
    buildDisplayId: opts.buildDisplayId || base.buildDisplayId,
    securityPatch: opts.securityPatch || base.securityPatch,
    serialNo: opts.serialNo || randomSerialNo(),
    androidId: opts.androidId || randomAndroidId(),
    wifiMac: opts.wifiMac || randomWifiMac(),
    carrierName: opts.carrierName || base.carrierName,
    mccMnc: opts.mccMnc || base.mccMnc,
    screenWidth: opts.screenWidth ?? base.screenWidth,
    screenHeight: opts.screenHeight ?? base.screenHeight,
    dpi: opts.dpi ?? base.dpi,
    locale: opts.locale || "en-US",
    timezone: opts.timezone ?? null,
  };
}

function parseAndroidRow(r) {
  let fp = {};
  try {
    fp = JSON.parse(r.fingerprint_json || "{}");
  } catch {
    fp = {};
  }
  return {
    id: r.id,
    seqId: r.seq_id,
    name: r.name,
    notes: r.notes,
    proxyId: r.proxy_id,
    avdName: r.avd_name,
    avdDir: r.avd_dir,
    systemImageId: r.system_image_id,
    ramMb: r.ram_mb,
    cpuCores: r.cpu_cores,
    storageGb: r.storage_gb,
    gpuMode: r.gpu_mode,
    quickBoot: Boolean(r.quick_boot),
    fingerprint: fp,
    lastOpenedAt: r.last_opened_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function listAndroidDevices() {
  const db = openDb(true);
  try {
    const rows = db
      .prepare(
        `SELECT * FROM android_devices ORDER BY seq_id ASC, created_at ASC`
      )
      .all();
    return rows.map(parseAndroidRow);
  } finally {
    db.close();
  }
}

export function getAndroidDevice(idOrName) {
  const all = listAndroidDevices();
  const byId = all.find((d) => d.id === idOrName);
  if (byId) return byId;
  const byAvd = all.find((d) => d.avdName === idOrName);
  if (byAvd) return byAvd;
  const byName = all.filter((d) => d.name === idOrName);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) {
    throw new Error(`Multiple Android devices named "${idOrName}"; pass exact UUID or avdName.`);
  }
  throw new Error(`Android device not found: ${idOrName}`);
}

export function createAndroidDevice(opts) {
  const name = (opts.name || "").trim();
  if (!name) throw new Error("Android device name is required");

  const id = crypto.randomUUID();
  const avdName = `mailogin_${id.replace(/-/g, "").slice(0, 10)}`;
  const avdDir = path.join(ANDROID_AVDS_DIR, `${avdName}.avd`);
  const now = new Date().toISOString();
  const fp = buildAndroidFingerprint(opts);

  fs.mkdirSync(avdDir, { recursive: true });

  const db = openDb(false);
  try {
    if (opts.proxyId) {
      assertSafeId(opts.proxyId, "proxyId");
      const exists = db
        .prepare("SELECT id FROM proxies WHERE id = ?")
        .get(opts.proxyId);
      if (!exists) throw new Error(`Proxy not found: ${opts.proxyId}`);
    }

    db.exec("BEGIN IMMEDIATE;");
    const row = db
      .prepare("SELECT COALESCE(MAX(seq_id), 0) AS max_seq FROM android_devices")
      .get();
    const seqId = Number(row?.max_seq || 0) + 1;

    db.prepare(
      `INSERT INTO android_devices (
        id, seq_id, name, notes, proxy_id, avd_name, avd_dir, system_image_id,
        fingerprint_json, ram_mb, cpu_cores, storage_gb, gpu_mode, quick_boot,
        last_opened_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
    ).run(
      id,
      seqId,
      name,
      opts.notes ?? null,
      opts.proxyId ?? null,
      avdName,
      avdDir,
      opts.systemImageId ?? null,
      JSON.stringify(fp),
      opts.ramMb ?? 4096,
      opts.cpuCores ?? 4,
      opts.storageGb ?? 8,
      opts.gpuMode || "auto",
      opts.quickBoot === false ? 0 : 1,
      now,
      now
    );
    db.exec("COMMIT;");
    checkpointWal(db);

    return getAndroidDevice(id);
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // ignore
    }
    throw err;
  } finally {
    db.close();
  }
}

export function updateAndroidDevice(deviceId, opts = {}) {
  assertSafeId(deviceId, "deviceId");
  const db = openDb(false);
  try {
    const existing = db
      .prepare("SELECT * FROM android_devices WHERE id = ?")
      .get(deviceId);
    if (!existing) throw new Error(`Android device not found: ${deviceId}`);

    if (opts.proxyId !== undefined && opts.proxyId !== null) {
      assertSafeId(opts.proxyId, "proxyId");
      const p = db
        .prepare("SELECT id FROM proxies WHERE id = ?")
        .get(opts.proxyId);
      if (!p) throw new Error(`Proxy not found: ${opts.proxyId}`);
    }

    let fp = {};
    try {
      fp = JSON.parse(existing.fingerprint_json || "{}");
    } catch {
      fp = buildAndroidFingerprint();
    }

    if (opts.newIdentity) {
      fp.seed = randomAndroidSeed();
      fp.serialNo = randomSerialNo();
      fp.androidId = randomAndroidId();
      fp.wifiMac = randomWifiMac();
    }
    if (opts.locale) fp.locale = opts.locale;
    if (opts.timezone !== undefined) fp.timezone = opts.timezone;

    const nextName =
      opts.name !== undefined ? String(opts.name).trim() : existing.name;
    if (!nextName) throw new Error("Device name cannot be empty");

    const nextNotes = opts.notes !== undefined ? opts.notes : existing.notes;
    const nextProxy = opts.proxyId !== undefined ? opts.proxyId : existing.proxy_id;
    const nextRam = opts.ramMb ?? existing.ram_mb;
    const nextCpu = opts.cpuCores ?? existing.cpu_cores;
    const nextStorage = opts.storageGb ?? existing.storage_gb;
    const nextGpu = opts.gpuMode || existing.gpu_mode;
    const nextQuickBoot =
      opts.quickBoot !== undefined ? (opts.quickBoot ? 1 : 0) : existing.quick_boot;
    const now = new Date().toISOString();

    db.prepare(
      `UPDATE android_devices
       SET name = ?, notes = ?, proxy_id = ?, fingerprint_json = ?,
           ram_mb = ?, cpu_cores = ?, storage_gb = ?, gpu_mode = ?, quick_boot = ?,
           updated_at = ?
       WHERE id = ?`
    ).run(
      nextName,
      nextNotes,
      nextProxy,
      JSON.stringify(fp),
      nextRam,
      nextCpu,
      nextStorage,
      nextGpu,
      nextQuickBoot,
      now,
      deviceId
    );
    checkpointWal(db);

    return getAndroidDevice(deviceId);
  } finally {
    db.close();
  }
}

export function deleteAndroidDevice(deviceId, removeAvdDir = true) {
  assertSafeId(deviceId, "deviceId");
  const db = openDb(false);
  let avdDir = null;
  let avdName = null;
  try {
    const existing = db
      .prepare("SELECT id, avd_name, avd_dir FROM android_devices WHERE id = ?")
      .get(deviceId);
    if (!existing) throw new Error(`Android device not found: ${deviceId}`);
    avdDir = existing.avd_dir;
    avdName = existing.avd_name;
    db.prepare("DELETE FROM android_devices WHERE id = ?").run(deviceId);
    checkpointWal(db);
  } finally {
    db.close();
  }

  let removedDir = false;
  if (removeAvdDir && avdDir) {
    const resolvedBase = path.resolve(ANDROID_AVDS_DIR) + path.sep;
    const resolvedTarget = path.resolve(avdDir);
    if (resolvedTarget.startsWith(resolvedBase) && fs.existsSync(resolvedTarget)) {
      removedDir = removeDirWithRetry(resolvedTarget);
    }
    if (avdName) {
      const iniPath = path.resolve(ANDROID_AVDS_DIR, `${avdName}.ini`);
      if (iniPath.startsWith(resolvedBase) && fs.existsSync(iniPath)) {
        try {
          fs.unlinkSync(iniPath);
        } catch {
          syncSleep(300);
          if (fs.existsSync(iniPath)) fs.unlinkSync(iniPath);
        }
      }
    }
  }
  return { deleted: true, deviceId, avdName, removedDir };
}
