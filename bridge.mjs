#!/usr/bin/env node
// bridge.mjs — the local bridge between the Gemini chat account and OpenBot.
//
// One serial job queue, four doors into the same queue:
//   node bridge.mjs mcp        MCP server on stdio (for OpenBot) + HTTP API
//   node bridge.mjs serve      HTTP API only (127.0.0.1, for scripts and apps)
//   node bridge.mjs gen "..."  one image from the terminal
//   node bridge.mjs login      open a window, sign in to Google once
//   node bridge.mjs status     bridge state
//
// The CLI doors reuse the running service over HTTP when it is up, so they
// never fight the service for the browser profile.

import fs from "node:fs";
import http from "node:http";
import readline from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GeminiAdapter, ROOT, DEFAULT_CONFIG } from "./gemini-adapter.mjs";

function loadConfig() {
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8"));
  } catch {
    /* defaults are fine */
  }
  const cfg = { ...DEFAULT_CONFIG, ...file };
  if (process.env.BRIDGE_BROWSER_PATH) cfg.browserPath = process.env.BRIDGE_BROWSER_PATH;
  if (process.env.BRIDGE_EDGE_PATH) cfg.edgePath = process.env.BRIDGE_EDGE_PATH;
  cfg.port = Number(process.env.BRIDGE_PORT || cfg.port || 8787);
  if (process.env.BRIDGE_HEADFUL === "1") cfg.headless = false;
  return cfg;
}

const cfg = loadConfig();
const adapter = new GeminiAdapter(cfg);

function log(...args) {
  process.stderr.write(
    `[bridge ${new Date().toISOString()}] ${args.join(" ")}\n`
  );
}

// ---------------------------------------------------------------- queue

const queue = {
  chain: Promise.resolve(),
  depth: 0,
  current: null,
  add(fn, label) {
    this.depth += 1;
    const run = this.chain.then(async () => {
      this.current = { label, startedAt: new Date().toISOString() };
      try {
        return await fn();
      } finally {
        this.current = null;
        this.depth -= 1;
      }
    });
    this.chain = run.catch(() => {});
    return run;
  },
};

let lastResult = null;
let lastError = null;
// True while this process owns the HTTP port; a process without the port
// delegates locked-browser jobs to the port owner instead of re-running.
let httpBound = false;
let idleTimer = null;

function isDaemonMode() {
  const c = process.argv[2];
  return c === "mcp" || c === "serve";
}

function clearIdleClose() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function scheduleIdleClose() {
  clearIdleClose();
  const ms = Number(cfg.browserIdleMs) || 0;
  if (!isDaemonMode() || ms <= 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (queue.depth > 0 || queue.current) {
      scheduleIdleClose();
      return;
    }
    if (adapter.context) {
      log(`Closing idle browser after ${Math.round(ms / 1000)}s.`);
      adapter.close().catch(() => {});
    }
  }, ms);
  if (idleTimer.unref) idleTimer.unref();
}

function countMedia(dir, re) {
  try {
    return fs.readdirSync(dir).filter((f) => re.test(f)).length;
  } catch {
    return 0;
  }
}

