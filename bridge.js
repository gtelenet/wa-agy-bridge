import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestWaWebVersion,
  getContentType,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import dotenv from "dotenv";
import pino from "pino";
import qrcode from "qrcode-terminal";
import { startDashboardServer } from "./dashboard.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, ".env") });

const AUTH_DIR = path.join(__dirname, "auth_info");
const SESSIONS_FILE = path.join(__dirname, "sessions.json");
const PID_FILE = path.join(__dirname, ".bridge.pid");
const BOT_SIGNATURE = "🤖 *Ai Bondu*";
const LEGACY_BOT_HEADER = "🤖 *Antigravity*";
const botLabel = (process.env.BOT_LABEL || "").trim();
const BOT_HEADER = botLabel ? `${BOT_SIGNATURE} [${botLabel}]` : BOT_SIGNATURE;
const MAX_WA_CHUNK = 3800;
const STREAM_EDIT_INTERVAL_MS = 2800;
const MAX_MEDIA_BYTES = 64 * 1024 * 1024; // 64 MB safety cap for outgoing uploads

const silentLogger = pino({ level: "silent" });

// ---------------------------------------------------------------------------
// Configuration & CLI Discovery
// ---------------------------------------------------------------------------

function resolveAgyBin() {
  if (process.env.AGY_BIN && fs.existsSync(process.env.AGY_BIN)) {
    return process.env.AGY_BIN;
  }
  const candidates = [
    path.join(os.homedir(), ".gemini", "bin", "agy.exe"),
    path.join(os.homedir(), ".local", "bin", "agy"),
    path.join(os.homedir(), ".gemini", "bin", "agy"),
    path.join(os.homedir(), "AppData", "Local", "agy", "bin", "agy.exe"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return "agy";
}

const AGY_BIN = resolveAgyBin();
const defaultWorkspace = path.resolve(
  process.env.WORKSPACE_DIR || path.join(os.homedir(), ".gemini", "antigravity", "scratch")
);
const defaultMode = (process.env.PERMISSION_MODE || "full").toLowerCase();
const defaultModel = (process.env.AGY_MODEL || "").trim();
const defaultEffort = (process.env.AGY_EFFORT || "").trim();
const defaultStreamProgress = (process.env.STREAM_PROGRESS || "true").toLowerCase() !== "false";
const triggerPrefix = (process.env.TRIGGER_PREFIX || "").trim();
const ignorePrefixes = (process.env.IGNORE_PREFIXES || "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const printTimeout = (process.env.PRINT_TIMEOUT || "15m").trim();
const dashboardPort = Number.parseInt(
  process.env.PORT || process.env.DASHBOARD_PORT || "3847",
  10
);
const dashboardHost = (process.env.DASHBOARD_HOST || "127.0.0.1").trim();
const dashboardPassword = (process.env.DASHBOARD_PASSWORD || "").trim();
const pairingPhone = (process.env.PAIRING_PHONE || "").replace(/\D/g, "");

const allowedNumbers = new Set(
  (process.env.ALLOWED_NUMBERS || "")
    .split(",")
    .map((s) => s.replace(/\D/g, ""))
    .filter(Boolean)
);

// ---------------------------------------------------------------------------
// State & Dashboard Telemetry
// ---------------------------------------------------------------------------

const bridgeState = {
  version: "2.0.0",
  startedAt: new Date().toISOString(),
  connection: "starting",
  accountNumber: null,
  qrText: null,
  pairingCode: null,
  agyBin: AGY_BIN,
  defaultWorkspace,
  logs: [],
};

function logEvent(level, message) {
  const entry = {
    time: new Date().toISOString(),
    level,
    message,
  };
  bridgeState.logs.unshift(entry);
  if (bridgeState.logs.length > 80) bridgeState.logs.pop();
  const stamp = entry.time.slice(11, 19);
  if (level === "error") {
    console.error(`[${stamp}] ❌ ${message}`);
  } else if (level === "warn") {
    console.warn(`[${stamp}] ⚠️ ${message}`);
  } else {
    console.log(`[${stamp}] ${message}`);
  }
}

function loadSessions() {
  try {
    if (fs.existsSync(SESSIONS_FILE)) {
      return JSON.parse(fs.readFileSync(SESSIONS_FILE, "utf8"));
    }
  } catch (err) {
    logEvent("warn", `Could not parse sessions.json, starting fresh: ${err.message}`);
  }
  return {};
}

function saveSessions(data) {
  fs.writeFileSync(SESSIONS_FILE, JSON.stringify(data, null, 2), "utf8");
}

const sessions = loadSessions();
const sentMessageIds = new Set();
const activeRuns = new Map(); // jid -> { child, startedAt, promptPreview, toolCount, lastActivity, cancelled }
const messageQueues = new Map(); // jid -> Array<{ promptText, msg }>

function rememberSentId(id) {
  if (!id) return;
  sentMessageIds.add(id);
  if (sentMessageIds.size > 1000) {
    const oldest = sentMessageIds.values().next().value;
    sentMessageIds.delete(oldest);
  }
}

function getSession(jid) {
  if (!sessions[jid]) {
    sessions[jid] = {
      conversationId: null,
      workspace: defaultWorkspace,
      mode: defaultMode,
      model: defaultModel,
      effort: defaultEffort,
      streamProgress: defaultStreamProgress,
      lastPromptPreview: "",
      history: [],
      updatedAt: new Date().toISOString(),
    };
  } else {
    // Upgrade v1 session objects non-destructively
    const s = sessions[jid];
    if (!s.workspace) s.workspace = defaultWorkspace;
    if (!s.mode) s.mode = defaultMode;
    if (s.model === undefined) s.model = defaultModel;
    if (s.effort === undefined) s.effort = defaultEffort;
    if (s.streamProgress === undefined) s.streamProgress = defaultStreamProgress;
    if (!Array.isArray(s.history)) s.history = [];
  }
  return sessions[jid];
}

function archiveCurrentThread(session, customLabel = "") {
  if (!session.conversationId) return;
  const existingIdx = session.history.findIndex((h) => h.id === session.conversationId);
  const item = {
    id: session.conversationId,
    label: (customLabel || session.lastPromptPreview || "Conversation").slice(0, 70),
    workspace: session.workspace,
    savedAt: new Date().toISOString(),
  };
  if (existingIdx !== -1) {
    session.history.splice(existingIdx, 1);
  }
  session.history.unshift(item);
  if (session.history.length > 20) session.history.length = 20;
}

// ---------------------------------------------------------------------------
// WhatsApp Helpers (Unwrapping, Text, Media, Reactions, Edits)
// ---------------------------------------------------------------------------

function stripJidUser(jid = "") {
  return jid.split("@")[0].split(":")[0];
}

function unwrapMessage(message) {
  if (!message) return null;
  if (message.ephemeralMessage?.message) return unwrapMessage(message.ephemeralMessage.message);
  if (message.viewOnceMessage?.message) return unwrapMessage(message.viewOnceMessage.message);
  if (message.viewOnceMessageV2?.message) return unwrapMessage(message.viewOnceMessageV2.message);
  if (message.documentWithCaptionMessage?.message) {
    return unwrapMessage(message.documentWithCaptionMessage.message);
  }
  return message;
}

function extractText(rawMessage) {
  const m = unwrapMessage(rawMessage);
  if (!m) return "";
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ""
  ).trim();
}

function extractContextInfo(rawMessage) {
  const m = unwrapMessage(rawMessage);
  if (!m) return null;
  const type = getContentType(m);
  return type && m[type]?.contextInfo ? m[type].contextInfo : null;
}

function detectMediaPayload(rawMessage) {
  const m = unwrapMessage(rawMessage);
  if (!m) return null;
  if (m.imageMessage) {
    return { kind: "image", mime: m.imageMessage.mimetype || "image/jpeg", ext: "jpg", node: m.imageMessage };
  }
  if (m.audioMessage) {
    const isVoice = Boolean(m.audioMessage.ptt);
    return {
      kind: isVoice ? "voice" : "audio",
      mime: m.audioMessage.mimetype || "audio/ogg",
      ext: m.audioMessage.mimetype?.includes("mp4") ? "m4a" : "ogg",
      node: m.audioMessage,
    };
  }
  if (m.videoMessage) {
    return { kind: "video", mime: m.videoMessage.mimetype || "video/mp4", ext: "mp4", node: m.videoMessage };
  }
  if (m.documentMessage) {
    const origName = m.documentMessage.fileName || "document.bin";
    return {
      kind: "document",
      mime: m.documentMessage.mimetype || "application/octet-stream",
      fileName: origName,
      ext: path.extname(origName).slice(1) || "bin",
      node: m.documentMessage,
    };
  }
  return null;
}

function sanitizeFileName(name) {
  return name.replace(/[<>:"/\\|?*\x00-\x1F]/g, "_").slice(0, 100);
}

async function saveIncomingMedia(sock, fullMsg, mediaInfo, workspaceDir) {
  const inboxDir = path.join(workspaceDir, ".wa_inbox");
  fs.mkdirSync(inboxDir, { recursive: true });

  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 15);
  const baseName = mediaInfo.fileName
    ? sanitizeFileName(mediaInfo.fileName)
    : `${mediaInfo.kind}_${stamp}.${mediaInfo.ext}`;
  const targetPath = path.join(inboxDir, `${stamp}_${baseName}`);

  const buffer = await downloadMediaMessage(
    fullMsg,
    "buffer",
    {},
    {
      logger: silentLogger,
      reuploadRequest: sock.updateMediaMessage,
    }
  );

  fs.writeFileSync(targetPath, buffer);
  return targetPath;
}

function guessMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".mp4": "video/mp4",
    ".mov": "video/quicktime",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".pdf": "application/pdf",
    ".zip": "application/zip",
    ".json": "application/json",
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".csv": "text/csv",
    ".py": "text/x-python",
    ".js": "text/javascript",
    ".ts": "text/typescript",
    ".html": "text/html",
  };
  return map[ext] || "application/octet-stream";
}

async function sendLocalFileToWhatsApp(sock, jid, rawFilePath, caption = "", quotedMsg = undefined) {
  const resolved = path.resolve(rawFilePath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error(`File not found: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (stat.size > MAX_MEDIA_BYTES) {
    throw new Error(`File exceeds 64 MB limit (${(stat.size / 1024 / 1024).toFixed(1)} MB): ${resolved}`);
  }

  const buffer = fs.readFileSync(resolved);
  const mime = guessMimeType(resolved);
  const fileName = path.basename(resolved);
  const formattedCaption = caption ? `${BOT_HEADER}\n${caption}` : `${BOT_HEADER}\n📎 \`${fileName}\``;

  let payload;
  if (mime.startsWith("image/") && mime !== "image/gif") {
    payload = { image: buffer, mimetype: mime, caption: formattedCaption };
  } else if (mime.startsWith("video/")) {
    payload = { video: buffer, mimetype: mime, caption: formattedCaption };
  } else if (mime.startsWith("audio/")) {
    payload = { audio: buffer, mimetype: mime, ptt: false };
  } else {
    payload = { document: buffer, mimetype: mime, fileName, caption: formattedCaption };
  }

  const sent = await sock.sendMessage(jid, payload, quotedMsg ? { quoted: quotedMsg } : undefined);
  rememberSentId(sent?.key?.id);
}

function splitMessage(text, maxLen = MAX_WA_CHUNK) {
  if (text.length <= maxLen) return [text];
  const chunks = [];
  let remaining = text;
  while (remaining.length > maxLen) {
    let splitIdx = remaining.lastIndexOf("\n", maxLen);
    if (splitIdx < maxLen * 0.4) splitIdx = maxLen;
    chunks.push(remaining.slice(0, splitIdx));
    remaining = remaining.slice(splitIdx).trimStart();
  }
  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

async function sendBotReply(sock, jid, body, quotedMsg, existingLiveKey = null) {
  const chunks = splitMessage(body);
  for (let i = 0; i < chunks.length; i++) {
    const prefix =
      chunks.length > 1 ? `${BOT_HEADER} (${i + 1}/${chunks.length})\n` : `${BOT_HEADER}\n`;
    const fullText = `${prefix}${chunks[i]}`;

    if (i === 0 && existingLiveKey) {
      try {
        const edited = await sock.sendMessage(jid, { text: fullText, edit: existingLiveKey });
        rememberSentId(edited?.key?.id);
        continue;
      } catch {
        // Fallback to sending a fresh message if message edit fails
      }
    }

    const sent = await sock.sendMessage(
      jid,
      { text: fullText },
      i === 0 && quotedMsg ? { quoted: quotedMsg } : undefined
    );
    rememberSentId(sent?.key?.id);
  }
}

async function editBotMessage(sock, jid, targetKey, body) {
  try {
    const edited = await sock.sendMessage(jid, {
      text: `${BOT_HEADER}\n${body}`,
      edit: targetKey,
    });
    rememberSentId(edited?.key?.id);
    return true;
  } catch {
    return false;
  }
}

async function reactToMessage(sock, jid, key, emoji) {
  try {
    await sock.sendMessage(jid, { react: { text: emoji, key } });
  } catch {
    // Non-fatal
  }
}

// Extract [[SEND_FILE:path]] tags emitted by Antigravity so files auto-deliver to WhatsApp
function extractSendFileDirectives(text, workspaceDir) {
  const files = [];
  const cleaned = text
    .replace(/\[\[SEND_FILE:([^\]]+)\]\]/gi, (_, rawPath) => {
      const trimmed = rawPath.trim().replace(/^["']|["']$/g, "");
      const abs = path.isAbsolute(trimmed) ? trimmed : path.resolve(workspaceDir, trimmed);
      files.push(abs);
      return "";
    })
    .trim();
  return { cleaned, files };
}

// ---------------------------------------------------------------------------
// Antigravity Streaming Runner (--output-format stream-json)
// ---------------------------------------------------------------------------

function describeToolStep(step) {
  const name = step.tool_name || step.tool_info?.name || "tool";
  const params = step.tool_info?.parameters || {};

  if (name === "run_command" && params.CommandLine) {
    const cmd = String(params.CommandLine).replace(/\s+/g, " ").slice(0, 60);
    return `💻 \`${cmd}\``;
  }
  if ((name === "write_file" || name === "write_to_file" || name === "edit_file") && params.Path) {
    return `📝 Editing \`${path.basename(String(params.Path))}\``;
  }
  if (name === "read_file" && params.Path) {
    return `📖 Reading \`${path.basename(String(params.Path))}\``;
  }
  if (name === "search_web" && params.query) {
    return `🌐 Searching \`${String(params.query).slice(0, 45)}\``;
  }
  if (step.subagent_info?.subagents?.length) {
    const roles = step.subagent_info.subagents.map((s) => s.role || s.type_name).join(", ");
    return `🕵️ Subagent: ${roles}`;
  }
  return `🔧 \`${name}\``;
}

function runAntigravityStreaming(jid, promptText, session, onProgress) {
  return new Promise((resolve, reject) => {
    const args = ["-p", promptText, "--output-format", "stream-json"];

    if (session.conversationId) {
      args.push("--conversation", session.conversationId);
    }

    if (session.mode === "full") {
      args.push("--dangerously-skip-permissions");
    } else if (session.mode === "plan") {
      args.push("--mode", "plan");
    } else if (session.mode === "accept-edits") {
      args.push("--mode", "accept-edits");
    } else {
      args.push("--mode", "auto");
    }

    if (session.model) {
      args.push("--model", session.model);
    }
    if (session.effort) {
      args.push("--effort", session.effort);
    }
    if (printTimeout) {
      args.push("--print-timeout", printTimeout);
    }

    const cwd = fs.existsSync(session.workspace) ? session.workspace : defaultWorkspace;
    fs.mkdirSync(cwd, { recursive: true });

    const { WA_AUTH_GZIP_B64, WA_AUTH_BASE64, ...cleanEnv } = process.env;
    const child = spawn(AGY_BIN, args, {
      cwd,
      env: cleanEnv,
      windowsHide: true,
    });

    const runInfo = {
      child,
      startedAt: Date.now(),
      promptPreview: promptText.slice(0, 80),
      toolCount: 0,
      recentTools: [],
      streamedText: "",
      lastActivity: "Starting Ai Bondu...",
      cancelled: false,
    };
    activeRuns.set(jid, runInfo);

    let finalResult = null;
    let stderr = "";
    const seenStepTools = new Set();

    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const evt = JSON.parse(trimmed);
        if (evt.event === "init" && evt.conversation_id) {
          session.conversationId = evt.conversation_id;
          session.updatedAt = new Date().toISOString();
          saveSessions(sessions);
        } else if (evt.event === "step_update" && evt.step_update) {
          const su = evt.step_update;
          if (su.conversation_id && !session.conversationId) {
            session.conversationId = su.conversation_id;
            saveSessions(sessions);
          }
          if (su.step_type === "tool" || su.subagent_info) {
            const label = describeToolStep(su);
            runInfo.lastActivity = label;
            if (!seenStepTools.has(su.step_index)) {
              seenStepTools.add(su.step_index);
              runInfo.toolCount += 1;
              runInfo.recentTools.push(label);
              if (runInfo.recentTools.length > 4) runInfo.recentTools.shift();
            }
            onProgress?.(runInfo);
          } else if (su.step_type === "agent_response" && su.text_delta) {
            runInfo.streamedText += su.text_delta;
            runInfo.lastActivity = "✍️ Writing response...";
            onProgress?.(runInfo);
          }
        } else if (evt.event === "result" && evt.result) {
          finalResult = evt.result;
        }
      } catch {
        // Non-JSON stdout line fallback
        runInfo.streamedText += `${trimmed}\n`;
      }
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      activeRuns.delete(jid);
      reject(err);
    });

    child.on("close", (code) => {
      activeRuns.delete(jid);
      resolve({
        result: finalResult,
        streamedText: runInfo.streamedText.trim(),
        toolCount: runInfo.toolCount,
        durationSec: (Date.now() - runInfo.startedAt) / 1000,
        cancelled: runInfo.cancelled,
        code,
        stderr: stderr.trim(),
      });
    });
  });
}

function fetchAvailableModels() {
  return new Promise((resolve) => {
    const child = spawn(AGY_BIN, ["models"], { env: process.env, windowsHide: true });
    let out = "";
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.on("error", () => resolve([]));
    child.on("close", () => {
      const models = out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("Fetching"))
        .map((l) => {
          const [slug, ...labelParts] = l.split(/\t+/);
          return { slug: slug.trim(), label: labelParts.join(" ").trim() || slug.trim() };
        });
      resolve(models);
    });
  });
}

// ---------------------------------------------------------------------------
// Slash Commands (Instant Execution — Even While Tasks Are Running)
// ---------------------------------------------------------------------------

async function handleSlashCommand(sock, jid, cmdLine, msg, session) {
  const [cmdRaw, ...rest] = cmdLine.trim().split(/\s+/);
  const cmd = cmdRaw.toLowerCase();
  const arg = rest.join(" ").trim();

  if (cmd === "/help") {
    await sendBotReply(
      sock,
      jid,
      [
        "*WhatsApp ↔ Ai Bondu Bridge v2.0*",
        "",
        "*Conversations*",
        "• `/new [label]` — Save current chat & start a fresh thread",
        "• `/history` — List saved conversations",
        "• `/resume <#|id>` — Switch back to a saved conversation",
        "",
        "*Workspace & Files*",
        "• `/cd <path>` — Switch working directory",
        "• `/ls [subpath]` — List files in current workspace",
        "• `/send <filepath>` — Upload a file/image from your PC to WhatsApp",
        "• _(Tip: Send any photo, voice note, PDF, or file directly to analyze it!)_",
        "",
        "*Model & Execution*",
        "• `/status` — Show live state, workspace, model, and queue",
        "• `/model [slug|default]` — View or switch AI model",
        "• `/models` — List all available Antigravity models",
        "• `/effort <low|medium|high|xhigh|max|default>` — Set reasoning effort",
        "• `/mode <full|auto|accept-edits|plan>` — Set tool permissions",
        "• `/stream <on|off>` — Toggle live progress edits in WhatsApp",
        "",
        "*Task Control*",
        "• `/queue` — View queued prompts",
        "• `/clearqueue` — Clear pending queued prompts",
        "• `/stop` — Cancel the currently running task",
      ].join("\n"),
      msg
    );
    return true;
  }

  if (cmd === "/new" || cmd === "/reset") {
    archiveCurrentThread(session, arg);
    session.conversationId = null;
    session.lastPromptPreview = "";
    saveSessions(sessions);
    await sendBotReply(
      sock,
      jid,
      "✨ Started a fresh conversation thread (previous thread saved in `/history`).",
      msg
    );
    return true;
  }

  if (cmd === "/history") {
    if (!session.history.length && !session.conversationId) {
      await sendBotReply(sock, jid, "No conversation history saved yet.", msg);
      return true;
    }
    const lines = ["*Recent Conversations:*"];
    if (session.conversationId) {
      lines.push(
        `• *Active:* \`${session.conversationId.slice(0, 8)}…\` — ${
          session.lastPromptPreview || "(current)"
        }`
      );
    }
    session.history.slice(0, 10).forEach((h, idx) => {
      lines.push(`*${idx + 1}.* \`${h.id.slice(0, 8)}…\` — ${h.label}`);
    });
    lines.push("\nReply `/resume 1` (or full ID) to switch back.");
    await sendBotReply(sock, jid, lines.join("\n"), msg);
    return true;
  }

  if (cmd === "/resume") {
    if (!arg) {
      await sendBotReply(sock, jid, "Usage: `/resume <number>` (from `/history`) or `/resume <conversation_id>`", msg);
      return true;
    }
    let target = null;
    const num = Number.parseInt(arg, 10);
    if (!Number.isNaN(num) && num >= 1 && num <= session.history.length) {
      target = session.history[num - 1];
    } else {
      target = session.history.find((h) => h.id === arg || h.id.startsWith(arg)) || {
        id: arg,
        label: "Resumed conversation",
        workspace: session.workspace,
      };
    }
    archiveCurrentThread(session);
    session.conversationId = target.id;
    session.lastPromptPreview = target.label || "";
    if (target.workspace && fs.existsSync(target.workspace)) {
      session.workspace = target.workspace;
    }
    saveSessions(sessions);
    await sendBotReply(
      sock,
      jid,
      `🔄 Resumed conversation \`${target.id}\`\nWorkspace: \`${session.workspace}\``,
      msg
    );
    return true;
  }

  if (cmd === "/status") {
    const active = activeRuns.get(jid);
    const queue = messageQueues.get(jid) || [];
    const elapsed = active ? `${((Date.now() - active.startedAt) / 1000).toFixed(0)}s` : null;
    await sendBotReply(
      sock,
      jid,
      [
        `*Status:* ${active ? `Running (${elapsed}) — ${active.lastActivity}` : "Idle"}`,
        `*Queued Prompts:* ${queue.length}`,
        `*Conversation ID:* ${session.conversationId || "(new thread on next message)"}`,
        `*Workspace:* \`${session.workspace}\``,
        `*Permission Mode:* \`${session.mode}\``,
        `*Model:* \`${session.model || "default"}\``,
        `*Effort:* \`${session.effort || "default"}\``,
        `*Live Streaming:* \`${session.streamProgress ? "on" : "off"}\``,
        ...(dashboardPort > 0 ? [`*Local Dashboard:* http://127.0.0.1:${dashboardPort}`] : []),
      ].join("\n"),
      msg
    );
    return true;
  }

  if (cmd === "/cd") {
    if (!arg) {
      await sendBotReply(
        sock,
        jid,
        `Current workspace:\n\`${session.workspace}\`\n\nUsage: \`/cd C:/path/to/project\``,
        msg
      );
      return true;
    }
    const resolved = path.isAbsolute(arg) ? path.resolve(arg) : path.resolve(session.workspace, arg);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      await sendBotReply(sock, jid, `❌ Directory does not exist:\n\`${resolved}\``, msg);
      return true;
    }
    session.workspace = resolved;
    saveSessions(sessions);
    await sendBotReply(sock, jid, `📁 Workspace updated to:\n\`${resolved}\``, msg);
    return true;
  }

  if (cmd === "/ls") {
    const targetDir = arg
      ? path.isAbsolute(arg)
        ? path.resolve(arg)
        : path.resolve(session.workspace, arg)
      : session.workspace;
    if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
      await sendBotReply(sock, jid, `❌ Directory not found:\n\`${targetDir}\``, msg);
      return true;
    }
    const entries = fs.readdirSync(targetDir, { withFileTypes: true }).slice(0, 50);
    const formatted = entries.map((e) => (e.isDirectory() ? `📁 ${e.name}/` : `📄 ${e.name}`));
    await sendBotReply(
      sock,
      jid,
      `*Contents of* \`${targetDir}\`:\n${formatted.join("\n") || "_(empty directory)_"}`,
      msg
    );
    return true;
  }

  if (cmd === "/send") {
    if (!arg) {
      await sendBotReply(sock, jid, "Usage: `/send <filepath>` (relative to workspace or absolute path)", msg);
      return true;
    }
    const targetFile = path.isAbsolute(arg) ? arg : path.resolve(session.workspace, arg);
    try {
      await sendLocalFileToWhatsApp(sock, jid, targetFile, "", msg);
    } catch (err) {
      await sendBotReply(sock, jid, `❌ ${err.message}`, msg);
    }
    return true;
  }

  if (cmd === "/models") {
    await reactToMessage(sock, jid, msg.key, "⏳");
    const models = await fetchAvailableModels();
    await reactToMessage(sock, jid, msg.key, "✅");
    if (!models.length) {
      await sendBotReply(sock, jid, "Could not fetch model list from `agy models`.", msg);
      return true;
    }
    const lines = ["*Available Models:*", ...models.map((m) => `• \`${m.slug}\` — ${m.label}`)];
    lines.push("\nSwitch with `/model <slug>` or reset with `/model default`.");
    await sendBotReply(sock, jid, lines.join("\n"), msg);
    return true;
  }

  if (cmd === "/model") {
    if (!arg) {
      await sendBotReply(
        sock,
        jid,
        `Current model: \`${session.model || "default"}\`\nUse \`/models\` to list slugs or \`/model default\` to reset.`,
        msg
      );
      return true;
    }
    session.model = arg.toLowerCase() === "default" ? "" : arg;
    saveSessions(sessions);
    await sendBotReply(sock, jid, `🧠 Model set to \`${session.model || "default"}\`.`, msg);
    return true;
  }

  if (cmd === "/effort") {
    const valid = ["low", "medium", "high", "xhigh", "max", "default"];
    const next = arg.toLowerCase();
    if (!valid.includes(next)) {
      await sendBotReply(
        sock,
        jid,
        `Current effort: \`${session.effort || "default"}\`\nChoose one of: ${valid.map((v) => `\`${v}\``).join(", ")}`,
        msg
      );
      return true;
    }
    session.effort = next === "default" ? "" : next;
    saveSessions(sessions);
    await sendBotReply(sock, jid, `⚡ Effort set to \`${session.effort || "default"}\`.`, msg);
    return true;
  }

  if (cmd === "/mode") {
    const valid = ["full", "auto", "accept-edits", "plan"];
    const next = arg.toLowerCase();
    if (!valid.includes(next)) {
      await sendBotReply(
        sock,
        jid,
        `Current mode: *${session.mode}*\nChoose one of: ${valid.map((m) => `\`${m}\``).join(", ")}`,
        msg
      );
      return true;
    }
    session.mode = next;
    saveSessions(sessions);
    await sendBotReply(sock, jid, `🔐 Permission mode set to *${next}*.`, msg);
    return true;
  }

  if (cmd === "/stream") {
    const next = arg.toLowerCase();
    if (next !== "on" && next !== "off") {
      await sendBotReply(
        sock,
        jid,
        `Live progress streaming is currently *${session.streamProgress ? "on" : "off"}*.\nUsage: \`/stream on\` or \`/stream off\``,
        msg
      );
      return true;
    }
    session.streamProgress = next === "on";
    saveSessions(sessions);
    await sendBotReply(sock, jid, `📡 Live progress streaming turned *${next}*.`, msg);
    return true;
  }

  if (cmd === "/queue") {
    const q = messageQueues.get(jid) || [];
    if (!q.length) {
      await sendBotReply(sock, jid, "Queue is empty.", msg);
      return true;
    }
    const list = q.map((item, idx) => `*${idx + 1}.* ${item.promptText.slice(0, 90)}`);
    await sendBotReply(sock, jid, `*Queued Prompts (${q.length}):*\n${list.join("\n")}`, msg);
    return true;
  }

  if (cmd === "/clearqueue") {
    const q = messageQueues.get(jid) || [];
    const count = q.length;
    messageQueues.set(jid, []);
    await sendBotReply(sock, jid, `🗑️ Cleared ${count} queued prompt(s).`, msg);
    return true;
  }

  if (cmd === "/stop") {
    const run = activeRuns.get(jid);
    if (run) {
      run.cancelled = true;
      run.child.kill();
      activeRuns.delete(jid);
      await sendBotReply(sock, jid, "🛑 Stopped the running Antigravity task.", msg);
    } else {
      await sendBotReply(sock, jid, "No task is currently running.", msg);
    }
    return true;
  }

  return false;
}

