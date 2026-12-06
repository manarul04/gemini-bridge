// gemini-adapter.mjs — drives gemini.google.com in one persistent Edge profile
// and saves generated images. One Google login, reused by every door
// (MCP server, HTTP API, CLI). Fragile parts (DOM selectors) are listed in one
// place so a Google redesign only touches this file.

import { chromium } from "playwright-core";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_CONFIG = {
  edgePath: "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  url: "https://gemini.google.com/app",
  headless: true,
  viewport: { width: 1366, height: 900 },
  profileDir: "profile",
  imagesDir: "images",
  logsDir: "logs",
  navTimeoutMs: 60000,
  settleMs: 3500,
  genTimeoutMs: 120000,
  loginWaitMs: 600000,
};

// Prompt box, tried in order. Update here when Google changes the DOM.
const INPUT_SELECTORS = [
  'rich-textarea div[contenteditable="true"]',
  'div[contenteditable="true"][role="textbox"]',
  'div.ql-editor[contenteditable="true"]',
  'div[contenteditable="true"]',
  "textarea[aria-label]",
];

// Send button, tried when Enter does not submit.
const SEND_SELECTORS = [
  'button[aria-label*="Send" i]',
  'button[aria-label*="Kirim" i]',
  "send-button button",
  'button[mattooltip*="Send" i]',
];

// Cookie banners and first-run modals to clear before working.
const OVERLAY_SELECTORS = [
  'button:has-text("Accept all")',
  'button:has-text("Terima semua")',
  'button:has-text("I understand")',
  'button:has-text("Got it")',
  'button:has-text("Okay")',
  'button:has-text("Mulai")',
  'button[aria-label="Close"]',
  'button[aria-label="Tutup"]',
];

// Exact labels of a real sign-in call to action. Substring matching was too
// loose: a conversation titled "... uang masuk ..." matched "Masuk".
const SIGNIN_TEXTS = ["sign in", "masuk", "log in"];

function pad(n) {
  return String(n).padStart(2, "0");
}

function stamp() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function slug(text) {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "image"
  );
}

function extFromBytes(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50) return "png";
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return "jpg";
  if (
    buf.length > 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  )
    return "webp";
  return "png";
}

export class GeminiAdapter {
  constructor(config = {}) {
    this.cfg = { ...DEFAULT_CONFIG, ...config };
    for (const key of ["profileDir", "imagesDir", "logsDir"]) {
      if (!path.isAbsolute(this.cfg[key])) {
        this.cfg[key] = path.join(ROOT, this.cfg[key]);
      }
    }
    this.context = null;
    this.page = null;
    this.isHeadful = false;
    this._lastPrompt = "";
    this._probeReason = "";
  }

  log(...args) {
    process.stderr.write(
      `[gemini-adapter ${new Date().toISOString()}] ${args.join(" ")}\n`
    );
  }

  async launch({ headful } = {}) {
    const wantHeadful = headful ?? !this.cfg.headless;
    fs.mkdirSync(this.cfg.profileDir, { recursive: true });
    fs.mkdirSync(this.cfg.imagesDir, { recursive: true });
    fs.mkdirSync(this.cfg.logsDir, { recursive: true });
    if (!fs.existsSync(this.cfg.edgePath)) {
      throw new Error(
        `Edge not found at ${this.cfg.edgePath} (set edgePath in config.json)`
      );
    }
    let context;
    try {
      context = await chromium.launchPersistentContext(this.cfg.profileDir, {
        executablePath: this.cfg.edgePath,
        headless: !wantHeadful,
        viewport: this.cfg.viewport,
        ignoreHTTPSErrors: true,
        args: [
          "--disable-blink-features=AutomationControlled",
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-session-crashed-bubble",
        ],
      });
    } catch (err) {
      const msg = String((err && err.message) || err);
      if (
        /in use|SingletonLock|ProcessSingleton|exitCode=21|exit code=21/i.test(msg)
      ) {
        throw new Error(
          "PROFILE_LOCKED: another bridge instance is already running with this profile. Stop it or use the running service."
        );
      }
      throw err;
    }
    this.context = context;
    this.isHeadful = wantHeadful;
    this.page = context.pages()[0] ?? (await context.newPage());
    return this.page;
  }

  // The profile dir admits one browser at a time; wait briefly for the other
  // process to finish its job instead of failing on the first lock.
  async launchWithRetry({ headful, waitMs = 45000 } = {}) {
    const deadline = Date.now() + waitMs;
    for (;;) {
      try {
        return await this.launch({ headful });
      } catch (err) {
        const msg = String((err && err.message) || err);
        if (!/PROFILE_LOCKED/.test(msg) || Date.now() >= deadline) throw err;
        await new Promise((resolve) => setTimeout(resolve, 2500));
      }
    }
  }

  // True while the underlying browser is still alive. A closed window (or a
  // crashed browser) leaves this.context set but dead; health and ensurePage
  // must notice instead of handing out a dead page.
  browserAlive() {
    try {
      const browser = this.context && this.context.browser();
      return !!browser && browser.isConnected();
    } catch {
      return false;
    }
  }