async function runMediaJob(kind, body) {
  const t0 = Date.now();
  clearIdleClose();
  const isVideo = kind === "video";
  const endpoint = isVideo ? "/video" : "/generate";
  try {
    const opts = {
      aspect: body.aspect,
      filename: body.filename,
      images: body.images,
      model: body.model,
      keepSession: Boolean(body.keepSession),
      transparent: Boolean(body.transparent),
    };
    const file = isVideo
      ? await adapter.generateVideo(body.prompt, opts)
      : await adapter.generate(body.prompt, opts);
    lastResult = { ok: true, kind, path: file, ms: Date.now() - t0 };
    return lastResult;
  } catch (err) {
    const msg = String((err && err.message) || err);
    if (/PROFILE_LOCKED/.test(msg) && !httpBound) {
      // Another bridge process owns the browser profile; delegate over HTTP.
      let delegated = null;
      try {
        const res = await fetch(`http://127.0.0.1:${cfg.port}${endpoint}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        delegated = await res.json();
      } catch {
        /* no HTTP service answered; fall through with clearer message */
      }
      if (delegated && delegated.ok) {
        lastResult = delegated;
        return delegated;
      }
      if (delegated && delegated.ok === false && delegated.error) {
        throw new Error(delegated.error);
      }
    }
    lastError = { message: msg, at: new Date().toISOString() };
    return { ok: false, error: msg, ms: Date.now() - t0 };
  } finally {
    if (isDaemonMode() && Number(cfg.browserIdleMs) > 0) {
      scheduleIdleClose();
    } else {
      await adapter.close(); // release the profile for the next job or process
    }
  }
}

async function runLogin() {
  const t0 = Date.now();
  clearIdleClose();
  try {
    const ok = await adapter.login();
    if (ok) lastError = null;
    return {
      ok,
      signed_in: ok,
      ms: Date.now() - t0,
      note: ok
        ? "Signed in. The profile keeps the session."
        : "No sign-in detected in time; the window closed. Run login again when ready.",
    };
  } catch (err) {
    const msg = String((err && err.message) || err);
    if (/PROFILE_LOCKED/.test(msg) && !httpBound) {
      let delegated = null;
      try {
        const res = await fetch(`http://127.0.0.1:${cfg.port}/login`, {
          method: "POST",
        });
        delegated = await res.json();
      } catch {
        /* no service answered */
      }
      if (delegated && delegated.ok === false && delegated.error) {
        throw new Error(delegated.error);
      }
      if (delegated) return delegated;
    }
    return { ok: false, error: msg, ms: Date.now() - t0 };
  } finally {
    await adapter.close();
  }
}

function health() {
  return {
    ok: true,
    service: "gemini-bridge",
    browser:
      adapter.context && adapter.browserAlive()
        ? adapter.isHeadful
          ? "open-headful"
          : "open-headless"
        : "closed",
    queue: queue.depth,
    queueLength: queue.depth,
    current: queue.current,
    lastResult,
    lastError,
    images: countMedia(adapter.cfg.imagesDir, /\.(png|jpe?g|webp)$/i),
    videos: countMedia(adapter.cfg.videosDir, /\.(mp4|webm|mov)$/i),
    imagesDir: adapter.cfg.imagesDir,
    videosDir: adapter.cfg.videosDir,
  };
}

// ---------------------------------------------------------------- MCP (stdio)

