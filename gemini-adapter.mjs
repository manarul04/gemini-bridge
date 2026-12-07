// gemini-adapter.mjs — drives gemini.google.com in one persistent browser
// profile (Chrome, Edge or Brave — follows the OS default browser unless
// config.json/BRIDGE_BROWSER_PATH names one) and saves generated images.
// One Google login, reused by every door (MCP server, HTTP API, CLI).
// Fragile parts (DOM selectors) are listed in one place so a Google
// redesign only touches this file.

import { chromium } from "playwright-core";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const ROOT = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_CONFIG = {
  // Optional override. Empty = follow the OS default browser, else a known
  // Chromium install (Chrome > Edge > Brave). Key kept as edgePath for
  // compatibility; browserPath also works.
  edgePath: "",
  browserPath: "",
  url: "https://gemini.google.com/app",
  headless: true,
  viewport: { width: 1366, height: 900 },
  profileDir: "profile",
  imagesDir: "images",
  videosDir: "videos",
  logsDir: "logs",
  logMaxAgeDays: 7,
  navTimeoutMs: 60000,
  settleMs: 3500,
  genTimeoutMs: 180000,
  videoTimeoutMs: 600000,
  loginWaitMs: 600000,
  browserIdleMs: 180000,
  temporaryChat: true,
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
  'button[aria-label*="Submit" i]',
  "button.send-button",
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

// Optional temporary chat button so image jobs do not clutter the sidebar.
const TEMP_CHAT_ACTIVE_SELECTORS = [
  'button[aria-label*="Nonaktifkan percakapan sementara" i]',
  'button[aria-label*="Turn off temporary chat" i]',
  'button[aria-label*="Disable temporary chat" i]',
  'button[aria-label*="Exit temporary chat" i]',
  'button[aria-label*="Temporary chat" i][aria-pressed="true"]',
  'button[aria-label*="Percakapan sementara" i][aria-pressed="true"]',
];

const TEMP_CHAT_SELECTORS = [
  'button[aria-label*="Aktifkan percakapan sementara" i]',
  'button[aria-label*="Turn on temporary chat" i]',
  'button[aria-label*="Temporary chat" i]',
  'a[aria-label*="Temporary chat" i]',
  'button[aria-label*="Percakapan sementara" i]',
  'a[aria-label*="Percakapan sementara" i]',
  'button[aria-label*="Obrolan sementara" i]',
  'button[aria-label*="Chat sementara" i]',
  'button:has-text("Temporary chat")',
  'button:has-text("Percakapan sementara")',
  'button:has-text("Obrolan sementara")',
];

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

// ---------------------------------------------------------------- browser
//
// playwright-core drives the Chromium engine, so only Chromium-based
// browsers qualify; Firefox/WebKit would need their own binaries.
// Order: explicit config/env > OS default browser > known install paths.

const BROWSER_CANDIDATES = {
  win32: [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    process.env.LOCALAPPDATA + "/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe",
    "C:/Program Files (x86)/BraveSoftware/Brave-Browser/Application/brave.exe",
  ],
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  ],
};
const LINUX_BROWSERS = [
  "google-chrome",
  "google-chrome-stable",
  "microsoft-edge",
  "microsoft-edge-stable",
  "brave-browser",
  "chromium-browser",
  "chromium",
];

function isChromiumExe(p) {
  return /(chrome|msedge|edge|brave|chromium|vivaldi|opera)(\.exe)?$/i.test(
    path.basename(p)
  );
}

function firstExisting(list) {
  for (const p of list) if (p && fs.existsSync(p)) return p;
  return "";
}

