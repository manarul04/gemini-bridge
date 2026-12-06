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
  if (process.env.BRIDGE_PORT) cfg.port = Number(process.env.BRIDGE_PORT);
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

function countImages() {
  try {
    return fs
      .readdirSync(adapter.cfg.imagesDir)
      .filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).length;
  } catch {
    return 0;
  }
}

async function runGenerate(body) {
  const t0 = Date.now();
  clearIdleClose();
  try {
    const file = await adapter.generate(body.prompt, {
      aspect: body.aspect,
      filename: body.filename,
    });
    lastResult = { ok: true, path: file, ms: Date.now() - t0 };
    return lastResult;
  } catch (err) {
    const msg = String((err && err.message) || err);
    if (/PROFILE_LOCKED/.test(msg) && !httpBound) {
      // Another bridge process owns the browser profile; delegate over HTTP.
      try {
        const res = await fetch(`http://127.0.0.1:${cfg.port}/generate`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        const delegated = await res.json();
        if (delegated.ok) {
          lastResult = delegated;
          return delegated;
        }
      } catch {
        /* no service answered; fall through to the error */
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
      try {
        const res = await fetch(`http://127.0.0.1:${cfg.port}/login`, {
          method: "POST",
        });
        return await res.json();
      } catch {
        /* no service answered */
      }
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
    current: queue.current,
    lastResult,
    lastError,
    images: countImages(),
    imagesDir: adapter.cfg.imagesDir,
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
          description: "Optional file name; saved inside images/.",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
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
  if (name === "generate_image") {
    if (!args.prompt) return { text: "ERROR: prompt is required.", isError: true };
    const res = await queue.add(
      () => runGenerate(args),
      `generate: ${String(args.prompt).slice(0, 60)}`
    );
    return res.ok
      ? {
          text: `Saved: ${res.path} (${Math.round(res.ms / 1000)}s). Attach the file so the user sees it.`,
          isError: false,
        }
      : { text: `ERROR: ${res.error}`, isError: true };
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
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function startHttp(port) {
  const server = http.createServer(async (req, res) => {
    const send = (code, obj) => {
      res.writeHead(code, {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
      });
      res.end(JSON.stringify(obj));
    };
    try {
      if (req.method === "OPTIONS") return send(204, {});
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
            "POST /generate {prompt, aspect?, filename?}",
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
      if (req.method === "POST" && u.pathname === "/generate") {
        const body = await readJson(req);
        if (!body.prompt) return send(400, { ok: false, error: "prompt required" });
        const result = await queue.add(
          () => runGenerate(body),
          `generate: ${String(body.prompt).slice(0, 60)}`
        );
        return send(result.ok ? 200 : 500, result);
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
    return res.ok;
  } catch {
    return false;
  }
}

function parseFlags(rest) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      if (key === "no-http") flags.noHttp = true;
      else if (i + 1 < rest.length && !rest[i + 1].startsWith("--")) {
        flags[key] = rest[i + 1];
        i++;
      } else flags[key] = true;
    } else positional.push(a);
  }
  return { flags, positional };
}

async function cmdGen(prompt, { aspect, out }) {
  if (!prompt) {
    console.error('usage: node bridge.mjs gen "prompt" [--aspect 16:9] [--out name.png]');
    process.exit(2);
  }
  const post = async () => {
    const res = await fetch(`http://127.0.0.1:${cfg.port}/generate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt, aspect, filename: out }),
    });
    const body = await res.json();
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
      if (!(await post())) {
        console.error("ERROR: the profile is locked and no service answered.");
        process.exit(1);
      }
      return;
    }
    throw err;
  }
  try {
    const file = await adapter.generate(prompt, { aspect, filename: out });
    console.log("Saved: " + file);
  } finally {
    await adapter.close();
  }
}

async function cmdLogin() {
  if (await serviceAlive()) {
    const res = await fetch(`http://127.0.0.1:${cfg.port}/login`, {
      method: "POST",
    });
    const body = await res.json();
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
    console.log(JSON.stringify(await res.json(), null, 2));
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
          images: countImages(),
          imagesDir: adapter.cfg.imagesDir,
        },
        null,
        2
      )
    );
  } finally {
    await adapter.close();
  }
}

function help() {
  console.log(`gemini-bridge — the Gemini chat account makes images, opened to everyone.

  node bridge.mjs gen "prompt" [--aspect 16:9] [--out name.png]   one image now
  node bridge.mjs login                                           sign in to Google once
  node bridge.mjs status                                          bridge state
  node bridge.mjs serve [--port 8787]                             HTTP API only
  node bridge.mjs mcp [--port 8787 | --no-http]                   MCP server (OpenBot) + HTTP API

Images land in: ${adapter.cfg.imagesDir}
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
    await cmdGen(positional[0], { aspect: flags.aspect, out: flags.out });
  } else if (cmd === "login") {
    await cmdLogin();
  } else if (cmd === "status") {
    await cmdStatus();
  } else if (cmd === "mcp") {
    startMcpStdio();
    if (!flags.noHttp) {
      const port = Number(flags.port) || cfg.port;
      startHttp(port);
    }
    log("MCP server on stdio (tools: generate_image, login, status).");
  } else if (cmd === "serve") {
    const port = Number(flags.port) || cfg.port;
    startHttp(port);
  } else {
    help();
    if (cmd) process.exit(2);
  }
} catch (err) {
  console.error("ERROR: " + String((err && err.message) || err));
  process.exit(1);
}