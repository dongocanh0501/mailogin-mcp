import fs from "node:fs";
import path from "node:path";

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`CDP HTTP ${res.status} on ${url}: ${text.slice(0, 200)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export async function listTargets(cdpBaseUrl) {
  const list = await fetchJson(`${cdpBaseUrl}/json/list`);
  return (Array.isArray(list) ? list : [])
    .filter((t) => t.type === "page")
    .map((t, idx) => ({
      index: idx,
      id: t.id,
      title: t.title,
      url: t.url,
      webSocketDebuggerUrl: t.webSocketDebuggerUrl,
    }));
}

export async function newTab(cdpBaseUrl, url = "about:blank") {
  const targetUrl = `${cdpBaseUrl}/json/new?${encodeURIComponent(url)}`;
  let tab;
  try {
    tab = await fetchJson(targetUrl, { method: "PUT" });
  } catch {
    tab = await fetchJson(targetUrl, { method: "GET" });
  }
  return {
    id: tab.id,
    title: tab.title,
    url: tab.url,
    webSocketDebuggerUrl: tab.webSocketDebuggerUrl,
  };
}

export async function activateTab(cdpBaseUrl, targetId) {
  await fetchJson(`${cdpBaseUrl}/json/activate/${encodeURIComponent(targetId)}`);
  return { activated: targetId };
}

export async function closeTab(cdpBaseUrl, targetId) {
  await fetchJson(`${cdpBaseUrl}/json/close/${encodeURIComponent(targetId)}`);
  return { closed: targetId };
}

export async function withCdp(wsUrl, fn, timeoutMs = 20000) {
  if (!wsUrl) throw new Error("Missing target webSocketDebuggerUrl");
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();
    let settled = false;

    const cleanup = () => {
      for (const p of pending.values()) {
        clearTimeout(p.timer);
      }
      pending.clear();
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch {
        // ignore
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const send = (method, params = {}, cmdTimeoutMs = timeoutMs) =>
      new Promise((res, rej) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          rej(new Error(`CDP timeout (${cmdTimeoutMs}ms) on ${method}`));
        }, cmdTimeoutMs);
        pending.set(id, { res, rej, timer });
        ws.send(JSON.stringify({ id, method, params }));
      });

    const openTimer = setTimeout(() => {
      fail(new Error(`CDP WebSocket connect timeout (${timeoutMs}ms)`));
    }, timeoutMs);

    ws.addEventListener("open", async () => {
      clearTimeout(openTimer);
      try {
        const out = await fn(send);
        if (!settled) {
          settled = true;
          cleanup();
          resolve(out);
        }
      } catch (err) {
        fail(err);
      }
    });

    ws.addEventListener("message", (ev) => {
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.rej(
            new Error(
              `CDP error (${msg.error.code}): ${msg.error.message || JSON.stringify(msg.error)}`
            )
          );
        } else {
          entry.res(msg.result);
        }
      }
    });

    ws.addEventListener("error", (ev) => {
      clearTimeout(openTimer);
      fail(new Error(`CDP WebSocket error: ${ev.message || "connection failed"}`));
    });
  });
}

async function evalInPage(send, expression) {
  const res = await send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res.exceptionDetails) {
    const msg =
      res.exceptionDetails.exception?.description ||
      res.exceptionDetails.text ||
      "Evaluation exception";
    throw new Error(msg);
  }
  return res.result?.value;
}

export async function navigate(wsUrl, url, waitMs = 1500) {
  return withCdp(wsUrl, async (send) => {
    await send("Page.enable");
    const nav = await send("Page.navigate", { url });
    if (nav.errorText) {
      throw new Error(`Navigation failed: ${nav.errorText}`);
    }
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, Math.min(waitMs, 15000)));
    }
    const info = await evalInPage(
      send,
      `({ title: document.title, url: location.href, readyState: document.readyState })`
    );
    return info;
  });
}

export async function snapshot(wsUrl, maxElements = 80, maxTextChars = 4000) {
  return withCdp(wsUrl, async (send) => {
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
    return evalInPage(send, expr);
  });
}

export async function click(wsUrl, { selector, x, y }) {
  return withCdp(wsUrl, async (send) => {
    let cx = x;
    let cy = y;
    if (selector) {
      const box = await evalInPage(
        send,
        `(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return null;
          el.scrollIntoView({ block: 'center', inline: 'center' });
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2, tag: el.tagName.toLowerCase() };
        })()`
      );
      if (!box) throw new Error(`Selector not found: ${selector}`);
      cx = box.x;
      cy = box.y;
    }
    if (typeof cx !== "number" || typeof cy !== "number") {
      throw new Error("Provide either selector or numeric x and y");
    }
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx, y: cy });
    await send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: cx,
      y: cy,
      button: "left",
      clickCount: 1,
    });
    await send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: cx,
      y: cy,
      button: "left",
      clickCount: 1,
    });
    return { clicked: true, selector: selector || null, x: Math.round(cx), y: Math.round(cy) };
  });
}

const KEY_MAP = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
};

async function dispatchKey(send, keyName) {
  const def = KEY_MAP[keyName] || {
    key: keyName,
    code: keyName,
    keyCode: keyName.length === 1 ? keyName.charCodeAt(0) : 0,
    text: keyName.length === 1 ? keyName : undefined,
  };
  await send("Input.dispatchKeyEvent", {
    type: def.text ? "keyDown" : "rawKeyDown",
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.keyCode,
    nativeVirtualKeyCode: def.keyCode,
    text: def.text,
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.keyCode,
    nativeVirtualKeyCode: def.keyCode,
  });
}

export async function typeText(
  wsUrl,
  { selector, text, clear = true, pressEnter = false }
) {
  return withCdp(wsUrl, async (send) => {
    const ok = await evalInPage(
      send,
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
      })()`
    );
    if (!ok) throw new Error(`Selector not found: ${selector}`);
    if (text) {
      await send("Input.insertText", { text });
    }
    if (pressEnter) {
      await dispatchKey(send, "Enter");
    }
    return { typed: true, selector, length: text.length, pressEnter };
  });
}

