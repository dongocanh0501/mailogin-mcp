import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ANDROID_AVDS_DIR } from "./db.mjs";

const execFileAsync = promisify(execFile);

const isWin = process.platform === "win32";
export const ANDROID_HOME =
  process.env.ANDROID_HOME ||
  process.env.ANDROID_SDK_ROOT ||
  (isWin
    ? path.join(
        process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
        "Android",
        "Sdk"
      )
    : path.join(os.homedir(), "Android", "Sdk"));
const adbCandidate = path.join(
  ANDROID_HOME,
  "platform-tools",
  isWin ? "adb.exe" : "adb"
);
export const ADB_BIN =
  process.env.MAILOGIN_ADB_BIN ||
  (fs.existsSync(adbCandidate) ? adbCandidate : isWin ? "adb.exe" : "adb");
export const EMU_BIN =
  process.env.MAILOGIN_EMU_BIN ||
  path.join(ANDROID_HOME, "emulator", isWin ? "emulator.exe" : "emulator");

function assertBinary(binPath, label) {
  if (binPath.includes(path.sep) && !fs.existsSync(binPath)) {
    throw new Error(`${label} not found at ${binPath}`);
  }
}

async function runAdb(args, { serial, timeoutMs = 15000, encoding = "utf8" } = {}) {
  assertBinary(ADB_BIN, "adb");
  const fullArgs = serial ? ["-s", serial, ...args] : args;
  const { stdout, stderr } = await execFileAsync(ADB_BIN, fullArgs, {
    timeout: timeoutMs,
    maxBuffer: 25 * 1024 * 1024,
    encoding,
  });
  return { stdout, stderr };
}

function detectSystemImage(systemImageId) {
  const sysRoot = path.join(ANDROID_HOME, "system-images");
  if (!fs.existsSync(sysRoot)) {
    throw new Error(`No Android system-images found under ${sysRoot}`);
  }
  const candidates = [];
  for (const api of fs.readdirSync(sysRoot)) {
    const apiDir = path.join(sysRoot, api);
    if (!fs.statSync(apiDir).isDirectory()) continue;
    for (const tag of fs.readdirSync(apiDir)) {
      const tagDir = path.join(apiDir, tag);
      if (!fs.statSync(tagDir).isDirectory()) continue;
      for (const abi of fs.readdirSync(tagDir)) {
        const abiDir = path.join(tagDir, abi);
        if (!fs.statSync(abiDir).isDirectory()) continue;
        const rel = `system-images/${api}/${tag}/${abi}/`;
        candidates.push({ api, tag, abi, rel });
      }
    }
  }
  if (candidates.length === 0) {
    throw new Error(`No Android system-images installed in ${sysRoot}`);
  }
  if (systemImageId) {
    const exact = candidates.find(
      (c) => c.rel.includes(systemImageId) || `${c.api}/${c.tag}/${c.abi}` === systemImageId
    );
    if (exact) return exact;
  }
  return (
    candidates.find((c) => c.abi === "x86_64" && c.tag.includes("playstore")) ||
    candidates.find((c) => c.abi === "x86_64") ||
    candidates[0]
  );
}

