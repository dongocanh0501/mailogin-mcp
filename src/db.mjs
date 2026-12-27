import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const DATA_DIR =
  process.env.MAILOGIN_DATA_DIR ||
  path.join(os.homedir(), ".local", "share", "com.antibrowser.desktop");
export const DB_PATH = path.join(DATA_DIR, "antibrowser.db");
export const PROFILES_DIR = path.join(DATA_DIR, "profiles");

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

const OS_PLATFORMS = {
  linux: "Linux x86_64",
  windows: "Win32",
  macos: "MacIntel",
};

export function randomSeed() {
  return crypto.randomInt(1, 0xffffffff);
}

export function buildFingerprint(opts = {}) {
  const osName = opts.os || "linux";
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
  } finally {
    db.close();
  }

  let removedDir = false;
  if (removeDataDir && userDataDir) {
    const resolvedBase = path.resolve(PROFILES_DIR) + path.sep;
    const resolvedTarget = path.resolve(userDataDir);
    if (resolvedTarget.startsWith(resolvedBase) && fs.existsSync(resolvedTarget)) {
      fs.rmSync(resolvedTarget, { recursive: true, force: true });
      removedDir = true;
    }
  }
  return { deleted: true, profileId, removedDir };
}
