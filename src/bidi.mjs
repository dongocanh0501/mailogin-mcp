import fs from "node:fs";
import path from "node:path";

const sessions = new Map();

function fromRemoteValue(rv) {
  if (!rv || typeof rv !== "object") return rv;
  switch (rv.type) {
    case "undefined":
    case "null":
      return null;
    case "boolean":
    case "string":
      return rv.value;
    case "number":
      if (typeof rv.value === "number") return rv.value;
      if (rv.value === "NaN") return NaN;
      if (rv.value === "Infinity") return Infinity;
      if (rv.value === "-Infinity") return -Infinity;
      if (rv.value === "-0") return -0;
      return Number(rv.value);
    case "bigint":
      return rv.value;
    case "date":
      return rv.value;
    case "array":
      return Array.isArray(rv.value) ? rv.value.map(fromRemoteValue) : [];
    case "set":
      return Array.isArray(rv.value) ? rv.value.map(fromRemoteValue) : [];
    case "object": {
      const obj = {};
      if (Array.isArray(rv.value)) {
        for (const [k, v] of rv.value) {
          obj[String(k)] = fromRemoteValue(v);
        }
      }
      return obj;
    }
    case "map": {
      const obj = {};
      if (Array.isArray(rv.value)) {
        for (const [k, v] of rv.value) {
          obj[String(fromRemoteValue(k))] = fromRemoteValue(v);
        }
      }
      return obj;
    }
    default:
      return rv.value !== undefined ? rv.value : null;
  }
}

async function getSession(wsUrl, timeoutMs = 15000) {
  if (!wsUrl) throw new Error("Missing BiDi wsUrl");
  const existing = sessions.get(wsUrl);
  if (existing && existing.ws.readyState === WebSocket.OPEN) {
    return existing;
  }
  if (existing && existing.connecting) {
    return existing.connecting;
  }

  const state = {
    ws: null,
    nextId: 1,
    pending: new Map(),
    sessionId: null,
    connecting: null,
  };

  const cleanup = () => {
    for (const p of state.pending.values()) {
      clearTimeout(p.timer);
      p.rej(new Error("BiDi WebSocket closed"));
    }
    state.pending.clear();
    if (sessions.get(wsUrl) === state) {
      sessions.delete(wsUrl);
    }
  };

  state.connecting = new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    state.ws = ws;

    const send = (method, params = {}, cmdTimeoutMs = timeoutMs) =>
      new Promise((res, rej) => {
        if (ws.readyState !== WebSocket.OPEN) {
          rej(new Error("BiDi WebSocket is not open"));
          return;
        }
        const id = state.nextId++;
        const timer = setTimeout(() => {
          state.pending.delete(id);
          rej(new Error(`BiDi timeout (${cmdTimeoutMs}ms) on ${method}`));
        }, cmdTimeoutMs);
        state.pending.set(id, { res, rej, timer });
        ws.send(JSON.stringify({ id, method, params }));
      });

    state.send = send;

    const openTimer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        // ignore
      }
      cleanup();
      reject(new Error(`BiDi WebSocket connect timeout (${timeoutMs}ms) at ${wsUrl}`));
    }, timeoutMs);

    ws.addEventListener("open", async () => {
      clearTimeout(openTimer);
      try {
        const res = await send("session.new", { capabilities: {} });
        state.sessionId = res.sessionId || null;
        state.connecting = null;
        resolve(state);
      } catch (err) {
        cleanup();
        reject(err);
      }
    });

    ws.addEventListener("message", (ev) => {
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.id && state.pending.has(msg.id)) {
        const entry = state.pending.get(msg.id);
        state.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.type === "error") {
          entry.rej(
            new Error(`BiDi error (${msg.error || "unknown"}): ${msg.message || JSON.stringify(msg)}`)
          );
        } else {
          entry.res(msg.result);
        }
      }
    });

    ws.addEventListener("close", () => {
      clearTimeout(openTimer);
      cleanup();
    });

    ws.addEventListener("error", () => {
      clearTimeout(openTimer);
      cleanup();
      reject(new Error(`BiDi WebSocket error at ${wsUrl}`));
    });
  });

  sessions.set(wsUrl, state);
  return state.connecting;
}