export function ensureAvdFiles(device) {
  fs.mkdirSync(ANDROID_AVDS_DIR, { recursive: true });
  fs.mkdirSync(device.avdDir, { recursive: true });

  const img = detectSystemImage(device.systemImageId);
  const apiTarget = img.api.startsWith("android-") ? img.api : "android-34";
  const fp = device.fingerprint || {};
  const iniPath = path.join(ANDROID_AVDS_DIR, `${device.avdName}.ini`);
  const cfgPath = path.join(device.avdDir, "config.ini");

  if (!fs.existsSync(iniPath)) {
    fs.writeFileSync(
      iniPath,
      [
        "avd.ini.encoding=UTF-8",
        `path=${device.avdDir}`,
        `path.rel=avd/${device.avdName}.avd`,
        `target=${apiTarget}`,
        "",
      ].join("\n")
    );
  }

  if (!fs.existsSync(cfgPath)) {
    const tagDisplay =
      img.tag === "google_apis_playstore"
        ? "Google Play"
        : img.tag === "google_apis"
          ? "Google APIs"
          : "Default Android";
    const playEnabled = img.tag.includes("playstore") ? "true" : "false";
    const lines = [
      `AvdId=${device.avdName}`,
      `PlayStore.enabled=${playEnabled}`,
      `abi.type=${img.abi}`,
      `avd.ini.displayname=${device.name}`,
      "avd.ini.encoding=UTF-8",
      `disk.dataPartition.size=${(device.storageGb || 8) * 1024}M`,
      "hw.camera.back=virtualscene",
      "hw.camera.front=emulated",
      `hw.cpu.arch=${img.abi}`,
      `hw.cpu.ncore=${device.cpuCores || 4}`,
      `hw.device.manufacturer=${fp.manufacturer || "Google"}`,
      `hw.device.name=${fp.presetId || "pixel_7a"}`,
      "hw.gps=yes",
      "hw.gpu.enabled=yes",
      `hw.gpu.mode=${device.gpuMode || "auto"}`,
      "hw.gyroscope=yes",
      "hw.keyboard=yes",
      `hw.lcd.density=${fp.dpi || 420}`,
      `hw.lcd.height=${fp.screenHeight || 2400}`,
      `hw.lcd.width=${fp.screenWidth || 1080}`,
      `hw.ramSize=${device.ramMb || 4096}`,
      "hw.sdCard=yes",
      "hw.sensors.orientation=yes",
      "hw.sensors.proximity=yes",
      `image.sysdir.1=${img.rel}`,
      "runtime.network.latency=none",
      "runtime.network.speed=full",
      "showDeviceFrame=no",
      `tag.display=${tagDisplay}`,
      `tag.id=${img.tag}`,
      "",
    ];
    fs.writeFileSync(cfgPath, lines.join("\n"));
  }
  return { iniPath, cfgPath, systemImage: img.rel };
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => {
      srv.close(() => resolve(true));
    });
  });
}

async function allocateEmulatorPort() {
  for (let p = 5554; p <= 5584; p += 2) {
    if ((await isPortFree(p)) && (await isPortFree(p + 1))) {
      return p;
    }
  }
  throw new Error("No free Android emulator console port in range 5554..5584");
}

export async function listRunningEmulators() {
  let stdout = "";
  try {
    ({ stdout } = await runAdb(["devices"], { timeoutMs: 5000 }));
  } catch {
    return [];
  }
  const lines = stdout
    .split(/\r?\n/)
    .slice(1)
    .map((l) => l.trim())
    .filter(Boolean);
  const running = [];
  for (const line of lines) {
    const [serial, state] = line.split(/\s+/);
    if (!serial || !serial.startsWith("emulator-") || state === "offline") continue;
    let avdName = null;
    try {
      const res = await runAdb(["emu", "avd", "name"], { serial, timeoutMs: 3000 });
      avdName = res.stdout.split(/\r?\n/)[0]?.trim() || null;
    } catch {
      avdName = null;
    }
    let bootCompleted = false;
    try {
      const prop = await runAdb(["shell", "getprop", "sys.boot_completed"], {
        serial,
        timeoutMs: 3000,
      });
      bootCompleted = prop.stdout.trim() === "1";
    } catch {
      bootCompleted = false;
    }
    const port = Number(serial.replace("emulator-", "")) || null;
    running.push({ serial, state, avdName, consolePort: port, bootCompleted });
  }
  return running;
}