// ---------------------------------------------------------------------------
// Prompt Execution Pipeline & Per-Chat Sequential Queue
// ---------------------------------------------------------------------------

function buildPromptWithCapabilities(userPrompt) {
  return [
    userPrompt,
    "",
    "[WhatsApp Bridge Note: Your name is Ai Bondu. If the user explicitly asks you to send an image, screenshot, PDF, or file back to their WhatsApp chat, include the tag [[SEND_FILE:C:/absolute/path/to/file]] on its own line in your reply and the bridge will upload it automatically.]",
  ].join("\n");
}

function formatProgressCard(runInfo) {
  const elapsed = ((Date.now() - runInfo.startedAt) / 1000).toFixed(0);
  const lines = [`⏳ _Working (${elapsed}s)..._`];
  if (runInfo.recentTools.length > 0) {
    lines.push("", ...runInfo.recentTools.map((t) => `• ${t}`));
  } else {
    lines.push(`• ${runInfo.lastActivity}`);
  }
  if (runInfo.streamedText) {
    const preview = runInfo.streamedText.trim().slice(-500);
    lines.push("", "────────────", preview);
  }
  return lines.join("\n");
}

async function executeSingleTurn(sock, jid, promptText, msg, displayPreview) {
  const session = getSession(jid);
  session.lastPromptPreview = (displayPreview || promptText).replace(/\s+/g, " ").slice(0, 70);
  session.updatedAt = new Date().toISOString();
  saveSessions(sessions);

  logEvent("info", `[Prompt] ${session.lastPromptPreview}`);
  await reactToMessage(sock, jid, msg.key, "⏳");

  // Keep WhatsApp "typing..." indicator alive while running
  sock.sendPresenceUpdate("composing", jid).catch(() => {});
  const typingTimer = setInterval(() => {
    sock.sendPresenceUpdate("composing", jid).catch(() => {});
  }, 10000);

  let liveMsgKey = null;
  let lastEditAt = 0;
  let editInFlight = false;

  // Create live status bubble if streaming is enabled
  if (session.streamProgress) {
    try {
      const sent = await sock.sendMessage(
        jid,
        { text: `${BOT_HEADER}\n⏳ _Thinking..._` },
        { quoted: msg }
      );
      if (sent?.key?.id) {
        rememberSentId(sent.key.id);
        liveMsgKey = sent.key;
        lastEditAt = Date.now();
      }
    } catch {
      liveMsgKey = null;
    }
  }

  const handleProgress = (runInfo) => {
    if (!liveMsgKey || editInFlight) return;
    const now = Date.now();
    if (now - lastEditAt < STREAM_EDIT_INTERVAL_MS) return;
    lastEditAt = now;
    editInFlight = true;
    editBotMessage(sock, jid, liveMsgKey, formatProgressCard(runInfo)).finally(() => {
      editInFlight = false;
    });
  };

  try {
    const outcome = await runAntigravityStreaming(
      jid,
      buildPromptWithCapabilities(promptText),
      session,
      handleProgress
    );

    clearInterval(typingTimer);
    sock.sendPresenceUpdate("paused", jid).catch(() => {});

    if (outcome.cancelled) {
      await reactToMessage(sock, jid, msg.key, "🛑");
      if (liveMsgKey) {
        await editBotMessage(sock, jid, liveMsgKey, "🛑 _Task cancelled by user._");
      }
      return;
    }

    const res = outcome.result;
    if (res?.conversation_id) {
      session.conversationId = res.conversation_id;
      saveSessions(sessions);
    }

    const rawAnswer = (res?.response || outcome.streamedText || "").trim();
    const { cleaned, files } = extractSendFileDirectives(rawAnswer, session.workspace);
    const statsFooter = `\n\n_⏱️ ${outcome.durationSec.toFixed(1)}s${
      outcome.toolCount ? ` · 🔧 ${outcome.toolCount} tool${outcome.toolCount === 1 ? "" : "s"}` : ""
    }_`;

    if (res && res.status === "SUCCESS") {
      await reactToMessage(sock, jid, msg.key, "✅");
      const finalBody = `${cleaned || "(Completed)"}${statsFooter}`;
      await sendBotReply(sock, jid, finalBody, msg, liveMsgKey);
    } else if (!res && outcome.code === 0 && cleaned) {
      await reactToMessage(sock, jid, msg.key, "✅");
      await sendBotReply(sock, jid, `${cleaned}${statsFooter}`, msg, liveMsgKey);
    } else {
      await reactToMessage(sock, jid, msg.key, "❌");
      const errDetail = (res?.error || cleaned || outcome.stderr || `Exited with code ${outcome.code}`).trim();
      await sendBotReply(
        sock,
        jid,
        `⚠️ *Run failed (${res?.status || `code ${outcome.code}`})*\n${errDetail}`,
        msg,
        liveMsgKey
      );
    }

    // Upload any files requested via [[SEND_FILE:...]]
    for (const filePath of files) {
      try {
        await sendLocalFileToWhatsApp(sock, jid, filePath, "", msg);
        logEvent("info", `[Sent File] ${filePath}`);
      } catch (fileErr) {
        await sendBotReply(sock, jid, `⚠️ Could not attach file \`${filePath}\`: ${fileErr.message}`, msg);
      }
    }
  } catch (err) {
    clearInterval(typingTimer);
    sock.sendPresenceUpdate("paused", jid).catch(() => {});
    await reactToMessage(sock, jid, msg.key, "❌");
    logEvent("error", `CLI execution failed: ${err.message}`);
    await sendBotReply(sock, jid, `❌ *Failed to launch Antigravity CLI:*\n${err.message}`, msg, liveMsgKey);
  }
}