export async function closeSession(wsUrl) {
  const s = sessions.get(wsUrl);
  if (!s) return;
  sessions.delete(wsUrl);
  try {
    if (s.ws && s.ws.readyState === WebSocket.OPEN && s.send) {
      await s.send("session.end", {}, 2000).catch(() => {});
    }
  } finally {
    try {
      if (s.ws && (s.ws.readyState === WebSocket.OPEN || s.ws.readyState === WebSocket.CONNECTING)) {
        s.ws.close();
      }
    } catch {
      // ignore
    }
  }
}

async function evalInContext(wsUrl, contextId, expression, awaitPromise = true) {
  const s = await getSession(wsUrl);
  const res = await s.send("script.evaluate", {
    expression,
    target: { context: contextId },
    awaitPromise,
    resultOwnership: "none",
  });
  if (res.type === "exception") {
    const msg =
      res.exceptionDetails?.text ||
      fromRemoteValue(res.exceptionDetails?.exception) ||
      "BiDi evaluation exception";
    throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
  }
  return fromRemoteValue(res.result);
}

export async function listTargets(wsUrl) {
  const s = await getSession(wsUrl);
  const tree = await s.send("browsingContext.getTree", {});
  const contexts = Array.isArray(tree.contexts) ? tree.contexts : [];
  const targets = [];
  for (let i = 0; i < contexts.length; i++) {
    const c = contexts[i];
    let title = "";
    try {
      title = (await evalInContext(wsUrl, c.context, "document.title", false)) || "";
    } catch {
      title = "";
    }
    targets.push({
      index: i,
      id: c.context,
      title,
      url: c.url || "about:blank",
      webSocketDebuggerUrl: wsUrl,
    });
  }
  return targets;
}

export async function newTab(wsUrl, url = "about:blank") {
  const s = await getSession(wsUrl);
  const created = await s.send("browsingContext.create", { type: "tab" });
  const contextId = created.context;
  if (url && url !== "about:blank") {
    await s.send("browsingContext.navigate", {
      context: contextId,
      url,
      wait: "interactive",
    });
  }
  let title = "";
  try {
    title = (await evalInContext(wsUrl, contextId, "document.title", false)) || "";
  } catch {
    title = "";
  }
  return {
    id: contextId,
    title,
    url,
    webSocketDebuggerUrl: wsUrl,
  };
}

export async function activateTab(wsUrl, contextId) {
  const s = await getSession(wsUrl);
  await s.send("browsingContext.activate", { context: contextId });
  return { activated: contextId };
}

export async function closeTab(wsUrl, contextId) {
  const s = await getSession(wsUrl);
  await s.send("browsingContext.close", { context: contextId });
  return { closed: contextId };
}

export async function navigate(wsUrl, contextId, url, waitMs = 1500) {
  const s = await getSession(wsUrl);
  await s.send(
    "browsingContext.navigate",
    {
      context: contextId,
      url,
      wait: "interactive",
    },
    30000
  );
  if (waitMs > 0) {
    await new Promise((r) => setTimeout(r, Math.min(waitMs, 15000)));
  }
  return evalInContext(
    wsUrl,
    contextId,
    `({ title: document.title, url: location.href, readyState: document.readyState })`,
    false
  );
}