export async function pressKey(wsUrl, key) {
  return withCdp(wsUrl, async (send) => {
    await dispatchKey(send, key);
    return { pressed: key };
  });
}

export async function waitFor(wsUrl, { selector, text, timeoutMs = 10000 }) {
  return withCdp(
    wsUrl,
    async (send) => {
      const deadline = Date.now() + Math.min(timeoutMs, 30000);
      while (Date.now() < deadline) {
        const found = await evalInPage(
          send,
          `(() => {
            const selOk = ${selector ? `Boolean(document.querySelector(${JSON.stringify(selector)}))` : "true"};
            const txtOk = ${text ? `(document.body?.innerText || '').includes(${JSON.stringify(text)})` : "true"};
            return selOk && txtOk;
          })()`
        );
        if (found) return { matched: true, selector: selector || null, text: text || null };
        await new Promise((r) => setTimeout(r, 250));
      }
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for ${selector || text}`
      );
    },
    Math.min(timeoutMs, 30000) + 5000
  );
}

export async function evaluate(wsUrl, expression) {
  return withCdp(wsUrl, async (send) => evalInPage(send, expression));
}

export async function screenshot(wsUrl, { fullPage = false, savePath } = {}) {
  return withCdp(wsUrl, async (send) => {
    await send("Page.enable");
    const params = { format: "png" };
    if (fullPage) {
      const metrics = await send("Page.getLayoutMetrics");
      const size = metrics.cssContentSize || metrics.contentSize;
      if (size) {
        params.clip = {
          x: 0,
          y: 0,
          width: Math.min(size.width, 4096),
          height: Math.min(size.height, 16000),
          scale: 1,
        };
        params.captureBeyondViewport = true;
      }
    }
    const { data } = await send("Page.captureScreenshot", params);
    if (savePath) {
      const abs = path.resolve(savePath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, Buffer.from(data, "base64"));
      return { saved: abs, bytes: Buffer.byteLength(data, "base64") };
    }
    return { base64: data, mimeType: "image/png" };
  });
}