  async ensurePage() {
    if (this.page && !this.page.isClosed()) return this.page;
    if (!this.context || !this.browserAlive()) {
      this.context = null;
      this.page = null;
      this.isHeadful = false;
      await this.launchWithRetry();
    }
    this.page = this.context.pages()[0] ?? (await this.context.newPage());
    return this.page;
  }

  async gotoApp(page) {
    await page.goto(this.cfg.url, {
      waitUntil: "domcontentloaded",
      timeout: this.cfg.navTimeoutMs,
    });
    await page.waitForTimeout(this.cfg.settleMs);
  }

  async dismissOverlays(page) {
    for (const sel of OVERLAY_SELECTORS) {
      for (let i = 0; i < 2; i++) {
        const loc = page.locator(sel).first();
        if (await loc.isVisible().catch(() => false)) {
          await loc.click().catch(() => {});
          await page.waitForTimeout(400);
        }
      }
    }
  }

  async findInput(page, timeoutMs = 20000) {
    try {
      await page.waitForSelector(INPUT_SELECTORS.join(", "), {
        timeout: timeoutMs,
        state: "visible",
      });
    } catch {
      return null;
    }
    for (const sel of INPUT_SELECTORS) {
      const loc = page.locator(sel).first();
      if (await loc.isVisible().catch(() => false)) {
        return { selector: sel, locator: loc };
      }
    }
    return null;
  }

  // "in" = signed in and app ready; "signin" = login wall; "unknown" = loading or other.
  // The sign-in check comes first: the prompt box exists even when signed out,
  // but creating images needs the account. _probeReason records why, for /probe.
  async probeLogin(page) {
    const url = page.url();
    if (/accounts\.google\.com|account\.google\.com/.test(url)) {
      this._probeReason = `url redirected to ${url}`;
      return "signin";
    }
    await this.dismissOverlays(page);
    const hit = await page
      .$$eval("a, button", (els, texts) => {
        const visible = els.filter(
          (e) => e.getClientRects().length > 0 && e.offsetParent !== null
        );
        for (const e of visible) {
          const t = (e.innerText || "").trim().toLowerCase();
          if (texts.includes(t)) return t;
        }
        return "";
      }, SIGNIN_TEXTS)
      .catch(() => "");
    if (hit) {
      this._probeReason = `visible sign-in button "${hit}"`;
      return "signin";
    }
    if (await this.findInput(page, 8000)) {
      this._probeReason = "prompt box visible";
      return "in";
    }
    this._probeReason = `no prompt box (url ${url})`;
    return "unknown";
  }