const MCP_TOOLS = [
  {
    name: "generate_image",
    description:
      "Create one image with the user's Gemini chat account (gemini.google.com, no API key). Runs through a serial queue and returns the saved file path. Usually 15-60 seconds, up to about 2 minutes.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "What the image shows, in detail.",
        },
        aspect: {
          type: "string",
          description:
            "Optional aspect hint appended to the prompt, e.g. 1:1, 16:9, 9:16.",
        },
        filename: {
          type: "string",
          description: "Optional file name (saved inside images/) or absolute/relative path.",
        },
        images: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional local image file path(s) to upload as reference/input when editing or revising a previous image.",
        },
        model: {
          type: "string",
          description:
            "Optional Gemini model/mode name (e.g. 'Hydrogen', 'Neon', 'Carbon', 'Otomatis').",
        },
        keepSession: {
          type: "boolean",
          description:
            "Keep the current Temporary Chat open instead of starting a new one, useful for chained edits.",
        },
        transparent: {
          type: "boolean",
          description:
            "Generate on a solid #FF00FF magenta background and locally clear it to a transparent RGBA PNG.",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "generate_video",
    description:
      "Create one video (Veo) with the user's Gemini chat account (gemini.google.com, no API key). Runs through a serial queue and returns the saved .mp4 path. Usually 1-4 minutes.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "What the video shows, motion, camera, and mood.",
        },
        aspect: {
          type: "string",
          description: "Optional aspect hint, e.g. 16:9 or 9:16.",
        },
        filename: {
          type: "string",
          description: "Optional file name (saved inside videos/) or absolute/relative path.",
        },
        images: {
          type: "array",
          items: { type: "string" },
          description: "Optional local reference image(s) for image-to-video.",
        },
        model: {
          type: "string",
          description: "Optional Gemini model/mode name.",
        },
        keepSession: {
          type: "boolean",
          description:
            "Keep the current normal chat open for follow-up edits (video never uses Temporary Chat so progress stays in Gemini history).",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "clear_background",
    description:
      "Locally remove a solid #FF00FF magenta background from an existing image and save a transparent RGBA PNG.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        input: {
          type: "string",
          description: "Path to the source image with a #FF00FF magenta background.",
        },
        filename: {
          type: "string",
          description: "Optional output .png path or filename.",
        },
      },
      required: ["input"],
    },
  },
  {
    name: "login",
    description:
      "Open a browser window so the user signs in to Google/Gemini once. Waits until signed in (default 10 minutes). Call this when generate_image reports NEED_LOGIN.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "status",
    description:
      "Bridge status: browser state, queue, last result and last error, number of saved images.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

async function callTool(name, args = {}) {
  if (name === "generate_image" || name === "generate_video") {
    if (!args.prompt) return { text: "ERROR: prompt is required.", isError: true };
    const kind = name === "generate_video" ? "video" : "image";
    const res = await queue.add(
      () => runMediaJob(kind, args),
      `${kind}: ${String(args.prompt).slice(0, 60)}`
    );
    return res.ok
      ? {
          text: `Saved: ${res.path} (${Math.round(res.ms / 1000)}s). Attach the file so the user sees it.`,
          isError: false,
        }
      : { text: `ERROR: ${res.error}`, isError: true };
  }
  if (name === "clear_background") {
    if (typeof args.input !== "string" || !args.input.trim()) {
      return { text: "ERROR: input is required.", isError: true };
    }
    if (args.filename !== undefined && typeof args.filename !== "string") {
      return { text: "ERROR: filename must be a string.", isError: true };
    }
    try {
      const text = await queue.add(async () => {
        const out = await adapter.clearBackground(args.input, { filename: args.filename });
        return `Saved: ${out}`;
      }, "clear_background");
      return { text, isError: false };
    } catch (err) {
      return { text: `ERROR: ${String((err && err.message) || err)}`, isError: true };
    }
  }
  if (name === "login") {
    const res = await queue.add(runLogin, "login");
    return { text: JSON.stringify(res, null, 2), isError: !res.ok };
  }
  if (name === "status") {
    return { text: JSON.stringify(health(), null, 2), isError: false };
  }
  return { text: `ERROR: unknown tool ${name}`, isError: true };
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearIdleClose();
  try {
    await adapter.close();
  } catch {
    /* already gone */
  }
  process.exit(0);
}

function startMcpStdio() {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    const { id, method, params } = msg;
    const isRequest = id !== undefined && id !== null;
    try {
      if (method === "initialize") {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: (params && params.protocolVersion) || "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "gemini-bridge", version: "0.1.0" },
          },
        });
      } else if (method === "ping") {
        if (isRequest) send({ jsonrpc: "2.0", id, result: {} });
      } else if (method === "tools/list") {
        send({ jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } });
      } else if (method === "tools/call") {
        const out = await callTool(
          params && params.name,
          (params && params.arguments) || {}
        );
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: out.text }],
            isError: !!out.isError,
          },
        });
      } else if (
        method === "notifications/initialized" ||
        method === "initialized"
      ) {
        /* notification, no reply */
      } else if (isRequest) {
        send({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
      }
    } catch (err) {
      if (isRequest) {
        send({
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: String((err && err.message) || err) },
        });
      }
    }
  });
  rl.on("close", () => shutdown());
  process.stdin.on("close", () => shutdown());
  process.stdin.resume();
}