function regQuery(key, value) {
  try {
    const out = execFileSync("reg", ["query", key, "/v", value], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const m = out.match(new RegExp(value + "\\s+REG_SZ\\s+(\\S.*)$", "m"));
    return m ? m[1].trim() : "";
  } catch {
    return "";
  }
}

// Windows: ask the shell which browser opens http links, then resolve its
// ProgId to an executable.
function windowsDefaultBrowser() {
  const keys = [
    "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice",
    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.html\\UserChoice",
  ];
  for (const key of keys) {
    const progId = regQuery(key, "ProgId");
    if (!progId) continue;
    try {
      const out = execFileSync(
        "reg",
        ["query", "HKCR\\" + progId + "\\shell\\open\\command"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
      );
      const m = out.match(/REG_SZ\s+"?([^"]+?\.exe)"?/i);
      if (m && fs.existsSync(m[1]) && isChromiumExe(m[1])) return m[1];
    } catch {
      /* ProgId without a known open command */
    }
    const p = progId.toLowerCase();
    const mapped = p.includes("chrome")
      ? firstExisting(BROWSER_CANDIDATES.win32.slice(0, 3))
      : p.includes("edge")
        ? firstExisting(BROWSER_CANDIDATES.win32.slice(3, 5))
        : p.includes("brave")
          ? firstExisting(BROWSER_CANDIDATES.win32.slice(5))
          : "";
    if (mapped) return mapped;
  }
  return "";
}

function detectBrowser() {
  if (process.platform === "win32") {
    const def = windowsDefaultBrowser();
    if (def) return { path: def, source: "OS default browser" };
    const known = firstExisting(BROWSER_CANDIDATES.win32);
    if (known) return { path: known, source: "known install path" };
    return null;
  }
  if (process.platform === "darwin") {
    const known = firstExisting(BROWSER_CANDIDATES.darwin);
    return known ? { path: known, source: "known install path" } : null;
  }
  for (const name of LINUX_BROWSERS) {
    try {
      const p = execFileSync("which", [name], { encoding: "utf8" }).trim();
      if (p) return { path: p, source: "known install path" };
    } catch {
      /* not installed */
    }
  }
  return null;
}

// "Gemini berkata" / "You said" are speaker labels, not reply content.
export function stripSpeakerLabels(text) {
  const re = /^(gemini\s+(berkata|said)|you\s+said|anda\s+berkata)\b[:\s]*/i;
  let s = (text || "").trim();
  while (re.test(s)) s = s.replace(re, "").trim();
  return s;
}

// Magenta chroma-key prompt suffix so the generated PNG can be cut out locally.
export function buildImagePrompt(prompt, { aspect, transparent } = {}) {
  let full = String(prompt || "").trim();
  if (transparent && !/#ff00ff|magenta/i.test(full)) {
    full +=
      ", isolated on a solid flat pure magenta (#FF00FF) chroma-key background, uniform unlit #FF00FF backdrop, no gradients, no drop shadows on background, no checkerboard, crisp clean subject edges";
  }
  if (aspect) full += ` (aspect ratio ${aspect})`;
  return full;
}

// Removes a magenta backdrop in-place from RGBA pixels. Runs in Node only; the
// page is used purely for decode/encode (no eval under the site's CSP).
export function chromaKeyMagentaRgba(data, width, height) {
  const w = width | 0;
  const h = height | 0;
  const removed = new Uint8Array(w * h);
  const isMagenta = (i) => {
    const o = i * 4;
    if (data[o + 3] <= 0) return false;
    const r = data[o];
    const g = data[o + 1];
    const b = data[o + 2];
    const chroma = Math.min(r, b) - g;
    return chroma >= 36 && Math.abs(r - b) <= Math.max(55, chroma * 0.75);
  };

  // Border-seeded BFS: only background connected to the frame is removed.
  const queue = new Int32Array(w * h);
  let head = 0;
  let tail = 0;
  const seed = (x, y) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const i = y * w + x;
    if (removed[i] || !isMagenta(i)) return;
    removed[i] = 1;
    queue[tail++] = i;
  };
  for (let x = 0; x < w; x++) {
    seed(x, 0);
    seed(x, h - 1);
  }
  for (let y = 0; y < h; y++) {
    seed(0, y);
    seed(w - 1, y);
  }
  while (head < tail) {
    const i = queue[head++];
    const x = i % w;
    const y = (i - x) / w;
    seed(x - 1, y);
    seed(x + 1, y);
    seed(x, y - 1);
    seed(x, y + 1);
  }

  // Enclosed pure-magenta holes (surrounded by the subject).
  for (let i = 0; i < w * h; i++) {
    if (removed[i]) continue;
    const o = i * 4;
    if (data[o + 3] <= 0) continue;
    const chroma = Math.min(data[o], data[o + 2]) - data[o + 1];
    if (chroma >= 110 && Math.abs(data[o] - data[o + 2]) <= 45) removed[i] = 1;
  }

  // Zero the removed pixels, then despill magenta fringes on survivors.
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const o = i * 4;
      if (removed[i]) {
        data[o] = 0;
        data[o + 1] = 0;
        data[o + 2] = 0;
        data[o + 3] = 0;
        continue;
      }
      const a0 = data[o + 3];
      if (a0 <= 0) continue;
      let near = false;
      let near1 = false;
      for (let dy = -2; dy <= 2; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -2; dx <= 2; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          if (!removed[ny * w + nx]) continue;
          near = true;
          if (dx >= -1 && dx <= 1 && dy >= -1 && dy <= 1) near1 = true;
        }
      }
      if (!near) continue;
      const r = data[o];
      const b = data[o + 2];
      const chroma = Math.min(r, b) - data[o + 1];
      // High threshold keeps muted subject purples ([90,60,110] -> chroma 30)
      // intact; only a real magenta fringe ([180,50,180] -> chroma 130) spills.
      if (chroma > 35 && Math.abs(r - b) <= Math.max(45, chroma * 0.65)) {
        const sub = Math.round(chroma * 0.9);
        data[o] = Math.max(0, r - sub);
        data[o + 2] = Math.max(0, b - sub);
      }
      if (near1 && chroma > 40 && r + b > data[o + 1] * 2.4) {
        data[o + 3] = Math.round(a0 * Math.max(0, 1 - (chroma - 40) / 90));
      }
    }
  }
  return data;
}

