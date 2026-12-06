#!/usr/bin/env node
// install.mjs — install/uninstall gemini-bridge MCP & skills (gemini-image, gemini-video) across CLIs.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_DIR = HERE.replace(/\\/g, "/");
const BRIDGE_MJS = path.join(HERE, "bridge.mjs").replace(/\\/g, "/");
const HOME = os.homedir();

const SKILL_NAMES = ["gemini-image", "gemini-video"];

function renderTemplate(filePath) {
  return fs.readFileSync(filePath, "utf8").replaceAll("{{BRIDGE_DIR}}", BRIDGE_DIR);
}

function loadSkills() {
  return SKILL_NAMES.map((name) => {
    const dir = path.join(HERE, "skills", name);
    const skillPath = path.join(dir, "SKILL.md");
    const cmdPath = path.join(dir, "command.md");
    return {
      name,
      skillContent: renderTemplate(skillPath),
      commandContent: fs.existsSync(cmdPath) ? renderTemplate(cmdPath) : null,
    };
  });
}

function installSkillsToDir(skillsRoot, skills, dryRun) {
  const out = [];
  for (const s of skills) {
    const skillPath = path.join(skillsRoot, s.name, "SKILL.md");
    writeText(skillPath, s.skillContent, dryRun);
    out.push(`Skill (${s.name}) -> ${skillPath}`);
  }
  return out;
}