// ---------------------------------------------------------------- HTTP

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    let done = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      reject(err);
    };
    req.on("data", (c) => {
      if (done) return;
      data += c;
      if (data.length > 1048576) {
        req.destroy();
        fail(new Error("Body too large"));
      }
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", fail);
    req.on("aborted", () => fail(new Error("Request aborted")));
    req.on("close", () => fail(new Error("Request closed before end")));
  });
}

function startHttp(port) {
  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    const originAllowed = !origin || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin);
    const send = (code, obj) => {
      if (res.destroyed || res.writableEnded) return;
      const headers = { "content-type": "application/json; charset=utf-8" };
      if (origin && originAllowed) {
        headers["access-control-allow-origin"] = origin;
        headers["access-control-allow-methods"] = "GET, POST, OPTIONS";
        headers["access-control-allow-headers"] = "content-type";
        headers["vary"] = "Origin";
      }
      res.writeHead(code, headers);
      res.end(JSON.stringify(obj));
    };
    try {
      if (!originAllowed) {
        return send(403, { ok: false, error: "Forbidden cross-origin request" });
      }
      if (req.method === "OPTIONS") return send(204, {});
      if (
        req.method === "POST" &&
        origin &&
        !String(req.headers["content-type"] || "").toLowerCase().includes("application/json")
      ) {
        return send(415, { ok: false, error: "Content-Type application/json required" });
      }
      const u = new URL(req.url, `http://127.0.0.1:${port}`);
      if (req.method === "GET" && u.pathname === "/health") {
        return send(200, health());
      }
      if (req.method === "GET" && u.pathname === "/") {
        return send(200, {
          service: "gemini-bridge",
          endpoints: [
            "GET /health",
            "GET /probe",
            "POST /generate {prompt, aspect?, filename?, images?, model?, keepSession?, transparent?}",
            "POST /video {prompt, aspect?, filename?, images?, model?, keepSession?}",
            "POST /clear-bg {input, filename?}",
            "POST /login",
          ],
        });
      }
      if (req.method === "GET" && u.pathname === "/probe") {
        const result = await queue.add(async () => {
          clearIdleClose();
          try {
            const page = await adapter.ensurePage();
            await adapter.gotoApp(page);
            const state = await adapter.probeLogin(page);
            if (state !== "in") await adapter.failShot(page, `probe-${state}`);
            return { state, reason: adapter._probeReason };
          } finally {
            scheduleIdleClose();
          }
        }, "probe");
        return send(200, result);
      }
      if (req.method === "POST" && (u.pathname === "/generate" || u.pathname === "/video")) {
        const body = await readJson(req);
        if (!body.prompt) return send(400, { ok: false, error: "prompt required" });
        const kind = u.pathname === "/video" ? "video" : "image";
        const result = await queue.add(
          () => runMediaJob(kind, body),
          `${kind}: ${String(body.prompt).slice(0, 60)}`
        );
        return send(result.ok ? 200 : 500, result);
      }
      if (req.method === "POST" && u.pathname === "/clear-bg") {
        const body = await readJson(req);
        if (typeof body.input !== "string" || !body.input.trim()) {
          return send(400, { ok: false, error: "input required" });
        }
        if (body.filename !== undefined && typeof body.filename !== "string") {
          return send(400, { ok: false, error: "filename must be a string" });
        }
        const result = await queue.add(
          async () => ({
            ok: true,
            path: await adapter.clearBackground(body.input, { filename: body.filename }),
          }),
          "clear_background"
        );
        return send(200, result);
      }
      if (req.method === "POST" && u.pathname === "/login") {
        const result = await queue.add(runLogin, "login");
        return send(result.ok ? 200 : 500, result);
      }
      send(404, { ok: false, error: "not found" });
    } catch (err) {
      send(500, { ok: false, error: String((err && err.message) || err) });
    }
  });
  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      httpBound = false;
      log(`HTTP port ${port} is busy (another bridge serves it); continuing without HTTP.`);
    } else {
      log(`HTTP error: ${err.message}`);
    }
  });
  server.listen(port, "127.0.0.1", () => {
    httpBound = true;
    log(`HTTP API on http://127.0.0.1:${port} (POST /generate, POST /login, GET /health)`);
  });
  return server;
}