  async ensureLoggedIn(page, { waitMs = 25000 } = {}) {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const state = await this.probeLogin(page);
      if (state === "in") return true;
      if (state === "unknown") await this.gotoApp(page);
      else await page.waitForTimeout(2500);
    }
    return false;
  }

  async existingImageSrcs(page) {
    return page.$$eval("img", (els) =>
      els.map((e) => e.currentSrc || e.src || "").filter(Boolean)
    );
  }

  async waitForImage(page, beforeSrcs, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const imgs = await page.$$eval("img", (els) =>
        els.map((e) => ({
          src: e.currentSrc || e.src || "",
          w: e.naturalWidth,
          h: e.naturalHeight,
        }))
      );
      const fresh = imgs.find(
        (i) =>
          i.src &&
          !beforeSrcs.includes(i.src) &&
          i.w >= 200 &&
          i.h >= 200
      );
      if (fresh) return fresh;
      await page.waitForTimeout(2000);
    }
    return null;
  }

  async lastResponseText(page) {
    return page
      .evaluate(() => {
        const sels = [
          "message-content",
          "model-response",
          "[class*='response-container']",
          ".conversation-content",
          "[class*='markdown']",
        ];
        for (const sel of sels) {
          const nodes = document.querySelectorAll(sel);
          if (nodes.length) {
            const last = nodes[nodes.length - 1];
            const t = (last.innerText || "").trim();
            if (t) return t.slice(-500);
          }
        }
        return (document.body.innerText || "").slice(-500);
      })
      .catch(() => "");
  }

  async saveImage(page, src, { filename, outDir } = {}) {
    this.log("image src:", String(src).slice(0, 140));
    let buf = null;
    try {
      const dataB64 = await page.evaluate(async (url) => {
        const res = await fetch(url, { credentials: "include" });
        if (!res.ok) throw new Error("fetch " + res.status);
        const buf = new Uint8Array(await res.arrayBuffer());
        let bin = "";
        const chunk = 0x8000;
        for (let i = 0; i < buf.length; i += chunk) {
          bin += String.fromCharCode.apply(null, buf.subarray(i, i + chunk));
        }
        return btoa(bin);
      }, src);
      buf = Buffer.from(dataB64, "base64");
    } catch {
      /* in-page fetch blocked or blob gone; fall through */
    }
    if ((!buf || !buf.length) && /^https?:/i.test(src)) {
      // Node-side fetch: works for CDN urls that deny in-page CORS.
      const res = await fetch(src).catch(() => null);
      if (res && res.ok) buf = Buffer.from(await res.arrayBuffer());
    }
    if ((!buf || !buf.length) && /^blob:/i.test(src)) {
      // Gemini serves images as blob: urls the page fetch refuses; the rendered
      // <img> still holds the decoded bitmap, so copy it through a canvas.
      const dataUrl = await page
        .evaluate((url) => {
          const img = Array.from(document.images).find(
            (i) => i.currentSrc === url || i.src === url
          );
          if (!img || !img.naturalWidth) return "";
          const c = document.createElement("canvas");
          c.width = img.naturalWidth;
          c.height = img.naturalHeight;
          c.getContext("2d").drawImage(img, 0, 0);
          try {
            return c.toDataURL("image/png");
          } catch {
            return "";
          }
        }, src)
        .catch(() => "");
      if (dataUrl && dataUrl.includes(","))
        buf = Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
    }
    if (!buf || !buf.length)
      throw new Error(
        `EMPTY_IMAGE: could not read bytes for ${String(src).slice(0, 80)}.`
      );
    const dir = outDir || this.cfg.imagesDir;
    fs.mkdirSync(dir, { recursive: true });
    const wanted = filename || `${stamp()}_${slug(this._lastPrompt)}.${extFromBytes(buf)}`;
    const out = path.join(dir, path.basename(wanted).replace(/[^\w.\-]+/g, "_"));
    fs.writeFileSync(out, buf);
    return out;
  }

  async failShot(page, tag) {
    try {
      const p = path.join(this.cfg.logsDir, `fail-${stamp()}-${tag}.png`);
      await page.screenshot({ path: p });
      this.log("screenshot", p);
    } catch {
      /* diagnostics only */
    }
  }

  // The core: open Gemini, type the prompt, wait for the image, save it.
  async generate(prompt, { aspect, filename, outDir } = {}) {
    this._lastPrompt = prompt;
    const page = await this.ensurePage();
    await this.gotoApp(page);
    const ok = await this.ensureLoggedIn(page);
    if (!ok) {
      await this.failShot(page, "need-login");
      throw new Error(
        "NEED_LOGIN: run `node bridge.mjs login` once; a window will open for the Google sign-in."
      );
    }
    await this.dismissOverlays(page);
    const input = await this.findInput(page);
    if (!input) {
      await this.failShot(page, "no-input");
      throw new Error(
        "NO_INPUT: the Gemini page shows no prompt box (DOM changed?). Screenshot in logs/."
      );
    }
    const full = aspect ? `${prompt} (aspect ratio ${aspect})` : prompt;
    await input.locator.click();
    await page.waitForTimeout(300);
    await page.keyboard.insertText(full);
    await page.waitForTimeout(300);
    // Verify the text landed; fall back to typing key by key.
    const typed = await page
      .evaluate((sel) => {
        const el = document.querySelector(sel);
        return el ? el.innerText || el.textContent || "" : "";
      }, input.selector)
      .catch(() => "");
    if (!typed.includes(full.slice(0, 20))) {
      await page.keyboard.type(full, { delay: 8 });
    }
    const before = await this.existingImageSrcs(page);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(4000);
    // If Enter did not submit, try the send button.
    const editorText = await page
      .evaluate((sel) => {
        const el = document.querySelector(sel);
        return el ? (el.innerText || "").trim() : "";
      }, input.selector)
      .catch(() => "");
    if (editorText.length > 5) {
      for (const sel of SEND_SELECTORS) {
        const btn = page.locator(sel).first();
        if (await btn.isVisible().catch(() => false)) {
          await btn.click().catch(() => {});
          break;
        }
      }
    }
    const img = await this.waitForImage(page, before, this.cfg.genTimeoutMs);
    if (!img) {
      const txt = await this.lastResponseText(page);
      await this.failShot(page, "no-image");
      throw new Error(
        `NO_IMAGE: no generated image appeared in time. Last response said: ${txt || "(nothing)"}`
      );
    }
    const out = await this.saveImage(page, img.src, { filename, outDir });
    this.log("saved", out);
    return out;
  }

  // Opens a visible window so the user can sign in to Google once.
  async login({ waitMs } = {}) {
    const wait = waitMs ?? this.cfg.loginWaitMs;
    if (this.context) await this.close();
    await this.launchWithRetry({ headful: true });
    const page = await this.ensurePage();
    await this.gotoApp(page);
    const deadline = Date.now() + wait;
    while (Date.now() < deadline) {
      const state = await this.probeLogin(page);
      if (state === "in") return true;
      await page.waitForTimeout(3000);
    }
    return false;
  }

  async close() {
    try {
      if (this.context) await this.context.close();
    } catch {
      /* already gone */
    }
    this.context = null;
    this.page = null;
    this.isHeadful = false;
  }
}