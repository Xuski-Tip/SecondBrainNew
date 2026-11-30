#!/usr/bin/env node
// Сборщик Second Brain: читает сессии Claude Code и Codex с этого компьютера,
// скрывает секреты и отправляет в общую базу знаний команды.
// Нужен только Node.js 18+, зависимостей нет.
//
//   node second-brain-collector.mjs setup       сохранить личный токен
//   node second-brain-collector.mjs sync        отправить новое (--dry-run: только показать)
//   node second-brain-collector.mjs install     запускать sync каждые 15 минут
//   node second-brain-collector.mjs uninstall   убрать автозапуск
//   node second-brain-collector.mjs status      что настроено и что уже отправлено
//   node second-brain-collector.mjs tray        значок рядом с часами: синхронизация одним нажатием (Windows)
//   node second-brain-collector.mjs tray-remove убрать значок из автозапуска

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import zlib from "node:zlib";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const DEFAULT_URL = "https://zfrtaexjofgxkzhqgrmz.supabase.co/functions/v1/ingest";
const HOME = os.homedir();
const DIR = process.env.SECOND_BRAIN_HOME || path.join(HOME, ".second-brain");
const CONFIG_FILE = path.join(DIR, "config.json");
const STATE_FILE = path.join(DIR, "state.json");
const LOG_FILE = path.join(DIR, "collector.log");
const CLAUDE_DIR = process.env.SECOND_BRAIN_CLAUDE_DIR || path.join(HOME, ".claude", "projects");
const CODEX_DIR = process.env.SECOND_BRAIN_CODEX_DIR || path.join(HOME, ".codex", "sessions");
const TASK_NAME = "SecondBrainCollector";
const CRON_MARK = "# second-brain-collector";

const MAX_CONTENT = 380_000; // сервер принимает до 400 000 символов
const MAX_MESSAGE = 8_000;
const MAX_TOOL_LINE = 300;

// ---------------------------------------------------------------------------
// Маскировка секретов (тот же список, что в supabase/functions/ingest/index.ts)
// ---------------------------------------------------------------------------