async function enqueueOrRunPrompt(sock, jid, promptText, msg, displayPreview) {
  if (activeRuns.has(jid)) {
    const q = messageQueues.get(jid) || [];
    q.push({ promptText, msg, displayPreview });
    messageQueues.set(jid, q);
    await reactToMessage(sock, jid, msg.key, "📥");
    await sendBotReply(
      sock,
      jid,
      `📥 *Queued (#${q.length})* — will run right after the active task.\n_(Send \`/clearqueue\` or \`/stop\` anytime.)_`,
      msg
    );
    return;
  }

  await executeSingleTurn(sock, jid, promptText, msg, displayPreview);

  // Drain queued prompts sequentially
  while ((messageQueues.get(jid) || []).length > 0) {
    const q = messageQueues.get(jid);
    const nextItem = q.shift();
    if (!nextItem) break;
    await executeSingleTurn(sock, jid, nextItem.promptText, nextItem.msg, nextItem.displayPreview);
  }
}

// ---------------------------------------------------------------------------
// Authorization & Message Ingestion (Including Media + Quoted Context)
// ---------------------------------------------------------------------------

function isAuthorizedMessage(sock, msg) {
  const remoteJid = msg.key.remoteJid || "";
  if (
    !remoteJid ||
    remoteJid === "status@broadcast" ||
    remoteJid.endsWith("@g.us") ||
    remoteJid.endsWith("@newsletter")
  ) {
    return false;
  }

  const myNum = stripJidUser(sock.user?.id || "");
  const myLid = stripJidUser(sock.user?.lid || "");
  const candidates = [remoteJid, msg.key.remoteJidAlt || ""].map(stripJidUser).filter(Boolean);

  const isSelfChat = candidates.some(
    (u) => (myNum && u === myNum) || (myLid && u === myLid)
  );

  if (isSelfChat && msg.key.fromMe) {
    return true;
  }

  if (!msg.key.fromMe && allowedNumbers.size > 0) {
    for (const c of candidates) {
      const digits = c.replace(/\D/g, "");
      if (allowedNumbers.has(digits)) {
        return true;
      }
    }
  }

  return false;
}