export async function startDevice(
  device,
  { headless = false, waitBoot = true, timeoutMs = 75000, proxy = null } = {}
) {
  const existing = (await listRunningEmulators()).find(
    (r) => r.avdName === device.avdName
  );
  if (existing) {
    return {
      ok: true,
      alreadyRunning: true,
      attachedFromUi: true,
      deviceId: device.id,
      avdName: device.avdName,
      adbSerial: existing.serial,
      consolePort: existing.consolePort,
      bootCompleted: existing.bootCompleted,
    };
  }

  assertBinary(EMU_BIN, "Android emulator");
  ensureAvdFiles(device);
  const port = await allocateEmulatorPort();
  const serial = `emulator-${port}`;
  const fp = device.fingerprint || {};

  const args = [
    "-avd",
    device.avdName,
    "-port",
    String(port),
    "-no-boot-anim",
    "-no-audio",
  ];
  if (headless) args.push("-no-window");
  if (!device.quickBoot) args.push("-no-snapshot-load");
  if (fp.serialNo) args.push("-android-serialno", fp.serialNo);
  if (fp.wifiMac) args.push("-wifi-mac-address", fp.wifiMac);
  if (fp.timezone) args.push("-timezone", fp.timezone);

  const child = spawn(EMU_BIN, args, {
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      ANDROID_HOME,
      ANDROID_SDK_ROOT: ANDROID_HOME,
      ANDROID_AVD_HOME: ANDROID_AVDS_DIR,
    },
  });
  child.unref();

  let bootCompleted = false;
  if (waitBoot) {
    const deadline = Date.now() + Math.min(timeoutMs, 120000);
    while (Date.now() < deadline) {
      try {
        const res = await runAdb(["shell", "getprop", "sys.boot_completed"], {
          serial,
          timeoutMs: 2500,
        });
        if (res.stdout.trim() === "1") {
          bootCompleted = true;
          break;
        }
      } catch {
        // still booting
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!bootCompleted) {
      throw new Error(
        `Emulator ${serial} (${device.avdName}) did not finish booting within ${timeoutMs}ms`
      );
    }
  }

  let proxyApplied = null;
  if (bootCompleted && proxy && proxy.host && proxy.port) {
    const proto = String(proxy.protocol || "http").toLowerCase();
    if (proto === "http" || proto === "https") {
      try {
        await runAdb(
          ["shell", "settings", "put", "global", "http_proxy", `${proxy.host}:${proxy.port}`],
          { serial, timeoutMs: 8000 }
        );
        proxyApplied = {
          applied: true,
          value: `${proxy.host}:${proxy.port}`,
          note: proxy.username
            ? "Authenticated proxy set via global http_proxy; Android system dialog or app-level auth may be required."
            : null,
        };
      } catch (err) {
        proxyApplied = { applied: false, error: err.message };
      }
    } else {
      proxyApplied = {
        applied: false,
        note: `Protocol '${proto}' cannot be applied via Android global http_proxy; configure it inside the device/VPN app.`,
      };
    }
  }

  return {
    ok: true,
    alreadyRunning: false,
    attachedFromUi: false,
    deviceId: device.id,
    avdName: device.avdName,
    pid: child.pid,
    adbSerial: serial,
    consolePort: port,
    headless,
    bootCompleted,
    proxyApplied,
  };
}

export async function stopDevice(serial, { waitExitMs = 20000 } = {}) {
  await runAdb(["emu", "kill"], { serial, timeoutMs: 8000 });
  let fullyExited = false;
  const deadline = Date.now() + Math.max(2000, waitExitMs);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const { stdout } = await runAdb(["devices"], { timeoutMs: 4000 });
      const stillPresent = stdout
        .split(/\r?\n/)
        .slice(1)
        .some((line) => line.trim().startsWith(`${serial}\t`) || line.trim().startsWith(`${serial} `));
      if (!stillPresent) {
        fullyExited = true;
        break;
      }
    } catch {
      // retry
    }
  }
  return { ok: true, stopped: serial, fullyExited };
}