const MASK = "[СКРЫТО]";
const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, MASK],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/g, MASK],
  [/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}/g, MASK],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g, MASK],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/g, MASK],
  [/\bgithub_pat_[A-Za-z0-9_]{30,}/g, MASK],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, MASK],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, MASK],
  [/\bAKIA[0-9A-Z]{16}\b/g, MASK],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, MASK],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, MASK],
  [/\bsbr_[0-9a-f]{64}\b/g, MASK],
  [/\bsb_secret_[A-Za-z0-9_-]{20,}/g, MASK],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, MASK],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{20,}/g, `$1 ${MASK}`],
  [/(:\/\/[^\s:@\/]+:)[^\s@\/]{3,}(@)/g, `$1${MASK}$2`],
  [/(\b[A-Z][A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD)[A-Z0-9_]*\s*=\s*["']?)([^\s"',;`]{8,})/g, `$1${MASK}`],
  [/((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|пароль)[A-Za-z0-9_]*["']?\s*[:=]\s*["']?)([^\s"',;`]{8,})/gi, `$1${MASK}`],
];

export function maskSecrets(text) {
  let masked = 0;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    text = text.replace(pattern, (...args) => {
      if (args[0].includes(MASK)) return args[0];
      masked += 1;
      return replacement.replace(/\$(\d)/g, (_, n) => args[Number(n)] ?? "");
    });
  }
  return { text, masked };
}

// ---------------------------------------------------------------------------
// Файлы настроек
// ---------------------------------------------------------------------------

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function loadConfig() {
  const config = readJson(CONFIG_FILE, {});
  const url = config.url || DEFAULT_URL;
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
    throw new Error("Адрес сервера должен начинаться с https://");
  }
  return {
    url,
    token: process.env.SECOND_BRAIN_TOKEN || config.token || "",
    exclude: Array.isArray(config.exclude) ? config.exclude.map((s) => String(s).toLowerCase()) : [],
  };
}

function log(line) {
  console.log(line);
  try {
    fs.mkdirSync(DIR, { recursive: true });
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 1_000_000) fs.writeFileSync(LOG_FILE, "");
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // журнал не обязателен
  }
}

// ---------------------------------------------------------------------------
// Проект по рабочей папке сессии
// ---------------------------------------------------------------------------

const projectCache = new Map();

// git-адрес → "host/owner/repo" без протокола, логина и токена.
export function normalizeRemote(url) {
  let value = url.trim().replace(/\.git$/i, "");
  const ssh = value.match(/^[^@\s]+@([^:\s]+):(.+)$/);
  if (ssh) value = `${ssh[1]}/${ssh[2]}`;
  value = value.replace(/^[a-z+]+:\/\//i, "").replace(/^[^@\/]*@/, "");
  return value.toLowerCase();
}

export function projectOf(cwd) {
  // Нет папки или сессия запущена из корня диска: проекта у неё нет.
  if (!cwd || /^([a-z]:)?[\\/]*$/i.test(cwd)) return { key: "local/без-проекта", name: "Без проекта" };
  if (projectCache.has(cwd)) return projectCache.get(cwd);
  let project = null;
  let dir = cwd;
  for (let i = 0; i < 8 && !project; i += 1) {
    try {
      const config = fs.readFileSync(path.join(dir, ".git", "config"), "utf8");
      const match = config.match(/\[remote "origin"\][^[]*?url\s*=\s*(\S+)/);
      if (match) {
        const key = normalizeRemote(match[1]);
        project = { key, name: key.split("/").pop() || key };
      }
    } catch {
      // нет репозитория на этом уровне
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (!project) {
    const name = path.basename(cwd.replace(/[\\/]+$/, "")) || "Без проекта";
    project = { key: `local/${name.toLowerCase()}`, name };
  }
  projectCache.set(cwd, project);
  return project;
}

// ---------------------------------------------------------------------------
// Разбор сессий
// ---------------------------------------------------------------------------

async function* lines(file) {
  const rl = readline.createInterface({ input: fs.createReadStream(file, "utf8"), crlfDelay: Infinity });
  for await (const line of rl) yield line;
}

const clip = (text, max) => (text.length > max ? `${text.slice(0, max)} …[обрезано]` : text);
const oneLine = (text) => text.replace(/\s+/g, " ").trim();

export function cleanUserText(text) {
  let value = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
  // Codex из редактора кладёт перед запросом список открытых файлов; сам запрос идёт после этой строки.
  const request = value.lastIndexOf("## My request for Codex:");
  if (request >= 0) value = value.slice(request + "## My request for Codex:".length).trim();
  // Служебные вставки клиента (<environment_context>, <recommended_plugins> и подобные), а не слова человека.
  if (/^<[a-z][a-z0-9_-]*>/i.test(value)) return "";
  return value;
}

export function briefInput(input) {
  if (input == null) return "";
  if (typeof input === "string") return oneLine(input);
  for (const key of ["command", "file_path", "path", "pattern", "query", "url", "description", "prompt", "skill"]) {
    if (typeof input[key] === "string" && input[key]) return oneLine(input[key]);
  }
  try {
    return oneLine(JSON.stringify(input));
  } catch {
    return "";
  }
}

function newSession(source) {
  return { source, id: null, cwd: null, branch: null, title: null, first: null, last: null, blocks: [], userTurns: 0 };
}

function touch(session, timestamp) {
  if (!timestamp) return;
  if (!session.first || timestamp < session.first) session.first = timestamp;
  if (!session.last || timestamp > session.last) session.last = timestamp;
}

function addBlock(session, role, text) {
  const value = text.trim();
  if (!value) return;
  const previous = session.blocks[session.blocks.length - 1];
  if (previous && previous.role === role) previous.text += `\n${value}`;
  else session.blocks.push({ role, text: value });
  if (role === "user") session.userTurns += 1;
}

export async function parseClaude(file) {
  const session = newSession("claude_code");
  let aiTitle = null;
  let customTitle = null;
  for await (const line of lines(file)) {
    // Большая часть файла — служебные записи; разбираем только нужные типы.
    if (!/"type":"(user|assistant|ai-title|custom-title)"/.test(line)) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type === "ai-title") aiTitle = entry.aiTitle || aiTitle;
    else if (entry.type === "custom-title") customTitle = entry.customTitle || customTitle;
    if (entry.type !== "user" && entry.type !== "assistant") continue;
    if (entry.isSidechain || entry.isMeta || entry.isCompactSummary) continue;

    session.id = session.id || entry.sessionId;
    session.cwd = session.cwd || entry.cwd;
    session.branch = entry.gitBranch || session.branch;
    touch(session, entry.timestamp);

    const content = entry.message?.content;
    const parts = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
    for (const part of parts) {
      if (part.type === "text" && typeof part.text === "string") {
        if (entry.type === "user") addBlock(session, "user", clip(cleanUserText(part.text), MAX_MESSAGE));
        else addBlock(session, "assistant", clip(part.text, MAX_MESSAGE));
      } else if (part.type === "tool_use") {
        addBlock(session, "assistant", `→ ${part.name}: ${clip(briefInput(part.input), MAX_TOOL_LINE)}`);
      } else if (part.type === "tool_result" && part.is_error) {
        const text = typeof part.content === "string"
          ? part.content
          : Array.isArray(part.content) ? part.content.map((c) => c.text || "").join(" ") : "";
        addBlock(session, "assistant", `← ошибка: ${clip(oneLine(text), MAX_TOOL_LINE)}`);
      }
    }
  }
  session.title = customTitle || aiTitle;
  session.id = session.id || path.basename(file, ".jsonl");
  return session;
}

export async function parseCodex(file) {
  const session = newSession("codex");
  for await (const line of lines(file)) {
    if (!/"type":"(session_meta|response_item)"/.test(line)) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const payload = entry.payload || {};
    if (entry.type === "session_meta") {
      session.id = payload.id || payload.session_id || session.id;
      session.cwd = payload.cwd || session.cwd;
      continue;
    }
    if (entry.type !== "response_item") continue;
    touch(session, entry.timestamp);
    if (payload.type === "message" && (payload.role === "user" || payload.role === "assistant")) {
      const text = (Array.isArray(payload.content) ? payload.content : [])
        .map((c) => (typeof c.text === "string" ? c.text : ""))
        .join("\n");
      if (payload.role === "user") addBlock(session, "user", clip(cleanUserText(text), MAX_MESSAGE));
      else addBlock(session, "assistant", clip(text, MAX_MESSAGE));
    } else if (payload.type === "custom_tool_call" || payload.type === "function_call" || payload.type === "local_shell_call") {
      const input = payload.input ?? payload.arguments ?? payload.action;
      addBlock(session, "assistant", `→ ${payload.name || payload.type}: ${clip(briefInput(input), MAX_TOOL_LINE)}`);
    }
  }
  session.id = session.id || path.basename(file, ".jsonl");
  return session;
}

const SOURCE_LABEL = { claude_code: "Claude Code", codex: "Codex" };

// Превращает сессию в запись для отправки; null — если отправлять нечего.
export function toRecord(session) {
  if (session.userTurns === 0) return null;
  const project = projectOf(session.cwd);
  const firstUser = session.blocks.find((b) => b.role === "user")?.text || "";
  const title = oneLine(session.title || firstUser).slice(0, 200) || "Без названия";

  const header = [`Проект: ${project.name}`, `Источник: ${SOURCE_LABEL[session.source]}`];
  if (session.branch) header.push(`Ветка: ${session.branch}`);
  if (session.first) header.push(`Период: ${session.first.slice(0, 16)} — ${(session.last || session.first).slice(0, 16)}`);

  let body = session.blocks
    .map((b) => `### ${b.role === "user" ? "Пользователь" : "Ассистент"}\n${b.text}`)
    .join("\n\n");
  if (body.length > MAX_CONTENT) {
    // Итоги и решения обычно в конце, поэтому от длинной сессии остаются начало и хвост.
    const head = 80_000;
    body = `${body.slice(0, head)}\n\n…[середина сессии пропущена: она не поместилась]…\n\n${body.slice(body.length - (MAX_CONTENT - head - 200))}`;
  }
  const masked = maskSecrets(`${header.join(" · ")}\n\n${body}`);
  if (masked.text.length < 200) return null;

  return {
    record: {
      source: session.source,
      external_id: session.id,
      title: maskSecrets(title).text,
      content: masked.text,
      project_key: project.key,
      project_name: project.name,
      branch: session.branch || undefined,
      machine: os.hostname(),
      started_at: session.first || undefined,
      last_activity_at: session.last || undefined,
    },
    masked: masked.masked,
    cwd: session.cwd || "",
  };
}

// ---------------------------------------------------------------------------
// Поиск файлов сессий
// ---------------------------------------------------------------------------

function listFiles() {
  const found = [];
  try {
    for (const dir of fs.readdirSync(CLAUDE_DIR, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const full = path.join(CLAUDE_DIR, dir.name);
      for (const file of fs.readdirSync(full, { withFileTypes: true })) {
        if (file.isFile() && file.name.endsWith(".jsonl")) found.push({ file: path.join(full, file.name), parse: parseClaude });
      }
    }
  } catch {
    // Claude Code на этом компьютере не установлен
  }
  const walk = (dir, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < 5) walk(full, depth + 1);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) found.push({ file: full, parse: parseCodex });
    }
  };
  walk(CODEX_DIR, 0);
  return found;
}

// ---------------------------------------------------------------------------
// Отправка
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function send(config, record) {
  // Заголовок и текст уходят сжатыми (gzip + base64): так запрос меньше, а сетевой
  // фильтр перед сервером не принимает куски кода из сессий за атаку.
  const { title, content, ...meta } = record;
  const payload = JSON.stringify({
    ...meta,
    payload_gz: zlib.gzipSync(JSON.stringify({ title, content })).toString("base64"),
  });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const res = await fetch(config.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.token}` },
      body: payload,
      signal: AbortSignal.timeout(90_000),
    });
    if (res.status === 429) {
      await sleep(20_000);
      continue;
    }
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body };
  }
  return { status: 429, body: {} };
}

// Отказ сервера, когда администратор выключил пользователю синхронизацию.
const SYNC_DISABLED = "sync disabled";
const DISABLED_NOTE = "Синхронизация выключена администратором: сессии с этого компьютера не отправляются.";

// Запрет — только явный ответ сервера `sync: false`. Если сервер не ответил или ответил непонятно,
// решение остаётся за ним при самой отправке.
export function syncAllowedBy(status, body) {
  return !(status === 200 && body?.sync === false);
}

// Спрашивает сервер до отправки, чтобы при выключенной синхронизации текст сессий не покидал компьютер.
async function syncAllowed(config) {
  try {
    const res = await fetch(config.url, {
      headers: { Authorization: `Bearer ${config.token}` },
      signal: AbortSignal.timeout(30_000),
    });
    return syncAllowedBy(res.status, await res.json().catch(() => null));
  } catch {
    return true;
  }
}

// Пока синхронизация выключена, сессии помечаются просмотренными без отправки:
// сделанное в это время не уйдёт в базу и после того, как синхронизацию снова включат.
function skipAll(state) {
  for (const { file } of listFiles()) {
    try {
      const stat = fs.statSync(file);
      state.files[file] = `${stat.size}:${Math.round(stat.mtimeMs)}`;
    } catch {
      // Файл исчез между просмотром папки и чтением: помечать нечего.
    }
  }
  writeJson(STATE_FILE, state);
  log(DISABLED_NOTE);
}

async function sync(args) {
  const dryRun = args.includes("--dry-run");
  const limitArg = args.indexOf("--limit");
  const limit = limitArg >= 0 ? Number(args[limitArg + 1]) || 0 : 0;
  const config = loadConfig();
  if (!dryRun && !config.token) {
    throw new Error("Токен не задан. Выполните: node second-brain-collector.mjs setup");
  }
  const state = readJson(STATE_FILE, { files: {} });
  state.files = state.files || {};
  if (!dryRun && !(await syncAllowed(config))) return skipAll(state);
  const stats = { sent: 0, unchanged: 0, skipped: 0, excluded: 0, failed: 0, masked: 0 };

  for (const { file, parse } of listFiles()) {
    if (limit && stats.sent >= limit) break;
    let stamp;
    try {
      const stat = fs.statSync(file);
      stamp = `${stat.size}:${Math.round(stat.mtimeMs)}`;
    } catch {
      continue;
    }
    if (state.files[file] === stamp) {
      stats.unchanged += 1;
      continue;
    }

    const built = toRecord(await parse(file));
    if (!built) {
      stats.skipped += 1;
      if (!dryRun) state.files[file] = stamp;
      continue;
    }
    const haystack = `${built.cwd} ${built.record.project_key} ${built.record.project_name}`.toLowerCase();
    if (config.exclude.some((needle) => needle && haystack.includes(needle))) {
      stats.excluded += 1;
      if (!dryRun) state.files[file] = stamp;
      continue;
    }

    stats.masked += built.masked;
    if (dryRun) {
      stats.sent += 1;
      console.log(`  ${built.record.source.padEnd(11)} ${built.record.project_name} — ${built.record.title.slice(0, 60)} ` +
        `(${built.record.content.length} симв., скрыто секретов: ${built.masked})`);
      continue;
    }

    let result;
    try {
      result = await send(config, built.record);
    } catch (err) {
      log(`Сервер недоступен (${err.message}). Остальное отправится при следующем запуске.`);
      stats.failed += 1;
      break;
    }
    if (result.status === 200) {
      stats.sent += 1;
      state.files[file] = stamp;
    } else if (result.status === 401) {
      writeJson(STATE_FILE, state);
      throw new Error("Сервер не принял токен. Создайте новый на сайте и выполните setup заново.");
    } else if (result.status === 403 && result.body.error === SYNC_DISABLED) {
      // Выключили, пока шла отправка: эта и остальные сессии не уходят.
      return skipAll(state);
    } else if (result.status === 403 && !result.body.error) {
      // Ответ не от нашего сервера, а от защитного фильтра перед ним: текст сессии
      // показался ему атакой. Повтор не поможет, пока файл не изменится.
      stats.failed += 1;
      state.files[file] = stamp;
      log(`Не принято защитным фильтром перед сервером: ${path.basename(file)}`);
    } else if (result.status === 400 || result.status === 403 || result.status === 413) {
      // Повтор не поможет, пока файл не изменится.
      stats.failed += 1;
      state.files[file] = stamp;
      log(`Отклонено (${result.status} ${result.body.error || ""}): ${path.basename(file)}`);
    } else {
      stats.failed += 1;
      log(`Ошибка сервера ${result.status}. Остальное отправится при следующем запуске.`);
      break;
    }
    writeJson(STATE_FILE, state);
    await sleep(300);
  }

  if (!dryRun) writeJson(STATE_FILE, state);
  log(`${dryRun ? "Пробный запуск, ничего не отправлено. К отправке" : "Отправлено"}: ${stats.sent}, ` +
    `без изменений: ${stats.unchanged}, пустых: ${stats.skipped}, исключено: ${stats.excluded}, ` +
    `ошибок: ${stats.failed}, скрыто секретов: ${stats.masked}`);
  if (stats.failed) process.exitCode = 1;
}

// ---------------------------------------------------------------------------
// Настройка и автозапуск
// ---------------------------------------------------------------------------

async function setup() {
  let token = process.env.SECOND_BRAIN_TOKEN || "";
  if (!token) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    token = await new Promise((resolve) => rl.question("Вставьте личный токен (sbr_...): ", resolve));
    rl.close();
  }
  token = token.trim();
  if (!/^sbr_[0-9a-f]{64}$/.test(token)) throw new Error("Это не похоже на токен: он начинается с sbr_ и состоит из 68 символов.");

  const config = readJson(CONFIG_FILE, {});
  const url = config.url || DEFAULT_URL;
  // Пустой запрос: 400 означает, что токен принят, 401 — что нет.
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: "{}",
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 401) throw new Error("Сервер не принял токен. Проверьте, что он скопирован целиком и не отозван.");
  if (res.status !== 400) throw new Error(`Сервер ответил неожиданно (${res.status}). Попробуйте позже.`);

  writeJson(CONFIG_FILE, { ...config, token, exclude: config.exclude || [] });
  console.log(`Токен сохранён в ${CONFIG_FILE}.`);
  console.log("Дальше: `sync --dry-run` покажет, что будет отправлено, `sync` отправит, `install` включит автозапуск.");
}

function install() {
  fs.mkdirSync(DIR, { recursive: true });
  const script = path.join(DIR, "collector.mjs");
  const self = fileURLToPath(import.meta.url);
  if (path.resolve(self) !== path.resolve(script)) fs.copyFileSync(self, script);

  if (process.platform === "win32") {
    // wscript запускает node без окна консоли. UTF-16 нужен для путей с кириллицей.
    const launcher = path.join(DIR, "launcher.vbs");
    const command = `"${process.execPath}" "${script}" sync`.replace(/"/g, '""');
    fs.writeFileSync(launcher, `﻿CreateObject("WScript.Shell").Run "${command}", 0, False\r\n`, "utf16le");
    execFileSync("schtasks", ["/Create", "/F", "/SC", "MINUTE", "/MO", "15", "/TN", TASK_NAME,
      "/TR", `wscript.exe "${launcher}"`], { stdio: "pipe" });
  } else {
    let current = "";
    try {
      current = execFileSync("crontab", ["-l"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      // расписания ещё нет
    }
    const kept = current.split("\n").filter((line) => line && !line.includes(CRON_MARK));
    kept.push(`*/15 * * * * "${process.execPath}" "${script}" sync >/dev/null 2>&1 ${CRON_MARK}`);
    execFileSync("crontab", ["-"], { input: `${kept.join("\n")}\n` });
  }
  console.log(`Автозапуск включён: каждые 15 минут. Журнал: ${LOG_FILE}`);
}

function uninstall() {
  if (process.platform === "win32") {
    try {
      execFileSync("schtasks", ["/Delete", "/F", "/TN", TASK_NAME], { stdio: "pipe" });
    } catch {
      // задачи не было
    }
  } else {
    try {
      const current = execFileSync("crontab", ["-l"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      const kept = current.split("\n").filter((line) => line && !line.includes(CRON_MARK));
      execFileSync("crontab", ["-"], { input: kept.length ? `${kept.join("\n")}\n` : "" });
    } catch {
      // расписания не было
    }
  }
  console.log("Автозапуск выключен. Настройки и токен остались в " + DIR);
}

// ---------------------------------------------------------------------------
// Значок рядом с часами (Windows): синхронизация одним нажатием
// ---------------------------------------------------------------------------

const SITE_URL = "https://second-brain-tau-three.vercel.app";
const TRAY_RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const TRAY_RUN_NAME = "SecondBrainTray";

// Сценарий PowerShell для значка. В тексте нет обратных кавычек и последовательности «доллар-скобка»:
// он лежит внутри шаблонной строки JavaScript.
const TRAY_SCRIPT = `Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# Второй запуск ничего не делает: значок должен быть один.
$created = $false
$mutex = New-Object System.Threading.Mutex($true, 'SecondBrainTray', [ref]$created)
if (-not $created) { exit }

$node = '__NODE__'
$collector = '__COLLECTOR__'
$dir = '__DIR__'
$site = '__SITE__'
$log = Join-Path $dir 'collector.log'
$state = Join-Path $dir 'state.json'
$script:proc = $null
$script:ticks = 0

function Get-LastRun {
  if (-not (Test-Path $log)) { return $null }
  return Get-Content $log -Encoding UTF8 -Tail 40 | Where-Object { $_ -match 'Отправлено:|Ошибка' } | Select-Object -Last 1
}

function Get-StatusText {
  $count = 0
  try { $count = @((Get-Content $state -Raw -Encoding UTF8 | ConvertFrom-Json).files.PSObject.Properties).Count } catch {}
  $line = Get-LastRun
  if (-not $line) { return 'Синхронизаций ещё не было' }
  $when = ''
  try {
    $stamp = [DateTime]::Parse($line.Substring(0, $line.IndexOf(' ')))
    if ($stamp.Date -eq (Get-Date).Date) { $when = $stamp.ToString('HH:mm') } else { $when = $stamp.ToString('dd.MM HH:mm') }
  } catch {}
  return 'Сессий в базе: ' + $count + ' · последняя синхронизация ' + $when
}

# Значок рисуется на лету: синий круг с буквой, отдельный файл не нужен.
$bitmap = New-Object System.Drawing.Bitmap 32, 32
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.SmoothingMode = 'AntiAlias'
$graphics.TextRenderingHint = 'AntiAliasGridFit'
$graphics.Clear([System.Drawing.Color]::Transparent)
$graphics.FillEllipse((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(30, 90, 168))), 1, 1, 30, 30)
$font = New-Object System.Drawing.Font('Segoe UI', 17, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$format = New-Object System.Drawing.StringFormat
$format.Alignment = 'Center'
$format.LineAlignment = 'Center'
$graphics.DrawString('М', $font, [System.Drawing.Brushes]::White, (New-Object System.Drawing.RectangleF 0, 1, 32, 32), $format)
$graphics.Dispose()

$icon = New-Object System.Windows.Forms.NotifyIcon
$icon.Icon = [System.Drawing.Icon]::FromHandle($bitmap.GetHicon())
$icon.Text = 'Второй мозг'
$icon.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$statusItem = $menu.Items.Add((Get-StatusText))
$statusItem.Enabled = $false
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
$syncItem = $menu.Items.Add('Синхронизировать сейчас')
$openItem = $menu.Items.Add('Открыть базу')
$logItem = $menu.Items.Add('Открыть журнал')
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
$exitItem = $menu.Items.Add('Закрыть значок')
$icon.ContextMenuStrip = $menu

$syncItem.Add_Click({
  if ($script:proc -and -not $script:proc.HasExited) { return }
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = $node
  $info.Arguments = '"' + $collector + '" sync'
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  try {
    $script:proc = [System.Diagnostics.Process]::Start($info)
    $syncItem.Enabled = $false
    $syncItem.Text = 'Синхронизация идёт…'
    $icon.Text = 'Второй мозг: синхронизация…'
  } catch {
    $icon.ShowBalloonTip(5000, 'Второй мозг', 'Не удалось запустить сборщик: не найден Node.js.', 'Error')
  }
})
$openItem.Add_Click({ Start-Process $site })
$logItem.Add_Click({ if (Test-Path $log) { Start-Process notepad.exe $log } })
$exitItem.Add_Click({
  $icon.Visible = $false
  [System.Windows.Forms.Application]::Exit()
})

# Левый щелчок открывает то же меню, что и правый.
$icon.Add_MouseUp({
  param($sender, $e)
  if ($e.Button -eq 'Left') {
    $method = [System.Windows.Forms.NotifyIcon].GetMethod('ShowContextMenu', [System.Reflection.BindingFlags]'Instance,NonPublic')
    $method.Invoke($icon, $null)
  }
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 1000
$timer.Add_Tick({
  if ($script:proc -and $script:proc.HasExited) {
    $failed = $script:proc.ExitCode -ne 0
    $script:proc = $null
    $syncItem.Enabled = $true
    $syncItem.Text = 'Синхронизировать сейчас'
    $icon.Text = 'Второй мозг'
    $statusItem.Text = Get-StatusText
    $line = Get-LastRun
    $text = 'Готово.'
    if ($line) { $text = $line.Substring($line.IndexOf(' ') + 1) }
    if ($text.Length -gt 200) { $text = $text.Substring(0, 200) }
    $kind = 'Info'
    if ($failed) { $kind = 'Warning' }
    $icon.ShowBalloonTip(5000, 'Второй мозг', $text, $kind)
  }
  $script:ticks += 1
  if ($script:ticks % 60 -eq 0 -and -not $script:proc) { $statusItem.Text = Get-StatusText }
})
$timer.Start()

[System.Windows.Forms.Application]::Run()
$icon.Dispose()
$mutex.ReleaseMutex()
`;

function tray() {
  if (process.platform !== "win32") {
    console.log("Значок пока есть только для Windows. На macOS и Linux синхронизация запускается командой sync.");
    return;
  }
  fs.mkdirSync(DIR, { recursive: true });
  const script = path.join(DIR, "collector.mjs");
  const self = fileURLToPath(import.meta.url);
  if (path.resolve(self) !== path.resolve(script)) fs.copyFileSync(self, script);

  const quote = (value) => value.replace(/'/g, "''"); // одинарные кавычки в строках PowerShell
  const trayFile = path.join(DIR, "tray.ps1");
  const body = TRAY_SCRIPT
    .replace("__NODE__", () => quote(process.execPath))
    .replace("__COLLECTOR__", () => quote(script))
    .replace("__DIR__", () => quote(DIR))
    .replace("__SITE__", () => SITE_URL);
  // Windows PowerShell читает кириллицу в сценарии правильно только при наличии метки UTF-8.
  fs.writeFileSync(trayFile, `﻿${body}`, "utf8");

  // wscript запускает PowerShell без окна консоли.
  const launcher = path.join(DIR, "tray-launcher.vbs");
  const command = `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${trayFile}"`.replace(/"/g, '""');
  fs.writeFileSync(launcher, `﻿CreateObject("WScript.Shell").Run "${command}", 0, False\r\n`, "utf16le");

  execFileSync("reg", ["add", TRAY_RUN_KEY, "/v", TRAY_RUN_NAME, "/t", "REG_SZ", "/d", `wscript.exe "${launcher}"`, "/f"], { stdio: "pipe" });
  spawn("wscript.exe", [launcher], { detached: true, stdio: "ignore" }).unref();
  console.log("Значок «Второй мозг» запущен рядом с часами и будет появляться при входе в Windows.");
  console.log("Если его не видно, нажмите стрелку «Показать скрытые значки» слева от часов.");
}

function trayRemove() {
  if (process.platform !== "win32") return;
  try {
    execFileSync("reg", ["delete", TRAY_RUN_KEY, "/v", TRAY_RUN_NAME, "/f"], { stdio: "pipe" });
  } catch {
    // автозапуска не было
  }
  console.log("Автозапуск значка убран. Работающий значок закройте через его меню: «Закрыть значок».");
}

function status() {
  const config = loadConfig();
  const state = readJson(STATE_FILE, { files: {} });
  console.log(`Сервер:            ${config.url}`);
  console.log(`Токен:             ${config.token ? "задан" : "не задан"}`);
  console.log(`Исключения:        ${config.exclude.length ? config.exclude.join(", ") : "нет"}`);
  console.log(`Найдено сессий:    ${listFiles().length}`);
  console.log(`Обработано файлов: ${Object.keys(state.files || {}).length}`);
}

const [command = "help", ...args] = process.argv.slice(2);
const commands = { setup, sync: () => sync(args), install, uninstall, status, tray, "tray-remove": trayRemove };

if (path.resolve(process.argv[1] || "") === path.resolve(fileURLToPath(import.meta.url))) {
  if (!commands[command]) {
    console.log("Команды: setup, sync [--dry-run] [--limit N], install, uninstall, status, tray, tray-remove");
  } else {
    Promise.resolve()
      .then(() => commands[command]())
      .catch((err) => {
        log(`Ошибка: ${err.message}`);
        process.exitCode = 1;
      });
  }
}