export async function snapshot(wsUrl, contextId, maxElements = 80, maxTextChars = 4000) {
  const expr = `(() => {
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      const s = getComputedStyle(el);
      return s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
    };
    const cssPath = (el) => {
      if (el.id) return '#' + CSS.escape(el.id);
      const testId = el.getAttribute('data-testid');
      if (testId) return '[data-testid="' + testId.replace(/"/g, '\\\\"') + '"]';
      const name = el.getAttribute('name');
      if (name) return el.tagName.toLowerCase() + '[name="' + name.replace(/"/g, '\\\\"') + '"]';
      const parts = [];
      let cur = el;
      while (cur && cur.nodeType === 1 && parts.length < 5) {
        let sel = cur.tagName.toLowerCase();
        if (cur.id) { parts.unshift('#' + CSS.escape(cur.id)); break; }
        const parent = cur.parentElement;
        if (parent) {
          const sibs = Array.from(parent.children).filter(c => c.tagName === cur.tagName);
          if (sibs.length > 1) sel += ':nth-of-type(' + (sibs.indexOf(cur) + 1) + ')';
        }
        parts.unshift(sel);
        cur = parent;
      }
      return parts.join(' > ');
    };
    const nodes = Array.from(document.querySelectorAll('a, button, input, textarea, select, [role="button"], [role="link"], [role="tab"], [contenteditable="true"]'));
    const elements = [];
    for (const el of nodes) {
      if (elements.length >= ${Number(maxElements)}) break;
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      const text = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().replace(/\\s+/g, ' ').slice(0, 120);
      elements.push({
        ref: 'e' + (elements.length + 1),
        index: elements.length,
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute('type') || undefined,
        role: el.getAttribute('role') || undefined,
        text: text || undefined,
        placeholder: el.getAttribute('placeholder') || undefined,
        href: el.tagName === 'A' ? (el.getAttribute('href') || '').slice(0, 160) : undefined,
        selector: cssPath(el),
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2)
      });
    }
    const bodyText = (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, ${Number(maxTextChars)});
    return {
      title: document.title,
      url: location.href,
      readyState: document.readyState,
      text: bodyText,
      elementCount: elements.length,
      elements
    };
  })()`;
  return evalInContext(wsUrl, contextId, expr, false);
}