export async function getCurrentApp(serial) {
  const { stdout } = await runAdb(
    ["shell", "dumpsys window | grep -E 'mCurrentFocus|mFocusedApp'"],
    { serial, timeoutMs: 5000 }
  ).catch(() => ({ stdout: "" }));
  const match = stdout.match(/([a-zA-Z0-9._]+)\/([a-zA-Z0-9._$]+)/);
  return match
    ? { packageName: match[1], activity: match[2] }
    : { packageName: null, activity: null };
}

function decodeXmlEntities(s) {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function parseUiXml(xml, maxElements = 100, interactiveOnly = true) {
  const elements = [];
  const nodeRe = /<node\s+([^>]+?)\/?>/g;
  const attrRe = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
  let m;
  while ((m = nodeRe.exec(xml)) !== null) {
    const attrs = {};
    let am;
    while ((am = attrRe.exec(m[1])) !== null) {
      attrs[am[1]] = decodeXmlEntities(am[2]);
    }
    const boundsMatch = (attrs.bounds || "").match(
      /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/
    );
    if (!boundsMatch) continue;
    const x1 = Number(boundsMatch[1]);
    const y1 = Number(boundsMatch[2]);
    const x2 = Number(boundsMatch[3]);
    const y2 = Number(boundsMatch[4]);
    const w = x2 - x1;
    const h = y2 - y1;
    if (w <= 0 || h <= 0) continue;

    const text = (attrs.text || "").trim();
    const contentDesc = (attrs["content-desc"] || "").trim();
    const resourceId = (attrs["resource-id"] || "").trim();
    const clickable = attrs.clickable === "true";
    const scrollable = attrs.scrollable === "true";
    const editable = (attrs.class || "").includes("EditText");
    const focused = attrs.focused === "true";

    if (interactiveOnly) {
      if (!text && !contentDesc && !clickable && !scrollable && !editable) {
        continue;
      }
    } else if (!text && !contentDesc && !resourceId && !clickable && !scrollable && !editable) {
      continue;
    }

    elements.push({
      ref: `a${elements.length + 1}`,
      index: elements.length,
      className: (attrs.class || "").split(".").pop() || attrs.class,
      text: text || undefined,
      contentDesc: contentDesc || undefined,
      resourceId: resourceId || undefined,
      clickable: clickable || undefined,
      scrollable: scrollable || undefined,
      editable: editable || undefined,
      focused: focused || undefined,
      bounds: { x1, y1, x2, y2 },
      x: Math.round((x1 + x2) / 2),
      y: Math.round((y1 + y2) / 2),
    });
    if (elements.length >= maxElements) break;
  }
  return elements;
}

export async function uiSnapshot(
  serial,
  { maxElements = 100, interactiveOnly = true } = {}
) {
  const dumpPath = "/sdcard/window_dump.xml";
  let lastErr = null;
  let xml = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await runAdb(["shell", "uiautomator", "dump", dumpPath], {
        serial,
        timeoutMs: 12000,
      });
      const res = await runAdb(["exec-out", "cat", dumpPath], {
        serial,
        timeoutMs: 8000,
      });
      if (res.stdout && res.stdout.includes("<hierarchy")) {
        xml = res.stdout;
        break;
      }
      lastErr = new Error("Empty or invalid uiautomator XML output");
    } catch (err) {
      lastErr = err;
    }
    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  if (!xml) {
    throw lastErr || new Error("Failed to dump Android UI hierarchy");
  }
  const currentApp = await getCurrentApp(serial);
  const elements = parseUiXml(xml, maxElements, interactiveOnly);
  return {
    serial,
    currentApp,
    interactiveOnly,
    elementCount: elements.length,
    elements,
  };
}