async function buildIncomingPrompt(sock, msg, session) {
  let text = extractText(msg.message);
  if (text.startsWith(BOT_SIGNATURE) || text.startsWith(LEGACY_BOT_HEADER)) return null;

  if (ignorePrefixes.length > 0 && text) {
    const lower = text.toLowerCase();
    if (ignorePrefixes.some((p) => lower === p || lower.startsWith(`${p} `) || lower.startsWith(`${p}\n`))) {
      return null;
    }
  }

  if (triggerPrefix) {
    const lower = text.toLowerCase();
    const p = triggerPrefix.toLowerCase();
    if (!(lower === p || lower.startsWith(`${p} `) || lower.startsWith(`${p}\n`))) {
      return null;
    }
    text = text.slice(triggerPrefix.length).trim();
  }

  const mediaInfo = detectMediaPayload(msg.message);
  const ctxInfo = extractContextInfo(msg.message);
  const quotedRaw = ctxInfo?.quotedMessage ? unwrapMessage(ctxInfo.quotedMessage) : null;
  const quotedText = quotedRaw ? extractText(quotedRaw) : "";

  if (!text && !mediaInfo) return null;

  // Slash commands run directly without media wrapping
  if (text.startsWith("/") && !mediaInfo) {
    return { isCommand: true, text };
  }

  const parts = [];
  let displayPreview = text;

  // Save incoming media (image, voice note, audio, video, PDF/document)
  if (mediaInfo) {
    try {
      const savedPath = await saveIncomingMedia(sock, msg, mediaInfo, session.workspace);
      logEvent("info", `[Received ${mediaInfo.kind}] Saved to ${savedPath}`);
      if (mediaInfo.kind === "voice" || mediaInfo.kind === "audio") {
        parts.push(
          `The user sent a WhatsApp ${mediaInfo.kind} message saved locally at: ${savedPath} (${mediaInfo.mime}).`,
          `Use read_file on "${savedPath}" to listen to / transcribe the audio, then directly fulfill what the user asked.`
        );
        displayPreview = text || `[Voice message: ${path.basename(savedPath)}]`;
      } else {
        parts.push(
          `The user attached a WhatsApp ${mediaInfo.kind} file saved locally at: ${savedPath} (${mediaInfo.mime}).`,
          `Inspect "${savedPath}" with read_file as needed.`
        );
        displayPreview = text || `[${mediaInfo.kind}: ${path.basename(savedPath)}]`;
      }
    } catch (err) {
      parts.push(`(Note: Failed to download attached WhatsApp ${mediaInfo.kind}: ${err.message})`);
    }
  }

  // Include quoted message context if user replied to an earlier message (excluding bot's own giant header if desired)
  if (quotedText && !text.startsWith("/")) {
    const cleanQuoted = quotedText.replace(BOT_SIGNATURE, "").replace(LEGACY_BOT_HEADER, "").trim().slice(0, 1500);
    if (cleanQuoted) {
      parts.push(`Quoted WhatsApp message context:\n"""\n${cleanQuoted}\n"""`);
    }
  }

  if (text) {
    parts.push(parts.length > 0 ? `User message:\n${text}` : text);
  } else if (mediaInfo && mediaInfo.kind !== "voice" && mediaInfo.kind !== "audio") {
    parts.push("Analyze this attached file and summarize or help with its contents.");
  }

  return {
    isCommand: false,
    promptText: parts.join("\n\n"),
    displayPreview,
  };
}