export class GeminiAdapter {
  constructor(config = {}) {
    this.cfg = { ...DEFAULT_CONFIG, ...config };
    for (const key of ["profileDir", "imagesDir", "videosDir", "logsDir"]) {
      if (!path.isAbsolute(this.cfg[key])) {
        this.cfg[key] = path.join(ROOT, this.cfg[key]);
      }
    }
    this.context = null;
    this.page = null;
    this.isHeadful = false;
    this._lastPrompt = "";
    this._probeReason = "";
    this._inSession = false;
  }

  log(...args) {
    process.stderr.write(
      `[gemini-adapter ${new Date().toISOString()}] ${args.join(" ")}\n`
    );
  }

  resolveBrowser() {
    const explicit =
      process.env.BRIDGE_BROWSER_PATH || this.cfg.browserPath || this.cfg.edgePath;
    if (explicit) {
      if (fs.existsSync(explicit)) return { path: explicit, source: "config" };
      this.log(`configured browser not found: ${explicit} — detecting instead`);
    }
    const found = detectBrowser();
    if (!found) {
      throw new Error(
        "No Chromium-based browser found (Chrome, Edge or Brave). " +
          "Set edgePath/browserPath in config.json or BRIDGE_BROWSER_PATH."
      );
    }
    this.log(`browser: ${found.path} (${found.source})`);
    return found;
  }