function findMatchingElement(elements, { text, resourceId, contentDesc, index }) {
  if (typeof index === "number") {
    const el = elements[index];
    if (!el) throw new Error(`UI element index ${index} out of range (0..${elements.length - 1})`);
    return el;
  }
  const el = elements.find((e) => {
    if (resourceId && (e.resourceId === resourceId || e.resourceId?.endsWith(`/${resourceId}`))) {
      return true;
    }
    if (text && (e.text === text || e.text?.toLowerCase().includes(text.toLowerCase()))) {
      return true;
    }
    if (
      contentDesc &&
      (e.contentDesc === contentDesc ||
        e.contentDesc?.toLowerCase().includes(contentDesc.toLowerCase()))
    ) {
      return true;
    }
    return false;
  });
  if (!el) {
    throw new Error(
      `UI element not found (${JSON.stringify({ text, resourceId, contentDesc })})`
    );
  }
  return el;
}

export async function tap(
  serial,
  { text, resourceId, contentDesc, index, x, y, longPressMs } = {}
) {
  let tx = x;
  let ty = y;
  let matched = null;
  if (
    text !== undefined ||
    resourceId !== undefined ||
    contentDesc !== undefined ||
    typeof index === "number"
  ) {
    const snap = await uiSnapshot(serial, { maxElements: 150 });
    matched = findMatchingElement(snap.elements, {
      text,
      resourceId,
      contentDesc,
      index,
    });
    tx = matched.x;
    ty = matched.y;
  }
  if (typeof tx !== "number" || typeof ty !== "number") {
    throw new Error("Provide x/y coordinates or a selector (text/resourceId/contentDesc/index)");
  }
  const ix = Math.round(tx);
  const iy = Math.round(ty);
  if (longPressMs && longPressMs > 0) {
    await runAdb(
      ["shell", "input", "swipe", String(ix), String(iy), String(ix), String(iy), String(longPressMs)],
      { serial }
    );
  } else {
    await runAdb(["shell", "input", "tap", String(ix), String(iy)], { serial });
  }
  return {
    tapped: true,
    x: ix,
    y: iy,
    longPressMs: longPressMs || 0,
    matched: matched ? { text: matched.text, resourceId: matched.resourceId, index: matched.index } : null,
  };
}

async function getScreenSize(serial) {
  const { stdout } = await runAdb(["shell", "wm", "size"], { serial, timeoutMs: 4000 });
  const m = stdout.match(/(\d+)x(\d+)/);
  return m ? { width: Number(m[1]), height: Number(m[2]) } : { width: 1080, height: 2340 };
}

export async function swipe(serial, { direction, x1, y1, x2, y2, durationMs = 300 } = {}) {
  let sx1 = x1;
  let sy1 = y1;
  let sx2 = x2;
  let sy2 = y2;
  if (direction) {
    const { width, height } = await getScreenSize(serial);
    const cx = Math.round(width / 2);
    const cy = Math.round(height / 2);
    switch (direction) {
      case "up":
        sx1 = cx; sy1 = Math.round(height * 0.78); sx2 = cx; sy2 = Math.round(height * 0.25);
        break;
      case "down":
        sx1 = cx; sy1 = Math.round(height * 0.25); sx2 = cx; sy2 = Math.round(height * 0.78);
        break;
      case "left":
        sx1 = Math.round(width * 0.85); sy1 = cy; sx2 = Math.round(width * 0.15); sy2 = cy;
        break;
      case "right":
        sx1 = Math.round(width * 0.15); sy1 = cy; sx2 = Math.round(width * 0.85); sy2 = cy;
        break;
      default:
        throw new Error(`Invalid swipe direction: ${direction}`);
    }
  }
  if ([sx1, sy1, sx2, sy2].some((v) => typeof v !== "number")) {
    throw new Error("Provide direction or numeric x1, y1, x2, y2");
  }
  await runAdb(
    [
      "shell",
      "input",
      "swipe",
      String(Math.round(sx1)),
      String(Math.round(sy1)),
      String(Math.round(sx2)),
      String(Math.round(sy2)),
      String(Math.round(durationMs)),
    ],
    { serial }
  );
  return { swiped: true, x1: sx1, y1: sy1, x2: sx2, y2: sy2, durationMs };
}