function uninstallSkillsFromDir(skillsRoot, dryRun) {
  const out = [];
  for (const name of SKILL_NAMES) {
    const skillPath = path.join(skillsRoot, name, "SKILL.md");
    if (removeFileIfExists(skillPath, dryRun)) out.push(`Removed ${skillPath}`);
  }
  return out;
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${filePath}: ${err.message}`);
  }
}

function writeJson(filePath, data, dryRun) {
  const content = JSON.stringify(data, null, 2) + "\n";
  if (dryRun) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function writeText(filePath, content, dryRun) {
  if (dryRun) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function removeFileIfExists(filePath, dryRun) {
  if (!fs.existsSync(filePath)) return false;
  if (!dryRun) {
    fs.rmSync(filePath, { force: true });
    const dir = path.dirname(filePath);
    try {
      if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
    } catch {
      /* ignore */
    }
  }
  return true;
}

function mcpArgs(withHttp) {
  return withHttp ? [BRIDGE_MJS, "mcp"] : [BRIDGE_MJS, "mcp", "--no-http"];
}

function installJsonMcpServer(filePath, rootKey, entry, dryRun) {
  const cfg = readJsonSafe(filePath);
  if (!cfg[rootKey] || typeof cfg[rootKey] !== "object" || Array.isArray(cfg[rootKey])) {
    cfg[rootKey] = {};
  }
  cfg[rootKey]["gemini-bridge"] = entry;
  writeJson(filePath, cfg, dryRun);
}

function uninstallJsonMcpServer(filePath, rootKey, dryRun) {
  if (!fs.existsSync(filePath)) return false;
  const cfg = readJsonSafe(filePath);
  if (!cfg[rootKey] || !Object.prototype.hasOwnProperty.call(cfg[rootKey], "gemini-bridge")) {
    return false;
  }
  delete cfg[rootKey]["gemini-bridge"];
  writeJson(filePath, cfg, dryRun);
  return true;
}

function upsertCodexToml(filePath, withHttp, dryRun) {
  const argsList = mcpArgs(withHttp)
    .map((a) => `"${a}"`)
    .join(", ");
  const block = [
    "[mcp_servers.gemini-bridge]",
    `command = "node"`,
    `args = [${argsList}]`,
  ].join("\n");

  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
  const sectionRe = /^\[mcp_servers\.gemini-bridge\][\s\S]*?(?=^\[|\Z)/m;
  let next;
  if (sectionRe.test(existing)) {
    next = existing.replace(sectionRe, block + "\n\n").replace(/\n{3,}$/, "\n");
  } else {
    const sep = existing && !existing.endsWith("\n") ? "\n\n" : existing ? "\n" : "";
    next = existing + sep + block + "\n";
  }
  writeText(filePath, next, dryRun);
}

function removeCodexToml(filePath, dryRun) {
  if (!fs.existsSync(filePath)) return false;
  const existing = fs.readFileSync(filePath, "utf8");
  const sectionRe = /\n?\[mcp_servers\.gemini-bridge\][\s\S]*?(?=^\[|\Z)/m;
  if (!sectionRe.test(existing)) return false;
  const next = existing.replace(sectionRe, "").replace(/^\n+/, "");
  writeText(filePath, next, dryRun);
  return true;
}

function createTargets() {
  return {
    opencode: {
      label: "OpenCode",
      detect: () => fs.existsSync(path.join(HOME, ".config", "opencode")),
      install({ skills, withHttp, dryRun }) {
        const cfgPath = path.join(HOME, ".config", "opencode", "opencode.json");
        installJsonMcpServer(
          cfgPath,
          "mcp",
          {
            type: "local",
            command: ["node", ...mcpArgs(withHttp)],
            enabled: true,
          },
          dryRun
        );
        const out = [
          `MCP -> ${cfgPath}`,
          ...installSkillsToDir(path.join(HOME, ".config", "opencode", "skills"), skills, dryRun),
        ];
        for (const s of skills) {
          if (s.commandContent) {
            const cmdPath = path.join(HOME, ".config", "opencode", "commands", `${s.name}.md`);
            writeText(cmdPath, s.commandContent, dryRun);
            out.push(`Slash command (/${s.name}) -> ${cmdPath}`);
          }
        }
        return out;
      },
      uninstall({ dryRun }) {
        const cfgPath = path.join(HOME, ".config", "opencode", "opencode.json");
        const out = [];
        if (uninstallJsonMcpServer(cfgPath, "mcp", dryRun)) out.push(`Removed MCP from ${cfgPath}`);
        out.push(...uninstallSkillsFromDir(path.join(HOME, ".config", "opencode", "skills"), dryRun));
        for (const name of SKILL_NAMES) {
          const cmdPath = path.join(HOME, ".config", "opencode", "commands", `${name}.md`);
          if (removeFileIfExists(cmdPath, dryRun)) out.push(`Removed ${cmdPath}`);
        }
        return out;
      },
    },

    claude: {
      label: "Claude Code",
      detect: () =>
        fs.existsSync(path.join(HOME, ".claude")) || fs.existsSync(path.join(HOME, ".claude.json")),
      install({ skills, withHttp, dryRun }) {
        const cfgPath = path.join(HOME, ".claude.json");
        installJsonMcpServer(
          cfgPath,
          "mcpServers",
          { command: "node", args: mcpArgs(withHttp) },
          dryRun
        );
        return [`MCP -> ${cfgPath}`, ...installSkillsToDir(path.join(HOME, ".claude", "skills"), skills, dryRun)];
      },
      uninstall({ dryRun }) {
        const cfgPath = path.join(HOME, ".claude.json");
        const out = [];
        if (uninstallJsonMcpServer(cfgPath, "mcpServers", dryRun)) out.push(`Removed MCP from ${cfgPath}`);
        out.push(...uninstallSkillsFromDir(path.join(HOME, ".claude", "skills"), dryRun));
        return out;
      },
    },

    codex: {
      label: "Codex CLI",
      detect: () => fs.existsSync(path.join(HOME, ".codex")),
      install({ skills, withHttp, dryRun }) {
        const cfgPath = path.join(HOME, ".codex", "config.toml");
        upsertCodexToml(cfgPath, withHttp, dryRun);
        return [`MCP -> ${cfgPath}`, ...installSkillsToDir(path.join(HOME, ".agents", "skills"), skills, dryRun)];
      },
      uninstall({ dryRun }) {
        const cfgPath = path.join(HOME, ".codex", "config.toml");
        const out = [];
        if (removeCodexToml(cfgPath, dryRun)) out.push(`Removed MCP from ${cfgPath}`);
        return out;
      },
    },

    cursor: {
      label: "Cursor",
      detect: () => fs.existsSync(path.join(HOME, ".cursor")),
      install({ skills, withHttp, dryRun }) {
        const cfgPath = path.join(HOME, ".cursor", "mcp.json");
        installJsonMcpServer(
          cfgPath,
          "mcpServers",
          { command: "node", args: mcpArgs(withHttp) },
          dryRun
        );
        return [`MCP -> ${cfgPath}`, ...installSkillsToDir(path.join(HOME, ".cursor", "skills"), skills, dryRun)];
      },
      uninstall({ dryRun }) {
        const cfgPath = path.join(HOME, ".cursor", "mcp.json");
        const out = [];
        if (uninstallJsonMcpServer(cfgPath, "mcpServers", dryRun)) out.push(`Removed MCP from ${cfgPath}`);
        out.push(...uninstallSkillsFromDir(path.join(HOME, ".cursor", "skills"), dryRun));
        return out;
      },
    },

    gemini: {
      label: "Gemini CLI",
      detect: () => fs.existsSync(path.join(HOME, ".gemini")),
      install({ skills, withHttp, dryRun }) {
        const cfgPath = path.join(HOME, ".gemini", "settings.json");
        installJsonMcpServer(
          cfgPath,
          "mcpServers",
          { command: "node", args: mcpArgs(withHttp) },
          dryRun
        );
        return [`MCP -> ${cfgPath}`, ...installSkillsToDir(path.join(HOME, ".gemini", "skills"), skills, dryRun)];
      },
      uninstall({ dryRun }) {
        const cfgPath = path.join(HOME, ".gemini", "settings.json");
        const out = [];
        if (uninstallJsonMcpServer(cfgPath, "mcpServers", dryRun)) out.push(`Removed MCP from ${cfgPath}`);
        out.push(...uninstallSkillsFromDir(path.join(HOME, ".gemini", "skills"), dryRun));
        return out;
      },
    },

    agents: {
      label: "Shared Agent Skills (~/.agents)",
      detect: () => true,
      install({ skills, dryRun }) {
        return installSkillsToDir(path.join(HOME, ".agents", "skills"), skills, dryRun);
      },
      uninstall({ dryRun }) {
        return uninstallSkillsFromDir(path.join(HOME, ".agents", "skills"), dryRun);
      },
    },

    openbot: {
      label: "OpenBot Agents",
      detect: () => fs.existsSync(path.join(HOME, "OpenBot", "Agents")),
      install({ skills, dryRun }) {
        const agentsRoot = path.join(HOME, "OpenBot", "Agents");
        if (!fs.existsSync(agentsRoot)) return ["Skipped (OpenBot/Agents not found)"];
        const entries = fs.readdirSync(agentsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
        const out = [];
        for (const dir of entries) {
          out.push(
            ...installSkillsToDir(path.join(agentsRoot, dir.name, ".agents", "skills"), skills, dryRun)
          );
        }
        out.push("Note: OpenBot MCP server is managed inside OpenBot settings (bridge.mjs mcp).");
        return out;
      },
      uninstall({ dryRun }) {
        const agentsRoot = path.join(HOME, "OpenBot", "Agents");
        if (!fs.existsSync(agentsRoot)) return [];
        const entries = fs.readdirSync(agentsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
        const out = [];
        for (const dir of entries) {
          out.push(...uninstallSkillsFromDir(path.join(agentsRoot, dir.name, ".agents", "skills"), dryRun));
        }
        return out;
      },
    },
  };
}

function parseArgs(argv) {
  const opts = {
    targets: [],
    all: false,
    uninstall: false,
    dryRun: false,
    withHttp: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--all") opts.all = true;
    else if (a === "--uninstall") opts.uninstall = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--with-http") opts.withHttp = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--target" || a === "-t") {
      const next = argv[i + 1] || "";
      i += 1;
      opts.targets.push(
        ...next
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      );
    } else if (a.startsWith("--target=")) {
      opts.targets.push(
        ...a
          .slice("--target=".length)
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      );
    } else if (a.startsWith("--")) {
      opts.targets.push(a.slice(2).toLowerCase());
    } else {
      opts.targets.push(a.toLowerCase());
    }
  }
  return opts;
}

export async function runInstaller(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const targets = createTargets();
  const validKeys = Object.keys(targets);

  if (opts.help) {
    console.log(`gemini-bridge installer — pasang MCP + skill (${SKILL_NAMES.join(", ")}) ke berbagai CLI.

Usage:
  npm run install:cli                        Auto-detect CLI terpasang + ~/.agents
  npm run install:cli -- --target opencode   Pasang ke target tertentu (pisah koma)
  npm run install:cli -- --all               Pasang ke semua target CLI
  npm run uninstall:cli                      Hapus MCP + skill dari target terdeteksi
  node install.mjs --dry-run                 Simulasi tanpa menulis file

Targets: ${validKeys.join(", ")}
Options: --with-http (jangan pakai --no-http pada MCP command)`);
    return;
  }

  let selected;
  if (opts.all) {
    selected = validKeys;
  } else if (opts.targets.length > 0) {
    const unknown = opts.targets.filter((k) => !targets[k]);
    if (unknown.length > 0) {
      throw new Error(`Unknown target(s): ${unknown.join(", ")}. Valid: ${validKeys.join(", ")}`);
    }
    selected = [...new Set(opts.targets)];
  } else {
    selected = validKeys.filter((k) => targets[k].detect());
  }

  const skills = loadSkills();

  if (opts.dryRun) console.log("[dry-run] No files will be modified.\n");

  for (const key of selected) {
    const t = targets[key];
    const lines = opts.uninstall
      ? t.uninstall({ dryRun: opts.dryRun })
      : t.install({
          skills,
          withHttp: opts.withHttp,
          dryRun: opts.dryRun,
        });
    console.log(`[${t.label}]`);
    if (lines.length === 0) {
      console.log("  (no changes)");
    } else {
      for (const line of lines) console.log(`  - ${line}`);
    }
  }
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runInstaller().catch((err) => {
    console.error("ERROR: " + (err?.message || err));
    process.exit(1);
  });
}