  async launch({ headful } = {}) {
    const wantHeadful = headful ?? !this.cfg.headless;
    fs.mkdirSync(this.cfg.profileDir, { recursive: true });
    fs.mkdirSync(this.cfg.imagesDir, { recursive: true });
    fs.mkdirSync(this.cfg.videosDir, { recursive: true });
    fs.mkdirSync(this.cfg.logsDir, { recursive: true });
    this.cleanupOldLogs();
    const browser = this.resolveBrowser();
    let context;
    try {
      context = await chromium.launchPersistentContext(this.cfg.profileDir, {
        executablePath: browser.path,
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
    // Proceed as soon as the prompt box renders instead of sleeping the full settleMs.
    await page
      .waitForSelector(INPUT_SELECTORS.join(", "), {
        timeout: this.cfg.settleMs,
        state: "visible",
      })
      .catch(() => {});
    await page.waitForTimeout(250);
  }

  async dismissOverlays(page) {
    for (const sel of OVERLAY_SELECTORS) {
      for (let i = 0; i < 2; i++) {
        const loc = page.locator(sel).first();
        if (await loc.isVisible().catch(() => false)) {
          await loc.click().catch(() => {});
          await page.waitForTimeout(200);
        }
      }
    }
  }

  async enterTemporaryChat(page) {
    if (!this.cfg.temporaryChat) return false;
    for (const sel of TEMP_CHAT_ACTIVE_SELECTORS) {
      const btn = page.locator(sel).first();
      if (await btn.isVisible().catch(() => false)) {
        return true;
      }
    }
    for (const sel of TEMP_CHAT_SELECTORS) {
      const btn = page.locator(sel).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click().catch(() => {});
        await page.waitForTimeout(350);
        return true;
      }
    }
    return false;
  }

  async exitTemporaryChat(page) {
    for (const sel of TEMP_CHAT_ACTIVE_SELECTORS) {
      const btn = page.locator(sel).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click().catch(() => {});
        await page.waitForTimeout(350);
        return true;
      }
    }
    return false;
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
    // locator(...).evaluateAll pierces open shadow roots (generated-image cards).
    return page
      .locator("img")
      .evaluateAll((els) =>
        els.map((e) => e.currentSrc || e.src || "").filter(Boolean)
      )
      .catch(() => []);
  }

  async isGenerating(page) {
    const stopSel = [
      'button[aria-label*="Stop" i]',
      'button[aria-label*="Hentikan" i]',
      'button[aria-label*="Batal" i]',
      '[aria-busy="true"]',
    ].join(", ");
    return page
      .locator(stopSel)
      .evaluateAll((els) =>
        els.some((e) => e.getClientRects().length > 0 && e.offsetParent !== null)
      )
      .catch(() => false);
  }

  async waitForImage(
    page,
    beforeSrcs,
    timeoutMs,
    { beforeText = "", beforeGenCount } = {}
  ) {
    const start = Date.now();
    const deadline = start + timeoutMs;
    const baseGenCount =
      beforeGenCount === undefined
        ? await page.locator("generated-image").count().catch(() => 0)
        : beforeGenCount;
    const cleanBeforeText = stripSpeakerLabels(beforeText);
    let lastText = "";
    let stableTicks = 0;
    while (Date.now() < deadline) {
      const imgs = await page
        .locator("img")
        .evaluateAll((els) =>
          els.map((e) => ({
            src: e.currentSrc || e.src || "",
            w: e.naturalWidth,
            h: e.naturalHeight,
            complete: Boolean(e.complete),
          }))
        )
        .catch(() => []);
      const fresh = imgs.find(
        (i) =>
          i.src &&
          !beforeSrcs.includes(i.src) &&
          i.w >= 200 &&
          i.h >= 200
      );
      if (fresh) return fresh;

      // Fail-fast: if Gemini finished replying with text only, don't wait the full timeout.
      if (Date.now() - start >= 6000) {
        const busy = await this.isGenerating(page);
        if (!busy) {
          // A fresh image still decoding (or a generated-image card just appearing) means
          // "Gemini berkata" is a speaker label, not a refusal.
          const loadingImg = imgs.some(
            (i) =>
              i.src &&
              !beforeSrcs.includes(i.src) &&
              !/^data:image\/svg/i.test(i.src) &&
              (!i.complete || i.w === 0)
          );
          const hasGenerated =
            loadingImg ||
            (await page.locator("generated-image").count().catch(() => 0)) >
              baseGenCount ||
            (await page
              .evaluate(() => {
                const nodes = document.querySelectorAll("model-response");
                const last = nodes[nodes.length - 1];
                return Boolean(last && last.querySelector("generated-image"));
              })
              .catch(() => false));
          if (hasGenerated) {
            stableTicks = 0;
          } else {
            const txt = await this.lastResponseText(page);
            const cleanTxt = stripSpeakerLabels(txt);
            if (cleanTxt && cleanTxt !== cleanBeforeText) {
              if (cleanTxt === lastText) stableTicks += 1;
              else {
                lastText = cleanTxt;
                stableTicks = 1;
              }
              if (stableTicks >= 5) return { failedText: txt };
            }
          }
        } else {
          stableTicks = 0;
        }
      }

      await page.waitForTimeout(500);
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

  // Runs the chroma-key on a buffer in three steps: decode in page, process in
  // Node, repaint in page. No eval inside the page (gemini.google.com CSP
  // blocks it), and chromaKeyMagentaRgba stays a single source of truth.
  async clearMagentaBuffer(page, buf) {
    const b64 = buf.toString("base64");
    const ext = extFromBytes(buf);
    const mime = `image/${ext === "jpg" ? "jpeg" : ext}`;
    // Step A: decode via <canvas> and hand back the raw RGBA bytes as base64.
    const raw = await page.evaluate(
      async ({ b64, mime }) => {
        const img = new Image();
        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = () => reject(new Error("image decode failed"));
          img.src = `data:${mime};base64,${b64}`;
        });
        const w = img.naturalWidth;
        const h = img.naturalHeight;
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0);
        const data = ctx.getImageData(0, 0, w, h).data;
        let bin = "";
        const chunk = 0x8000;
        for (let i = 0; i < data.length; i += chunk) {
          bin += String.fromCharCode.apply(null, data.subarray(i, i + chunk));
        }
        return { w, h, rgbaB64: btoa(bin) };
      },
      { b64, mime }
    );
    // Step B: run the chroma-key here in Node, then re-encode. Buffer is
    // stack-safe at any length, so no manual chunking is needed.
    const { w, h } = raw;
    const rgba = new Uint8ClampedArray(Buffer.from(raw.rgbaB64, "base64"));
    chromaKeyMagentaRgba(rgba, w, h);
    const rgbaB64 = Buffer.from(
      rgba.buffer,
      rgba.byteOffset,
      rgba.byteLength
    ).toString("base64");
    // Step C: paint the processed pixels back and export a PNG.
    const out = await page.evaluate(
      async ({ w, h, rgbaB64 }) => {
        const bin = atob(rgbaB64);
        const arr = new Uint8ClampedArray(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        ctx.putImageData(new ImageData(arr, w, h), 0, 0);
        const url = canvas.toDataURL("image/png");
        return url.slice(url.indexOf(",") + 1);
      },
      { w, h, rgbaB64 }
    );
    return Buffer.from(out, "base64");
  }

  async saveImage(page, src, { filename, outDir, transparent } = {}) {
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
    if (transparent) {
      buf = await this.clearMagentaBuffer(page, buf);
      // PNG bytes must never land under a .jpg/.jpeg/.webp name.
      if (filename) filename = filename.replace(/\.(jpe?g|webp)$/i, ".png");
    }
    const dir = outDir || this.cfg.imagesDir;
    const out = this.resolveOutputPath(
      dir,
      filename,
      `${stamp()}_${slug(this._lastPrompt)}.${extFromBytes(buf)}`
    );
    fs.writeFileSync(out, buf);
    return out;
  }

  resolveOutputPath(defaultDir, filename, fallbackName) {
    if (filename && (path.isAbsolute(filename) || /[\\/]/.test(filename))) {
      const resolved = path.resolve(filename);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      return resolved;
    }
    fs.mkdirSync(defaultDir, { recursive: true });
    const name = filename || fallbackName;
    return path.join(defaultDir, path.basename(name).replace(/[^\w.\-]+/g, "_"));
  }

  cleanupOldLogs() {
    const days = Number(this.cfg.logMaxAgeDays);
    if (!days || days <= 0) return;
    const cutoff = Date.now() - days * 86400 * 1000;
    try {
      for (const name of fs.readdirSync(this.cfg.logsDir)) {
        if (!/^fail-.*\.png$/i.test(name)) continue;
        const full = path.join(this.cfg.logsDir, name);
        const st = fs.statSync(full);
        if (st.mtimeMs < cutoff) {
          fs.rmSync(full, { force: true });
        }
      }
    } catch {
      /* cleanup is best-effort */
    }
  }

  async selectModel(page, modelName) {
    const target = String(modelName || "").trim();
    if (!target) return false;
    const btn = page
      .locator(
        '[data-test-id="bard-mode-menu-button"], button[aria-label*="pemilih mode" i], button[aria-label*="mode picker" i], button[aria-label*="model" i]'
      )
      .first();
    if (!(await btn.isVisible().catch(() => false))) return false;
    const current = ((await btn.innerText().catch(() => "")) || "").toLowerCase();
    if (current.includes(target.toLowerCase())) return true;
    await btn.click().catch(() => {});
    await page.waitForTimeout(350);
    const clicked = await page
      .evaluate((needle) => {
        const q = needle.toLowerCase();
        const items = [
          ...document.querySelectorAll(
            '[role="menuitemradio"], [role="menuitem"], [role="option"], mat-option'
          ),
        ].filter((e) => e.offsetParent !== null);
        const hit = items.find((e) =>
          (e.innerText || "").toLowerCase().includes(q)
        );
        if (hit) {
          hit.click();
          return true;
        }
        return false;
      }, target)
      .catch(() => false);
    if (!clicked) {
      await page.keyboard.press("Escape").catch(() => {});
      this.log(`model "${target}" not found in menu; keeping current`);
      return false;
    }
    await page.waitForTimeout(350);
    this.log(`model selected: ${target}`);
    return true;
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

  // Upload reference image(s) to Gemini's prompt box before submitting.
  async attachImages(page, images) {
    const list = (Array.isArray(images) ? images : [images])
      .map((p) => String(p || "").trim())
      .filter(Boolean);
    if (list.length === 0) return;

    const resolved = list.map((p) => path.resolve(p));
    for (const p of resolved) {
      if (!fs.existsSync(p)) {
        throw new Error(`REF_NOT_FOUND: reference image does not exist: ${p}`);
      }
    }

    const waitPreview = async () => {
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) {
        const hasPreview = await page
          .evaluate(() => {
            return Boolean(
              document.querySelector(
                'uploader-file-preview, .file-preview, [data-test-id*="image-preview" i], img[src^="blob:"][alt*="preview" i], .input-area img[src^="blob:"], .input-area-container img'
              )
            );
          })
          .catch(() => false);
        if (hasPreview) return true;
        await page.waitForTimeout(350);
      }
      return false;
    };

    // 1. Direct hidden <input type="file"> if already in DOM.
    const fileInput = page.locator('input[type="file"]').first();
    if ((await fileInput.count().catch(() => 0)) > 0) {
      await fileInput.setInputFiles(resolved);
      if (await waitPreview()) {
        this.log("attached via input[type=file]", resolved.length);
        return;
      }
    }

    // 2. Click the "+" / upload button and catch filechooser (directly or via menu item).
    const uploadBtnSelectors = [
      'button[aria-label*="Upload" i]',
      'button[aria-label*="Add files" i]',
      'button[aria-label*="Add image" i]',
      'button[aria-label*="Unggah" i]',
      'button[aria-label*="Tambah file" i]',
      'button[aria-label*="Open upload" i]',
      'button.upload-card-button',
      'uploader button',
    ];
    for (const sel of uploadBtnSelectors) {
      const btn = page.locator(sel).first();
      if (!(await btn.isVisible().catch(() => false))) continue;
      const chooserPromise = page.waitForEvent("filechooser", { timeout: 2500 }).catch(() => null);
      await btn.click().catch(() => {});
      let chooser = await chooserPromise;
      if (!chooser) {
        const menuSelectors = [
          '[role="menuitem"]:has-text("Upload")',
          '[role="menuitem"]:has-text("Unggah")',
          'button:has-text("Upload files")',
          'button:has-text("Upload image")',
          'button:has-text("Unggah file")',
        ];
        for (const ms of menuSelectors) {
          const item = page.locator(ms).first();
          if (await item.isVisible().catch(() => false)) {
            const c2 = page.waitForEvent("filechooser", { timeout: 3000 }).catch(() => null);
            await item.click().catch(() => {});
            chooser = await c2;
            if (chooser) break;
          }
        }
      }
      if (chooser) {
        await chooser.setFiles(resolved);
        await waitPreview();
        this.log("attached via filechooser", resolved.length);
        return;
      }
      // Some UIs inject input[type=file] only after clicking the upload button.
      if ((await fileInput.count().catch(() => 0)) > 0) {
        await fileInput.setInputFiles(resolved);
        await waitPreview();
        this.log("attached via post-click input[type=file]", resolved.length);
        return;
      }
    }

    throw new Error("UPLOAD_FAILED: could not find Gemini file upload control for reference image.");
  }

  async preparePromptPage(page, { model, keepSession, images, temporaryChat } = {}) {
    const useTempChat =
      temporaryChat !== undefined ? Boolean(temporaryChat) : Boolean(this.cfg.temporaryChat);
    const canReuse =
      Boolean(keepSession) &&
      this._inSession &&
      this._sessionTempChat === useTempChat &&
      /gemini\.google\.com/i.test(page.url()) &&
      (await this.findInput(page, 2500));

    if (!canReuse) {
      await this.gotoApp(page);
      const ok = await this.ensureLoggedIn(page);
      if (!ok) {
        await this.failShot(page, "need-login");
        throw new Error(
          "NEED_LOGIN: run `node bridge.mjs login` once; a window will open for the Google sign-in."
        );
      }
      await this.dismissOverlays(page);
      if (useTempChat) {
        await this.enterTemporaryChat(page);
      } else {
        await this.exitTemporaryChat(page);
      }
    }

    this._inSession = Boolean(keepSession);
    this._sessionTempChat = Boolean(keepSession) ? useTempChat : null;
    if (model) await this.selectModel(page, model);
    if (images && images.length > 0) {
      await this.attachImages(page, images);
    }
    const input = await this.findInput(page);
    if (!input) {
      await this.failShot(page, "no-input");
      throw new Error(
        "NO_INPUT: the Gemini page shows no prompt box (DOM changed?). Screenshot in logs/."
      );
    }
    return input;
  }

  async submitPrompt(page, input, full) {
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
    await page.keyboard.press("Enter");
    await page.waitForTimeout(700);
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
          await page.waitForTimeout(300);
          break;
        }
      }
    }
  }

  async existingVideoSrcs(page) {
    // locator(...).evaluateAll pierces open shadow roots (video cards).
    return page
      .locator("video")
      .evaluateAll((els) =>
        els.map((e) => e.currentSrc || e.src || "").filter(Boolean)
      )
      .catch(() => []);
  }

  async waitForVideo(page, beforeSrcs, timeoutMs, { beforeText = "" } = {}) {
    const start = Date.now();
    const deadline = start + timeoutMs;
    const cleanBeforeText = stripSpeakerLabels(beforeText);
    let lastText = "";
    let stableTicks = 0;

    while (Date.now() < deadline) {
      const vids = await page
        .locator("video")
        .evaluateAll((els) =>
          els.map((e) => ({
            src: e.currentSrc || e.src || "",
            readyState: e.readyState,
          }))
        )
        .catch(() => []);
      const fresh = vids.find((v) => v.src && !beforeSrcs.includes(v.src));
      if (fresh && fresh.readyState >= 1) return { src: fresh.src };

      if (Date.now() - start >= 8000) {
        const busy = await this.isGenerating(page);
        if (!busy) {
          // A freshly attached video still loading means rendering, not a refusal.
          if (fresh) {
            stableTicks = 0;
          } else {
            const txt = await this.lastResponseText(page);
            const cleanTxt = stripSpeakerLabels(txt);
            if (cleanTxt && cleanTxt !== cleanBeforeText) {
              if (cleanTxt === lastText) stableTicks += 1;
              else {
                lastText = cleanTxt;
                stableTicks = 1;
              }
              if (stableTicks >= 6) return { failedText: txt };
            }
          }
        } else {
          stableTicks = 0;
        }
      }

      await page.waitForTimeout(1000);
    }
    return null;
  }

  async saveVideo(page, src, { filename, outDir } = {}) {
    this.log("video src:", String(src).slice(0, 140));
    let buf = null;
    try {
      const dataB64 = await page.evaluate(async (url) => {
        const res = await fetch(url, { credentials: "include" });
        if (!res.ok) throw new Error("fetch " + res.status);
        const arr = new Uint8Array(await res.arrayBuffer());
        let bin = "";
        const chunk = 0x8000;
        for (let i = 0; i < arr.length; i += chunk) {
          bin += String.fromCharCode.apply(null, arr.subarray(i, i + chunk));
        }
        return btoa(bin);
      }, src);
      buf = Buffer.from(dataB64, "base64");
    } catch {
      /* in-page fetch blocked; fall through */
    }
    if ((!buf || !buf.length) && /^https?:/i.test(src)) {
      const res = await fetch(src).catch(() => null);
      if (res && res.ok) buf = Buffer.from(await res.arrayBuffer());
    }
    if (!buf || !buf.length) {
      throw new Error(
        `EMPTY_VIDEO: could not read bytes for ${String(src).slice(0, 80)}.`
      );
    }
    const dir = outDir || this.cfg.videosDir;
    const out = this.resolveOutputPath(
      dir,
      filename,
      `${stamp()}_${slug(this._lastPrompt)}.mp4`
    );
    fs.writeFileSync(out, buf);
    return out;
  }

  // The core: open Gemini, type the prompt, wait for the image, save it.
  async generate(prompt, { aspect, filename, outDir, images, model, keepSession, transparent } = {}) {
    this._lastPrompt = prompt;
    const page = await this.ensurePage();
    const input = await this.preparePromptPage(page, { model, keepSession, images });
    const full = buildImagePrompt(prompt, { aspect, transparent });
    const before = await this.existingImageSrcs(page);
    const beforeText = await this.lastResponseText(page);
    const beforeGenCount = await page
      .locator("generated-image")
      .count()
      .catch(() => 0);
    await this.submitPrompt(page, input, full);
    const img = await this.waitForImage(page, before, this.cfg.genTimeoutMs, {
      beforeText,
      beforeGenCount,
    });
    if (!img || img.failedText) {
      const txt = (img && img.failedText) || (await this.lastResponseText(page));
      await this.failShot(page, "no-image");
      throw new Error(
        `NO_IMAGE: no generated image appeared in time. Last response said: ${txt || "(nothing)"}`
      );
    }
    const out = await this.saveImage(page, img.src, { filename, outDir, transparent });
    this.log("saved", out);
    return out;
  }

  // Strips a magenta backdrop from an existing PNG/JPEG/WebP on disk.
  async clearBackground(inputPath, { filename, outDir } = {}) {
    const resolved = path.resolve(inputPath);
    if (!fs.existsSync(resolved)) throw new Error(`FILE_NOT_FOUND: ${resolved}`);
    if (!fs.statSync(resolved).isFile()) throw new Error(`NOT_A_FILE: ${resolved}`);
    const buf = fs.readFileSync(resolved);
    let out;
    if (this.page && !this.page.isClosed()) {
      out = await this.clearMagentaBuffer(this.page, buf);
    } else {
      // Ephemeral browser without profileDir: never contends for PROFILE_LOCKED.
      const browser = await chromium.launch({
        executablePath: this.resolveBrowser().path,
        headless: true,
      });
      try {
        const page = await browser.newPage();
        out = await this.clearMagentaBuffer(page, buf);
      } finally {
        await browser.close().catch(() => {});
      }
    }
    let outName = filename;
    if (outName) {
      outName = outName.replace(/\.(jpe?g|webp|gif|bmp|tiff?)$/i, ".png");
      if (!path.extname(outName)) outName += ".png";
    }
    const outPath = this.resolveOutputPath(
      outDir || path.dirname(resolved),
      outName,
      `${path.basename(resolved, path.extname(resolved))}_transparent.png`
    );
    fs.writeFileSync(outPath, out);
    return outPath;
  }

  // Generate a video (Veo) via Gemini web chat and save the .mp4.
  // Never uses Temporary Chat so render progress and results remain in Gemini history.
  async generateVideo(prompt, { aspect, filename, outDir, images, model, keepSession } = {}) {
    this._lastPrompt = prompt;
    const page = await this.ensurePage();
    const input = await this.preparePromptPage(page, {
      model,
      keepSession,
      images,
      temporaryChat: false,
    });
    const startsWithVerb = /^\s*(create|generate|make|buat|buatin|bikinkan)\b.*\bvideo\b/i.test(
      prompt
    );
    const withVerb = startsWithVerb ? prompt : `Generate a video: ${prompt}`;
    const full = aspect ? `${withVerb} (aspect ratio ${aspect})` : withVerb;
    const before = await this.existingVideoSrcs(page);
    const beforeText = await this.lastResponseText(page);
    await this.submitPrompt(page, input, full);
    const vid = await this.waitForVideo(page, before, this.cfg.videoTimeoutMs, {
      beforeText,
    });
    if (!vid || vid.failedText) {
      const txt = (vid && vid.failedText) || (await this.lastResponseText(page));
      await this.failShot(page, "no-video");
      throw new Error(
        `NO_VIDEO: no generated video appeared in time. Last response said: ${txt || "(nothing)"}`
      );
    }
    const out = await this.saveVideo(page, vid.src, { filename, outDir });
    this.log("saved video", out);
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
    this._inSession = false;
  }
}