function escapeAdbInputText(text) {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/ /g, "%s")
    .replace(/([&|;<>()$`"'*?\[\]#~=%])/g, "\\$1");
}

async function hasAdbKeyboard(serial) {
  const { stdout } = await runAdb(["shell", "ime", "list", "-s"], { serial, timeoutMs: 4000 }).catch(
    () => ({ stdout: "" })
  );
  return stdout.includes("com.android.adbkeyboard/.AdbIME");
}

export async function typeText(
  serial,
  { text, textSelector, resourceId, index, clear = false, pressEnter = false } = {}
) {
  if (textSelector || resourceId || typeof index === "number") {
    await tap(serial, { text: textSelector, resourceId, index });
    await new Promise((r) => setTimeout(r, 250));
  }
  if (clear) {
    await runAdb(["shell", "input", "keyevent", "KEYCODE_MOVE_END"], { serial });
    for (let i = 0; i < 40; i++) {
      await runAdb(["shell", "input", "keyevent", "KEYCODE_DEL"], { serial });
    }
  }
  const hasNonAscii = /[^\x20-\x7e]/.test(text);
  let method = "adb_input_text";
  if (hasNonAscii && (await hasAdbKeyboard(serial))) {
    const b64 = Buffer.from(text, "utf8").toString("base64");
    await runAdb(["shell", "ime", "set", "com.android.adbkeyboard/.AdbIME"], { serial });
    await runAdb(
      ["shell", "am", "broadcast", "-a", "ADB_INPUT_B64", "--es", "msg", b64],
      { serial }
    );
    method = "adb_keyboard_b64";
  } else {
    if (hasNonAscii) {
      throw new Error(
        "Non-ASCII/Vietnamese text requires ADBKeyboard (com.android.adbkeyboard/.AdbIME) installed on the emulator."
      );
    }
    await runAdb(["shell", "input", "text", escapeAdbInputText(text)], { serial });
  }
  if (pressEnter) {
    await runAdb(["shell", "input", "keyevent", "KEYCODE_ENTER"], { serial });
  }
  return { typed: true, length: text.length, method, pressEnter };
}

const ANDROID_KEY_MAP = {
  HOME: "KEYCODE_HOME",
  BACK: "KEYCODE_BACK",
  ENTER: "KEYCODE_ENTER",
  TAB: "KEYCODE_TAB",
  DEL: "KEYCODE_DEL",
  BACKSPACE: "KEYCODE_DEL",
  ESCAPE: "KEYCODE_ESCAPE",
  RECENTS: "KEYCODE_APP_SWITCH",
  APP_SWITCH: "KEYCODE_APP_SWITCH",
  MENU: "KEYCODE_MENU",
  POWER: "KEYCODE_POWER",
  VOLUME_UP: "KEYCODE_VOLUME_UP",
  VOLUME_DOWN: "KEYCODE_VOLUME_DOWN",
  SPACE: "KEYCODE_SPACE",
  UP: "KEYCODE_DPAD_UP",
  DOWN: "KEYCODE_DPAD_DOWN",
  LEFT: "KEYCODE_DPAD_LEFT",
  RIGHT: "KEYCODE_DPAD_RIGHT",
};

export async function pressKey(serial, key) {
  const upper = key.toUpperCase();
  const keycode = ANDROID_KEY_MAP[upper] || (upper.startsWith("KEYCODE_") ? upper : `KEYCODE_${upper}`);
  await runAdb(["shell", "input", "keyevent", keycode], { serial });
  return { pressed: keycode };
}

export async function waitFor(serial, { text, resourceId, contentDesc, timeoutMs = 10000 } = {}) {
  const deadline = Date.now() + Math.min(timeoutMs, 30000);
  while (Date.now() < deadline) {
    try {
      const snap = await uiSnapshot(serial, { maxElements: 150 });
      const el = findMatchingElement(snap.elements, { text, resourceId, contentDesc });
      return { matched: true, element: el };
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for Android UI (${JSON.stringify({ text, resourceId, contentDesc })})`
  );
}

export async function screenshot(serial, { savePath } = {}) {
  const { stdout } = await runAdb(["exec-out", "screencap", "-p"], {
    serial,
    timeoutMs: 12000,
    encoding: "buffer",
  });
  if (savePath) {
    const abs = path.resolve(savePath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, stdout);
    return { saved: abs, bytes: stdout.length };
  }
  return { base64: stdout.toString("base64"), mimeType: "image/png" };
}

export async function appAction(serial, { action, packageName, activity, apkPath, url } = {}) {
  switch (action) {
    case "list": {
      const { stdout } = await runAdb(["shell", "pm", "list", "packages", "-3"], { serial });
      const packages = stdout
        .split(/\r?\n/)
        .map((l) => l.replace(/^package:/, "").trim())
        .filter(Boolean);
      return { count: packages.length, packages };
    }
    case "install": {
      if (!apkPath) throw new Error("apkPath is required");
      const { stdout } = await runAdb(["install", "-r", path.resolve(apkPath)], {
        serial,
        timeoutMs: 60000,
      });
      return { installed: apkPath, output: stdout.trim() };
    }
    case "uninstall": {
      if (!packageName) throw new Error("packageName is required");
      const { stdout } = await runAdb(["uninstall", packageName], { serial });
      return { uninstalled: packageName, output: stdout.trim() };
    }
    case "open": {
      if (!packageName) throw new Error("packageName is required");
      if (activity) {
        const comp = activity.includes("/") ? activity : `${packageName}/${activity}`;
        await runAdb(["shell", "am", "start", "-n", comp], { serial });
      } else {
        await runAdb(
          ["shell", "monkey", "-p", packageName, "-c", "android.intent.category.LAUNCHER", "1"],
          { serial }
        );
      }
      return { opened: packageName };
    }
    case "open_url": {
      if (!url) throw new Error("url is required");
      await runAdb(
        ["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", url],
        { serial }
      );
      return { openedUrl: url };
    }
    case "stop": {
      if (!packageName) throw new Error("packageName is required");
      await runAdb(["shell", "am", "force-stop", packageName], { serial });
      return { stopped: packageName };
    }
    case "clear": {
      if (!packageName) throw new Error("packageName is required");
      await runAdb(["shell", "pm", "clear", packageName], { serial });
      return { cleared: packageName };
    }
    case "current": {
      return getCurrentApp(serial);
    }
    default:
      throw new Error(`Unknown app action: ${action}`);
  }
}

export async function deviceControl(serial, opts = {}) {
  switch (opts.action) {
    case "set_proxy": {
      if (!opts.host || !opts.port) throw new Error("host and port are required");
      await runAdb(
        ["shell", "settings", "put", "global", "http_proxy", `${opts.host}:${opts.port}`],
        { serial }
      );
      return { proxy: `${opts.host}:${opts.port}` };
    }
    case "clear_proxy": {
      await runAdb(["shell", "settings", "delete", "global", "http_proxy"], { serial });
      return { clearedProxy: true };
    }
    case "set_gps": {
      if (typeof opts.longitude !== "number" || typeof opts.latitude !== "number") {
        throw new Error("longitude and latitude numbers are required");
      }
      await runAdb(["emu", "geo", "fix", String(opts.longitude), String(opts.latitude)], {
        serial,
      });
      return { longitude: opts.longitude, latitude: opts.latitude };
    }
    case "push_file": {
      if (!opts.localPath || !opts.remotePath) throw new Error("localPath and remotePath required");
      await runAdb(["push", path.resolve(opts.localPath), opts.remotePath], {
        serial,
        timeoutMs: 30000,
      });
      return { pushed: opts.remotePath };
    }
    case "pull_file": {
      if (!opts.remotePath || !opts.localPath) throw new Error("remotePath and localPath required");
      const abs = path.resolve(opts.localPath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      await runAdb(["pull", opts.remotePath, abs], { serial, timeoutMs: 30000 });
      return { pulled: abs };
    }
    case "get_props": {
      const [model, brand, release, fp, wm] = await Promise.all([
        runAdb(["shell", "getprop", "ro.product.model"], { serial }).then((r) => r.stdout.trim()),
        runAdb(["shell", "getprop", "ro.product.brand"], { serial }).then((r) => r.stdout.trim()),
        runAdb(["shell", "getprop", "ro.build.version.release"], { serial }).then((r) =>
          r.stdout.trim()
        ),
        runAdb(["shell", "getprop", "ro.build.fingerprint"], { serial }).then((r) =>
          r.stdout.trim()
        ),
        getScreenSize(serial),
      ]);
      return { model, brand, androidVersion: release, buildFingerprint: fp, screen: wm };
    }
    case "forward_chrome_cdp": {
      const localPort = opts.localPort || 9322;
      await runAdb(
        ["forward", `tcp:${localPort}`, "localabstract:chrome_devtools_remote"],
        { serial }
      );
      return { cdpUrl: `http://127.0.0.1:${localPort}`, localPort };
    }
    case "shell": {
      if (!opts.command) throw new Error("command is required");
      const { stdout, stderr } = await runAdb(["shell", opts.command], {
        serial,
        timeoutMs: 15000,
      });
      return { stdout: stdout.slice(0, 8000), stderr: stderr.slice(0, 2000) };
    }
    default:
      throw new Error(`Unknown device control action: ${opts.action}`);
  }
}

export async function broadcastInput(serials, { type, payload = {} }) {
  const results = await Promise.all(
    serials.map(async (serial) => {
      try {
        let result;
        if (type === "tap") result = await tap(serial, payload);
        else if (type === "swipe") result = await swipe(serial, payload);
        else if (type === "type") result = await typeText(serial, payload);
        else if (type === "key") result = await pressKey(serial, payload.key || "HOME");
        else throw new Error(`Unsupported broadcast type: ${type}`);
        return { serial, ok: true, result };
      } catch (err) {
        return { serial, ok: false, error: err.message };
      }
    })
  );
  return { count: results.length, results };
}

export async function getAndroidDoctorInfo() {
  const sysRoot = path.join(ANDROID_HOME, "system-images");
  const systemImages = [];
  if (fs.existsSync(sysRoot)) {
    for (const api of fs.readdirSync(sysRoot)) {
      const apiDir = path.join(sysRoot, api);
      if (!fs.statSync(apiDir).isDirectory()) continue;
      for (const tag of fs.readdirSync(apiDir)) {
        const tagDir = path.join(apiDir, tag);
        if (!fs.statSync(tagDir).isDirectory()) continue;
        for (const abi of fs.readdirSync(tagDir)) {
          const abiDir = path.join(tagDir, abi);
          if (!fs.statSync(abiDir).isDirectory()) continue;
          systemImages.push(`${api}/${tag}/${abi}`);
        }
      }
    }
  }
  const running = await listRunningEmulators();
  const adbKeyboardBySerial = {};
  for (const r of running) {
    adbKeyboardBySerial[r.serial] = await hasAdbKeyboard(r.serial);
  }
  return {
    androidHome: ANDROID_HOME,
    androidHomeExists: fs.existsSync(ANDROID_HOME),
    adbBin: ADB_BIN,
    adbExists: ADB_BIN.includes(path.sep) ? fs.existsSync(ADB_BIN) : null,
    emuBin: EMU_BIN,
    emuExists: EMU_BIN.includes(path.sep) ? fs.existsSync(EMU_BIN) : null,
    avdsDir: ANDROID_AVDS_DIR,
    systemImages,
    runningEmulators: running,
    adbKeyboardBySerial,
  };
}