// ---------------------------------------------------------------- CLI doors

async function serviceAlive(timeoutMs = 900) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    const res = await fetch(`http://127.0.0.1:${cfg.port}/health`, {
      signal: ctrl.signal,
    });
    clearTimeout(t);
    if (!res.ok) return false;
    try {
      const data = await res.json();
      // Require the bridge's own health shape, so a stranger on this port is not mistaken for us.
      return Boolean(data && data.ok === true && typeof data.queueLength === "number");
    } catch {
      return false;
    }
  } catch {
    return false;
  }
}

function parseFlags(rest) {
  const flags = { ref: [] };
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      if (key === "no-http") flags.noHttp = true;
      else if (key === "keep-session") flags.keepSession = true;
      else if (key === "transparent") flags.transparent = true;
      else if (key === "ref" || key === "image" || key === "images") {
        if (i + 1 < rest.length && !rest[i + 1].startsWith("--")) {
          flags.ref.push(
            ...rest[i + 1]
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          );
          i++;
        }
      } else if (i + 1 < rest.length && !rest[i + 1].startsWith("--")) {
        flags[key] = rest[i + 1];
        i++;
      } else flags[key] = true;
    } else positional.push(a);
  }
  return { flags, positional };
}

async function cmdMedia(kind, prompt, { aspect, out, images, model, keepSession, transparent }) {
  const isVideo = kind === "video";
  if (!prompt) {
    console.error(
      `usage: node bridge.mjs ${isVideo ? "video" : "gen"} "prompt" [--aspect 16:9] [--out name.${isVideo ? "mp4" : "png"}] [--ref path.png] [--model Hydrogen] [--keep-session]${isVideo ? "" : " [--transparent]"}`
    );
    process.exit(2);
  }
  const endpoint = isVideo ? "/video" : "/generate";
  // Resolve relative paths against the caller's CWD: an HTTP/MCP daemon may run elsewhere.
  images = Array.isArray(images) ? images.map((p) => (p ? path.resolve(p) : p)) : images;
  if (typeof out === "string" && /[\\/]/.test(out)) out = path.resolve(out);
  const payload = { prompt, aspect, filename: out, images, model, keepSession };
  if (!isVideo) payload.transparent = Boolean(transparent);
  const post = async () => {
    const res = await fetch(`http://127.0.0.1:${cfg.port}${endpoint}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({
      ok: false,
      error: `non-JSON response from ${endpoint} (HTTP ${res.status})`,
    }));
    if (body.ok) {
      console.log("Saved: " + body.path);
      return true;
    }
    console.error("ERROR: " + body.error);
    return false;
  };
  if (await serviceAlive()) {
    if (!(await post())) process.exit(1);
    return;
  }
  try {
    await adapter.launchWithRetry();
  } catch (err) {
    const msg = String((err && err.message) || err);
    if (/PROFILE_LOCKED/.test(msg)) {
      let posted = false;
      try {
        posted = await post();
      } catch {
        /* HTTP delegation threw; fall through to the guidance below */
      }
      if (!posted) {
        console.error(
          "ERROR: profile locked by another bridge process (e.g. `mcp --no-http`) and no HTTP service answered."
        );
        process.exit(1);
      }
      return;
    }
    throw err;
  }
  try {
    const opts = { aspect, filename: out, images, model, keepSession };
    if (!isVideo) opts.transparent = Boolean(transparent);
    const file = isVideo
      ? await adapter.generateVideo(prompt, opts)
      : await adapter.generate(prompt, opts);
    console.log("Saved: " + file);
  } finally {
    await adapter.close();
  }
}

async function cmdClearBg(inputPath, { out } = {}) {
  if (!inputPath) {
    throw new Error("Usage: bridge.mjs clear-bg <image-path> [--out <output.png>]");
  }
  const saved = await adapter.clearBackground(inputPath, { filename: out });
  console.log("Saved: " + saved);
}

async function cmdLogin() {
  if (await serviceAlive()) {
    const res = await fetch(`http://127.0.0.1:${cfg.port}/login`, {
      method: "POST",
    });
    const body = await res.json().catch(() => ({
      error: `non-JSON response from /login (HTTP ${res.status})`,
    }));
    if (body.error) console.error("ERROR: " + body.error);
    console.log(
      body.signed_in
        ? "Signed in. " + (body.note || "")
        : "Login window timed out. " + (body.note || "")
    );
    process.exit(body.signed_in ? 0 : 1);
  }
  const ok = await adapter.login();
  await adapter.close();
  console.log(
    ok
      ? "Signed in. The profile keeps the session."
      : "Timed out waiting for the sign-in. Run `node bridge.mjs login` again."
  );
  process.exit(ok ? 0 : 1);
}