// ---------------------------------------------------------------------------
// Resilient Socket Connection Loop & Graceful Shutdown
// ---------------------------------------------------------------------------

let currentSock = null;
let reconnectAttempt = 0;
let reconnectTimer = null;

const FALLBACK_WA_VERSION = (process.env.WA_WEB_VERSION || "2,3000,1056616254")
  .split(",")
  .map((n) => Number.parseInt(n.trim(), 10));

async function connectWhatsApp() {
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  fs.mkdirSync(defaultWorkspace, { recursive: true });

  // Clean up previous socket listeners before creating a new socket
  if (currentSock) {
    try {
      currentSock.ev.removeAllListeners();
      currentSock.ws?.close();
    } catch {
      // Ignore cleanup errors
    }
    currentSock = null;
  }

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let version = FALLBACK_WA_VERSION;
  try {
    const latest = await fetchLatestWaWebVersion();
    if (latest?.isLatest && Array.isArray(latest.version)) {
      version = latest.version;
    }
  } catch {
    // Keep FALLBACK_WA_VERSION on cloud datacenter IPs where sw.js is filtered
  }

  bridgeState.connection = "connecting";

  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    logger: silentLogger,
    syncFullHistory: false,
  });
  currentSock = sock;

  sock.ev.on("creds.update", saveCreds);

  // Optional 8-digit phone pairing code if unauthenticated and PAIRING_PHONE is set
  if (!sock.authState.creds.registered && pairingPhone) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(pairingPhone);
        bridgeState.pairingCode = code;
        logEvent("info", `WhatsApp Pairing Code for +${pairingPhone}: ${code}`);
      } catch (err) {
        logEvent("warn", `Could not request pairing code: ${err.message}`);
      }
    }, 3000);
  }

  sock.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      bridgeState.connection = "awaiting_qr";
      bridgeState.qrText = qr;
      console.log("\n========================================================");
      console.log(" Scan this QR code in WhatsApp -> Linked Devices:");
      if (dashboardPort > 0) {
        console.log(` Or scan cleanly in browser: http://127.0.0.1:${dashboardPort}`);
      }
      console.log("========================================================\n");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "open") {
      reconnectAttempt = 0;
      const myNum = stripJidUser(sock.user?.id || "");
      bridgeState.connection = "connected";
      bridgeState.accountNumber = myNum ? `+${myNum}` : "Linked";
      bridgeState.qrText = null;
      bridgeState.pairingCode = null;

      logEvent("info", `Connected to WhatsApp (${bridgeState.accountNumber})`);
      console.log(`   Antigravity CLI : ${AGY_BIN}`);
      console.log(`   Default Folder  : ${defaultWorkspace}`);
      console.log(`   Default Mode    : ${defaultMode} (Live Streaming: ${defaultStreamProgress ? "on" : "off"})`);
      if (dashboardPort > 0) {
        console.log(`   Web Dashboard   : http://127.0.0.1:${dashboardPort}`);
      }
      if (allowedNumbers.size > 0) {
        console.log(`   Authorized DMs  : Self-chat + ${[...allowedNumbers].join(", ")}`);
      } else {
        console.log("   Authorized Chat : Your WhatsApp 'Message Yourself (You)' chat only");
      }
      console.log("\nSend `/help`, a prompt, a photo, or a voice note in 'Message Yourself (You)'!\n");
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      const replaced = statusCode === DisconnectReason.connectionReplaced;

      if (loggedOut) {
        bridgeState.connection = "logged_out";
        logEvent(
          "error",
          "WhatsApp session logged out. Delete the 'auth_info' folder and restart to pair again."
        );
      } else if (replaced) {
        bridgeState.connection = "replaced";
        logEvent(
          "warn",
          "Another bridge instance connected with these credentials (code 440). Stopping this duplicate instance to avoid a reconnect loop."
        );
        process.exit(0);
      } else {
        bridgeState.connection = "reconnecting";
        reconnectAttempt += 1;
        const delayMs = Math.min(2000 * 2 ** Math.min(reconnectAttempt - 1, 4), 30000);
        logEvent("warn", `Connection closed (code ${statusCode ?? "unknown"}). Reconnecting in ${delayMs / 1000}s...`);
        clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(connectWhatsApp, delayMs);
      }
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    for (const msg of messages) {
      if (!msg.message || !msg.key?.id) continue;
      // Ignore message edits/revokes/protocol events and our own sent messages
      if (msg.message.protocolMessage || msg.message.reactionMessage) continue;
      if (sentMessageIds.has(msg.key.id)) continue;
      if (!isAuthorizedMessage(sock, msg)) continue;

      const jid = msg.key.remoteJid;
      const session = getSession(jid);

      const parsed = await buildIncomingPrompt(sock, msg, session);
      if (!parsed) continue;

      if (parsed.isCommand) {
        const handled = await handleSlashCommand(sock, jid, parsed.text, msg, session);
        if (handled) continue;
        // Unrecognized /slash command falls through to Antigravity
        await enqueueOrRunPrompt(sock, jid, parsed.text, msg, parsed.text);
      } else {
        await enqueueOrRunPrompt(sock, jid, parsed.promptText, msg, parsed.displayPreview);
      }
    }
  });
}