export async function click(wsUrl, contextId, { selector, x, y }) {
  let cx = x;
  let cy = y;
  if (selector) {
    const box = await evalInContext(
      wsUrl,
      contextId,
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`,
      false
    );
    if (!box) throw new Error(`Selector not found: ${selector}`);
    cx = box.x;
    cy = box.y;
  }
  if (typeof cx !== "number" || typeof cy !== "number") {
    throw new Error("Provide either selector or numeric x and y");
  }
  const ix = Math.round(cx);
  const iy = Math.round(cy);
  const s = await getSession(wsUrl);
  await s.send("input.performActions", {
    context: contextId,
    actions: [
      {
        type: "pointer",
        id: "mouse",
        parameters: { pointerType: "mouse" },
        actions: [
          { type: "pointerMove", x: ix, y: iy, duration: 10 },
          { type: "pointerDown", button: 0 },
          { type: "pointerUp", button: 0 },
        ],
      },
    ],
  });
  return { clicked: true, selector: selector || null, x: ix, y: iy };
}

const BIDI_KEY_MAP = {
  Enter: "\uE007",
  Return: "\uE006",
  Escape: "\uE00C",
  Tab: "\uE004",
  Backspace: "\uE003",
  Delete: "\uE017",
  ArrowLeft: "\uE012",
  ArrowUp: "\uE013",
  ArrowRight: "\uE014",
  ArrowDown: "\uE015",
  Home: "\uE011",
  End: "\uE010",
  PageUp: "\uE00E",
  PageDown: "\uE00F",
  Space: " ",
};

function keyActionsForText(text) {
  const actions = [];
  for (const ch of text) {
    actions.push({ type: "keyDown", value: ch });
    actions.push({ type: "keyUp", value: ch });
  }
  return actions;
}

export async function typeText(
  wsUrl,
  contextId,
  { selector, text, clear = true, pressEnter = false }
) {
  const ok = await evalInContext(
    wsUrl,
    contextId,
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      el.focus();
      if (${Boolean(clear)}) {
        if ('value' in el) {
          const proto = Object.getPrototypeOf(el);
          const desc = Object.getOwnPropertyDescriptor(proto, 'value') || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
          if (desc && desc.set) desc.set.call(el, '');
          else el.value = '';
          el.dispatchEvent(new Event('input', { bubbles: true }));
        } else if (el.isContentEditable) {
          el.textContent = '';
        }
      }
      return true;
    })()`,
    false
  );
  if (!ok) throw new Error(`Selector not found: ${selector}`);

  const keyActions = [];
  if (text) keyActions.push(...keyActionsForText(text));
  if (pressEnter) {
    keyActions.push({ type: "keyDown", value: BIDI_KEY_MAP.Enter });
    keyActions.push({ type: "keyUp", value: BIDI_KEY_MAP.Enter });
  }
  if (keyActions.length > 0) {
    const s = await getSession(wsUrl);
    await s.send("input.performActions", {
      context: contextId,
      actions: [{ type: "key", id: "keyboard", actions: keyActions }],
    });
  }
  return { typed: true, selector, length: text.length, pressEnter };
}

export async function pressKey(wsUrl, contextId, key) {
  const value = BIDI_KEY_MAP[key] || (key.length === 1 ? key : BIDI_KEY_MAP.Enter);
  const s = await getSession(wsUrl);
  await s.send("input.performActions", {
    context: contextId,
    actions: [
      {
        type: "key",
        id: "keyboard",
        actions: [
          { type: "keyDown", value },
          { type: "keyUp", value },
        ],
      },
    ],
  });
  return { pressed: key };
}

export async function waitFor(wsUrl, contextId, { selector, text, timeoutMs = 10000 }) {
  const deadline = Date.now() + Math.min(timeoutMs, 30000);
  while (Date.now() < deadline) {
    const found = await evalInContext(
      wsUrl,
      contextId,
      `(() => {
        const selOk = ${selector ? `Boolean(document.querySelector(${JSON.stringify(selector)}))` : "true"};
        const txtOk = ${text ? `(document.body?.innerText || '').includes(${JSON.stringify(text)})` : "true"};
        return selOk && txtOk;
      })()`,
      false
    );
    if (found) return { matched: true, selector: selector || null, text: text || null };
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${selector || text}`);
}

export async function evaluate(wsUrl, contextId, expression) {
  return evalInContext(wsUrl, contextId, expression, true);
}

export async function screenshot(wsUrl, contextId, { fullPage = false, savePath } = {}) {
  const s = await getSession(wsUrl);
  const res = await s.send("browsingContext.captureScreenshot", {
    context: contextId,
    origin: fullPage ? "document" : "viewport",
  });
  const data = res.data;
  if (savePath) {
    const abs = path.resolve(savePath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, Buffer.from(data, "base64"));
    return { saved: abs, bytes: Buffer.byteLength(data, "base64"), format: "png", mimeType: "image/png" };
  }
  return { base64: data, format: "png", mimeType: "image/png", bytes: Buffer.byteLength(data, "base64") };
}

export async function getCookies(wsUrl, contextId) {
  const s = await getSession(wsUrl);
  const res = await s.send("storage.getCookies", {
    partition: contextId ? { type: "context", context: contextId } : undefined,
  });
  return res.cookies || [];
}

export async function setCookies(wsUrl, cookies) {
  const s = await getSession(wsUrl);
  const list = Array.isArray(cookies) ? cookies : [];
  for (const c of list) {
    await s.send("storage.setCookie", {
      cookie: {
        name: c.name,
        value: { type: "string", value: String(c.value ?? "") },
        domain: c.domain,
        path: c.path || "/",
        httpOnly: Boolean(c.httpOnly),
        secure: Boolean(c.secure),
        expiry: c.expires ? Math.floor(Number(c.expires)) : undefined,
      },
    });
  }
  return { set: list.length };
}

export async function clearCookies(wsUrl) {
  const s = await getSession(wsUrl);
  await s.send("storage.deleteCookies", {});
  return { cleared: true };
}