async function cmdStatus() {
  if (await serviceAlive()) {
    const res = await fetch(`http://127.0.0.1:${cfg.port}/health`);
    const body = await res.json().catch(() => ({
      ok: false,
      error: `non-JSON response from /health (HTTP ${res.status})`,
    }));
    console.log(JSON.stringify(body, null, 2));
    return;
  }
  await adapter.launchWithRetry();
  try {
    const page = await adapter.ensurePage();
    await adapter.gotoApp(page);
    const state = await adapter.probeLogin(page);
    console.log(
      JSON.stringify(
        {
          browser: "probe",
          signed_in: state === "in",
          state,
          images: countMedia(adapter.cfg.imagesDir, /\.(png|jpe?g|webp)$/i),
          videos: countMedia(adapter.cfg.videosDir, /\.(mp4|webm|mov)$/i),
          imagesDir: adapter.cfg.imagesDir,
          videosDir: adapter.cfg.videosDir,
        },
        null,
        2
      )
    );
  } finally {
    await adapter.close();
  }
}

async function cmdDoctor() {
  const os = await import("node:os");
  const home = os.default.homedir();
  const browser = (() => {
    try {
      return adapter.resolveBrowser();
    } catch (e) {
      return { error: String(e.message || e) };
    }
  })();
  const httpUp = await serviceAlive();
  const hasProfile = fs.existsSync(path.join(adapter.cfg.profileDir, "Default"));
  const checks = {
    node: process.version,
    browser,
    profileReady: hasProfile,
    httpService: httpUp ? `http://127.0.0.1:${cfg.port}` : "stopped",
    temporaryChat: Boolean(cfg.temporaryChat),
    installations: {
      opencodeConfig: fs.existsSync(path.join(home, ".config", "opencode", "opencode.json")),
      opencodeImageSkill: fs.existsSync(path.join(home, ".config", "opencode", "skills", "gemini-image", "SKILL.md")),
      opencodeVideoSkill: fs.existsSync(path.join(home, ".config", "opencode", "skills", "gemini-video", "SKILL.md")),
      opencodeImageCommand: fs.existsSync(path.join(home, ".config", "opencode", "commands", "gemini-image.md")),
      opencodeVideoCommand: fs.existsSync(path.join(home, ".config", "opencode", "commands", "gemini-video.md")),
      claudeConfig: fs.existsSync(path.join(home, ".claude.json")),
      claudeImageSkill: fs.existsSync(path.join(home, ".claude", "skills", "gemini-image", "SKILL.md")),
      claudeVideoSkill: fs.existsSync(path.join(home, ".claude", "skills", "gemini-video", "SKILL.md")),
      agentsImageSkill: fs.existsSync(path.join(home, ".agents", "skills", "gemini-image", "SKILL.md")),
      agentsVideoSkill: fs.existsSync(path.join(home, ".agents", "skills", "gemini-video", "SKILL.md")),
      openbotDir: fs.existsSync(path.join(home, "OpenBot", "Agents")),
    },
  };
  console.log(JSON.stringify(checks, null, 2));
}