function acquireSingleInstanceLock() {
  try {
    if (fs.existsSync(PID_FILE)) {
      const oldPid = Number.parseInt(fs.readFileSync(PID_FILE, "utf8").trim(), 10);
      if (oldPid && oldPid !== process.pid) {
        try {
          process.kill(oldPid, "SIGTERM");
          logEvent("info", `Stopped previous bridge instance (PID ${oldPid}).`);
        } catch {
          // Process was not running
        }
      }
    }
    fs.writeFileSync(PID_FILE, String(process.pid), "utf8");
  } catch {
    // Non-fatal
  }
}

function releaseSingleInstanceLock() {
  try {
    if (fs.existsSync(PID_FILE)) {
      const recorded = Number.parseInt(fs.readFileSync(PID_FILE, "utf8").trim(), 10);
      if (recorded === process.pid) fs.unlinkSync(PID_FILE);
    }
  } catch {
    // Ignore
  }
}

// Restore WhatsApp credentials from WA_AUTH_GZIP_B64 or WA_AUTH_BASE64 if running in a fresh cloud container
function restoreCloudAuthIfProvided() {
  const gzB64 = (process.env.WA_AUTH_GZIP_B64 || "").trim();
  const rawB64 = (process.env.WA_AUTH_BASE64 || "").trim();
  if (!gzB64 && !rawB64) return;
  const credsPath = path.join(AUTH_DIR, "creds.json");
  if (fs.existsSync(credsPath)) return;
  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    const jsonStr = gzB64
      ? zlib.gunzipSync(Buffer.from(gzB64, "base64")).toString("utf8")
      : Buffer.from(rawB64, "base64").toString("utf8");
    const bundle = JSON.parse(jsonStr);
    for (const [fileName, content] of Object.entries(bundle)) {
      const safe = path.basename(fileName);
      fs.writeFileSync(path.join(AUTH_DIR, safe), content, "utf8");
    }
    logEvent("info", `Restored ${Object.keys(bundle).length} WhatsApp auth files from cloud secret.`);
  } catch (err) {
    logEvent("error", `Failed to decode cloud WhatsApp auth secret: ${err.message}`);
  }
}