function help() {
  console.log(`gemini-bridge — the Gemini chat account makes images & videos, opened to everyone.

  node bridge.mjs gen "prompt" [--aspect 16:9] [--out name.png] [--ref img.png] [--model Hydrogen] [--keep-session] [--transparent]
  node bridge.mjs video "prompt" [--aspect 16:9] [--out name.mp4] [--ref img.png] [--model Hydrogen] [--keep-session]
  node bridge.mjs clear-bg <file> [--out path]                     clear a #FF00FF background to transparent PNG
  node bridge.mjs login                                           sign in to Google once
  node bridge.mjs status                                          bridge state
  node bridge.mjs doctor                                          check browser, profile & CLI installs
  node bridge.mjs serve [--port 8787]                             HTTP API only
  node bridge.mjs mcp [--port 8787 | --no-http]                   MCP server (OpenBot) + HTTP API
  node bridge.mjs install [--target opencode,claude | --all]      install MCP + skill to CLIs
  node bridge.mjs uninstall [--target opencode,claude | --all]    remove MCP + skill from CLIs

Images land in: ${adapter.cfg.imagesDir}
Videos land in: ${adapter.cfg.videosDir}
Login lives in: ${adapter.cfg.profileDir} (one Google sign-in, shared by every door)
Config: config.json (browserPath/edgePath optional - empty follows the OS
default browser, port, headless, timeouts). Env: BRIDGE_BROWSER_PATH.`);
}

process.on("SIGINT", () => shutdown());
process.on("SIGTERM", () => shutdown());

const cmd = process.argv[2];
const rest = process.argv.slice(3);
const { flags, positional } = parseFlags(rest);

try {
  if (cmd === "gen") {
    await cmdMedia("image", positional[0], {
      aspect: flags.aspect,
      out: flags.out,
      images: flags.ref,
      model: flags.model,
      keepSession: flags.keepSession,
      transparent: flags.transparent,
    });
  } else if (cmd === "video") {
    await cmdMedia("video", positional[0], {
      aspect: flags.aspect,
      out: flags.out,
      images: flags.ref,
      model: flags.model,
      keepSession: flags.keepSession,
    });
  } else if (cmd === "login") {
    await cmdLogin();
  } else if (cmd === "clear-bg") {
    await cmdClearBg(positional[0], flags);
  } else if (cmd === "status") {
    await cmdStatus();
  } else if (cmd === "doctor") {
    await cmdDoctor();
  } else if (cmd === "mcp") {
    startMcpStdio();
    if (!flags.noHttp) {
      const port = Number(flags.port) || cfg.port;
      startHttp(port);
    }
    log("MCP server on stdio (tools: generate_image, generate_video, login, status).");
  } else if (cmd === "serve") {
    const port = Number(flags.port) || cfg.port;
    startHttp(port);
  } else if (cmd === "install") {
    const { runInstaller } = await import("./install.mjs");
    await runInstaller(rest);
  } else if (cmd === "uninstall") {
    const { runInstaller } = await import("./install.mjs");
    await runInstaller(["--uninstall", ...rest]);
  } else {
    help();
    if (cmd) process.exit(2);
  }
} catch (err) {
  console.error("ERROR: " + String((err && err.message) || err));
  process.exit(1);
}