// Keep Render free tier awake by periodically hitting external healthz URL
function startKeepAliveLoop() {
  const baseUrl = (process.env.KEEPALIVE_URL || process.env.RENDER_EXTERNAL_URL || "").trim().replace(/\/+$/, "");
  if (!baseUrl) return;
  const target = `${baseUrl}/healthz`;
  setInterval(() => {
    fetch(target, { headers: { "User-Agent": "wa-agy-keepalive/2.0" } }).catch(() => {});
  }, 8 * 60 * 1000);
  logEvent("info", `Keep-alive ping active -> ${target} (every 8m)`);
}

restoreCloudAuthIfProvided();
acquireSingleInstanceLock();
startKeepAliveLoop();

// Start local/cloud status dashboard if enabled
if (dashboardPort > 0) {
  startDashboardServer({
    port: dashboardPort,
    host: dashboardHost,
    password: dashboardPassword,
    getSnapshot: () => ({
      ...bridgeState,
      activeRuns: [...activeRuns.entries()].map(([jid, r]) => ({
        jid,
        elapsedSec: Math.round((Date.now() - r.startedAt) / 1000),
        promptPreview: r.promptPreview,
        toolCount: r.toolCount,
        lastActivity: r.lastActivity,
      })),
      queues: Object.fromEntries([...messageQueues.entries()].map(([k, v]) => [k, v.length])),
      sessions,
    }),
  });
}

function shutdownGracefully(signal) {
  logEvent("info", `Received ${signal}, shutting down cleanly...`);
  clearTimeout(reconnectTimer);
  releaseSingleInstanceLock();
  for (const [, run] of activeRuns) {
    try {
      run.cancelled = true;
      run.child.kill();
    } catch {
      // Ignore
    }
  }
  if (currentSock) {
    try {
      currentSock.ws?.close();
    } catch {
      // Ignore
    }
  }
  process.exit(0);
}

process.on("SIGINT", () => shutdownGracefully("SIGINT"));
process.on("SIGTERM", () => shutdownGracefully("SIGTERM"));

connectWhatsApp().catch((err) => {
  logEvent("error", `Fatal startup error: ${err.message}`);
  process.exit(1);
});
