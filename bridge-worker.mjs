#!/usr/bin/env node
// Codex <-> OpenChamber MCP bridge.
// A zero-dependency stdio MCP server that exposes OpenChamber's control API as
// tools so Codex (GPT) can dispatch tasks to DeepSeek sessions, wait for them,
// read their replies, and keep the main checkout safe from concurrent edits.

import { execFileSync, spawn } from 'node:child_process';
import { remember, redact, safeJSON } from './privacy.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const VERSION = '1.2.4';
const DEFAULT_MODEL = 'opencode-go/deepseek-v4.1-flash';
const DEFAULT_VARIANT = 'max';
const DEFAULT_AGENT = 'build';
const DEFAULT_WAIT_SEC = 300;
const MAX_WAIT_SEC = 900;
const SETTINGS_PATH = path.join(os.homedir(), '.config', 'openchamber', 'settings.json');
const MANUAL_CONFIG_PATH = path.join(os.homedir(), '.config', 'codex-openchamber-bridge.json');
const MUTATING_ACTIONS = new Set(['session.create', 'session.send', 'session.fork']);
const DATA_DIR = path.join(os.homedir(), '.config', 'codex-openchamber-bridge');
const EVENTS_PATH = path.join(DATA_DIR, 'events.jsonl');
const DASHBOARD_PORT = Number(process.env.OPENCHAMBER_BRIDGE_DASHBOARD_PORT) || 4780;
const DASHBOARD_SCRIPT = fileURLToPath(new URL('./dashboard.mjs', import.meta.url));

let dashboardCheckedAt = 0;
function ensureDashboard() {
  const now = Date.now();
  if (now - dashboardCheckedAt < 15000) return;
  dashboardCheckedAt = now;
  fetch(`http://127.0.0.1:${DASHBOARD_PORT}/health`, { signal: AbortSignal.timeout(800) })
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    })
    .catch(() => {
      try {
        const child = spawn(process.execPath, [DASHBOARD_SCRIPT], {
          detached: true,
          stdio: 'ignore',
          env: { ...process.env, OPENCHAMBER_BRIDGE_DASHBOARD_PORT: String(DASHBOARD_PORT) },
        });
        child.unref();
      } catch (error) {
        log('could not start dashboard:', error?.message ?? String(error));
      }
    });
}

function appendEvent(type, payload = {}) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(EVENTS_PATH, `${safeJSON({ ts: Date.now(), type, ...payload })}\n`, {mode: 0o600});
  } catch (error) {
    log('could not append event:', error?.message ?? String(error));
  }
  ensureDashboard();
}

class ToolError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'ToolError';
    this.details = details;
  }
}

function log(...args) {
  if (process.env.OPENCHAMBER_BRIDGE_DEBUG === '1') {
    process.stderr.write(`[openchamber-bridge] ${redact(args.join(' '))}\n`);
  }
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function discoverConnection() {
  const envUrl = process.env.OPENCHAMBER_BRIDGE_URL;
  const envToken = process.env.OPENCHAMBER_BRIDGE_TOKEN;
  if (envUrl && envToken) {
    return { baseUrl: envUrl.replace(/\/+$/, ''), token: envToken, source: 'env' };
  }

  const manual = readJsonFile(MANUAL_CONFIG_PATH);
  if (manual && typeof manual.url === 'string' && typeof manual.token === 'string' && manual.token) {
    return { baseUrl: manual.url.replace(/\/+$/, ''), token: manual.token, source: 'config' };
  }

  const settings = readJsonFile(SETTINGS_PATH);
  const desiredPort = Number.isFinite(settings?.desktopLocalPort) ? Number(settings.desktopLocalPort) : null;

  const candidates = [];
  let localWebPort = null;
  try {
    const psBin = fs.existsSync('/bin/ps') ? '/bin/ps' : '/usr/bin/ps';
    const out = execFileSync(psBin, ['-axww', '-o', 'command'], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    for (const line of out.split('\n')) {
      if (line.includes('@openchamber/web/build/server/index.js')) {
        const portMatch = /--port[= ](\d+)/.exec(line);
        if (portMatch) localWebPort = Number(portMatch[1]);
      }
      if (!line.includes('--openchamber-client-token=')) continue;
      const token = /--openchamber-client-token=(oc_client_desktop_[A-Za-z0-9_-]+)/.exec(line)?.[1];
      if (!token) continue;
      const ports = [];
      for (const m of line.matchAll(/--openchamber-local-origin=http:\/\/127\.0\.0\.1:(\d+)/g)) {
        ports.push(Number(m[1]));
      }
      for (const m of line.matchAll(/--openchamber-api-base-url=http:\/\/127\.0\.0\.1:(\d+)/g)) {
        ports.push(Number(m[1]));
      }
      candidates.push({ token, ports });
    }
  } catch (error) {
    log('ps failed:', error?.message ?? String(error));
  }

  if (desiredPort) {
    const matching = candidates.find((c) => c.ports.includes(desiredPort)) || candidates[0];
    if (matching) {
      return { baseUrl: `http://127.0.0.1:${desiredPort}`, token: matching.token, source: 'desktop-token' };
    }
  }
  if (candidates.length > 0) {
    const chosen = candidates[0];
    const port = chosen.ports[0] || desiredPort || 57123;
    return { baseUrl: `http://127.0.0.1:${port}`, token: chosen.token, source: 'desktop-token' };
  }
  // Headless / server OpenChamber (started by SSH remote or `openchamber serve`):
  // it listens on loopback and needs no desktop client token.
  if (localWebPort) {
    return { baseUrl: `http://127.0.0.1:${localWebPort}`, token: '', source: 'local-web' };
  }

  if (process.env.OPENCHAMBER_AGENT_TOOL_URL && process.env.OPENCHAMBER_AGENT_TOOL_TOKEN) {
    const u = new URL(process.env.OPENCHAMBER_AGENT_TOOL_URL);
    return { baseUrl: `http://${u.host}`, token: process.env.OPENCHAMBER_AGENT_TOOL_TOKEN, source: 'agent-tool-env' };
  }

  // Newer OpenChamber desktop builds may not expose a client token in renderer
  // process args; their loopback control API can be called directly.
  if (desiredPort) {
    return { baseUrl: `http://127.0.0.1:${desiredPort}`, token: '', source: 'local-desktop' };
  }

  throw new ToolError(
    '无法连接 OpenChamber：没有找到运行中的 OpenChamber 桌面服务。请确认 OpenChamber 桌面 App 正在运行；如果用的是独立服务器，请在 ~/.config/codex-openchamber-bridge.json 写入 {"url":"http://127.0.0.1:<端口>","token":"<client token>"}。'
  );
}

let connectionCache = null;

async function control(action, input = {}, { signal } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!connectionCache) connectionCache = discoverConnection();
    const conn = connectionCache;
    remember(conn.token);
    let response;
    try {
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (conn.token) headers.Authorization = `Bearer ${conn.token}`;
      response = await fetch(`${conn.baseUrl}/api/openchamber/control`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ action, input }),
        signal,
      });
    } catch (error) {
      connectionCache = null;
      if (signal?.aborted) {
        const aborted = new Error('已取消');
        aborted.name = 'AbortError';
        throw aborted;
      }
      const message = `请求 OpenChamber 失败 (${action}): ${error?.message ?? String(error)}`;
      if (MUTATING_ACTIONS.has(action) || attempt === 1) {
        throw new ToolError(message + '。若 OpenChamber 重启过，先调用 openchamber_health / openchamber_sessions 确认状态，再决定是否重试（避免重复派活）。');
      }
      lastError = new ToolError(message);
      continue;
    }

    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }

    if (response.status === 401 || response.status === 403) {
      connectionCache = null;
      lastError = new ToolError(
        `OpenChamber 拒绝了认证 (HTTP ${response.status})。令牌可能已随 OpenChamber 重启而更换，且重新发现失败。`
      );
      continue;
    }
    if (!response.ok) {
      throw new ToolError(`${action} 失败 (HTTP ${response.status})`);
    }
    return data ?? {};
  }
  throw lastError ?? new ToolError(`OpenChamber 请求失败 (${action})`);
}

function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function formatModel(model) {
  if (!model) return null;
  if (typeof model === 'string') return model;
  const id = model.id ?? model.modelID ?? model.modelId;
  const provider = model.providerID ?? model.providerId;
  if (provider && id) return `${provider}/${id}`;
  return id ?? null;
}

function formatTime(value) {
  if (value == null) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return typeof value === 'string' ? value : null;
  const d = new Date(n);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function slimSession(s) {
  const status = s?.status;
  const out = {
    sessionId: s?.id ?? null,
    title: s?.title ?? null,
    directory: s?.directory ?? null,
    status: typeof status === 'string' ? status : status?.type ?? null,
    model: formatModel(s?.model),
    agent: s?.agent ?? null,
    updatedAt: formatTime(s?.updated),
  };
  if (status && typeof status === 'object' && status.waitingOn != null) out.waitingOn = status.waitingOn;
  if (s?.outcome != null) out.outcome = s.outcome;
  if (s?.inWork != null) out.inWork = s.inWork;
  return out;
}

function truncateText(text, maxChars) {
  if (typeof text !== 'string') return text;
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n…[truncated ${text.length - maxChars} characters]`;
}

function slimMessage(m, maxChars) {
  const out = {
    messageId: m?.id ?? null,
    role: m?.role ?? null,
    createdAt: formatTime(m?.createdAt),
    completedAt: formatTime(m?.completedAt),
    model: m?.model ?? null,
    text: truncateText(m?.text ?? '', maxChars),
  };
  return out;
}

async function latestAssistant(sessionId, directory, signal) {
  const res = await control(
    'session.messages',
    { sessionId, directory, role: 'assistant', last: true },
    { signal }
  );
  const messages = Array.isArray(res?.messages) ? res.messages : [];
  const m = messages[messages.length - 1] ?? null;
  if (!m) return null;
  return {
    messageId: m.id ?? null,
    model: m.model ?? null,
    completedAt: formatTime(m.completedAt),
    text: m.text ?? '',
  };
}

function abortError() {
  const error = new Error('已取消');
  error.name = 'AbortError';
  return error;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

// Dispatch/send remember the latest assistant message id per session in this
// MCP server process; openchamber_wait uses it when the model omits it.
const baselineBySession = new Map();

async function waitForSession({
  sessionId,
  directory,
  baselineMessageId,
  waitSec = DEFAULT_WAIT_SEC,
  includeLastAssistant = true,
  signal,
}) {
  const total = clampNumber(waitSec, DEFAULT_WAIT_SEC, 0, MAX_WAIT_SEC);
  const startedAt = Date.now();
  const deadline = startedAt + total * 1000;
  // If the worker has not visibly started yet, keep watching for this long
  // while idle so a just-dispatched prompt is not mistaken for "done".
  const graceMs = Math.min(45000, total * 1000);
  const graceDeadline = startedAt + graceMs;
  // A baseline of null is meaningful for a freshly created session: it means
  // "there was no assistant reply yet, so wait for the first one".
  const hasBaseline = baselineMessageId !== undefined;
  const baseline = baselineMessageId ?? null;
  let sawBusy = false;

  while (true) {
    const stRes = await control('session.status', { sessionId, directory }, { signal });
    const sessionStatus = stRes?.sessionStatus ?? {};
    const type = sessionStatus?.type ?? 'unknown';

    if (type === 'busy') {
      sawBusy = true;
    } else {
      let done = true;
      if (type === 'idle' && hasBaseline && !sawBusy) {
        const latest = await latestAssistant(sessionId, directory, signal).catch(() => null);
        const latestId = latest?.messageId ?? null;
        if (latestId && latestId !== baseline) {
          done = true;
        } else if (Date.now() < graceDeadline && Date.now() < deadline) {
          done = false;
        }
      }
      if (done) {
        const out = {
          sessionId,
          directory,
          status: sessionStatus,
          timedOut: false,
          waitedSec: Math.round((Date.now() - startedAt) / 100) / 10,
        };
        if (type === 'waiting') {
          out.note = 'DeepSeek 会话正在等待用户处理（问题、权限或页面）。请让用户到 OpenChamber 对应会话里处理后，再调用 openchamber_wait 继续。';
        }
        if (includeLastAssistant && type !== 'waiting') {
          const latest = await latestAssistant(sessionId, directory, signal).catch(() => null);
          if (latest) {
            out.lastAssistant = {
              messageId: latest.messageId,
              model: latest.model,
              completedAt: latest.completedAt,
              text: truncateText(latest.text, 12000),
            };
          }
        }
        appendEvent('wait_result', {
          taskId: sessionId,
          sessionId,
          directory,
          statusType: type,
          timedOut: false,
          waitedSec: out.waitedSec,
          messageId: out.lastAssistant?.messageId ?? null,
          text: out.lastAssistant?.text ?? null,
        });
        return out;
      }
      await sleep(1000, signal);
      continue;
    }

    const now = Date.now();
    if (now >= deadline) {
      const timedOutSec = Math.round((now - startedAt) / 100) / 10;
      appendEvent('wait_result', {
        taskId: sessionId,
        sessionId,
        directory,
        statusType: 'busy',
        timedOut: true,
        waitedSec: timedOutSec,
        messageId: null,
        text: null,
      });
      return {
        sessionId,
        directory,
        status: sessionStatus,
        timedOut: true,
        waitedSec: timedOutSec,
        note: 'DeepSeek 仍在运行。继续调用 openchamber_wait（带上同一个 baselineMessageId）等它结束，不要快速轮询。',
      };
    }
    await sleep(Math.min(1500, Math.max(100, deadline - now)), signal);
  }
}

function requireString(args, key) {
  const value = args?.[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new ToolError(`缺少必填参数 ${key}`);
  }
  return value.trim();
}

function requireDirectory(args) {
  const directory = requireString(args, 'directory');
  if (!path.isAbsolute(directory)) {
    throw new ToolError('directory 必须是绝对路径');
  }
  if (!fs.existsSync(directory)) {
    throw new ToolError(`directory 不存在: ${directory}`);
  }
  return directory;
}

// ---------------------------------------------------------------------------
// Tools

async function toolHealth() {
  try {
    const conn = discoverConnection();
    remember(conn.token);
    connectionCache = conn;
    const res = await control('projects.list', {});
    return {
      connected: true,
      url: conn.baseUrl,
      authSource: conn.source,
      projectCount: Array.isArray(res?.projects) ? res.projects.length : 0,
      defaultModel: DEFAULT_MODEL,
      defaultVariant: DEFAULT_VARIANT,
      defaultAgent: DEFAULT_AGENT,
      note: '派活给 DeepSeek 用 openchamber_dispatch；验收/修 bug 由 Codex 自己在仓库里完成。',
    };
  } catch (error) {
    connectionCache = null;
    return {
      connected: false,
      error: error?.message ?? String(error),
      defaultModel: DEFAULT_MODEL,
      defaultVariant: DEFAULT_VARIANT,
      defaultAgent: DEFAULT_AGENT,
    };
  }
}

async function toolProjects(_args, signal) {
  const res = await control('projects.list', {}, { signal });
  return {
    projects: (Array.isArray(res?.projects) ? res.projects : []).map((p) => ({
      id: p.id,
      path: p.path,
      label: p.label,
    })),
  };
}

async function toolModels(args, signal) {
  const query = typeof args?.query === 'string' ? args.query.trim() : '';
  if (query) {
    const limit = clampNumber(args?.limit, 20, 1, 50);
    const res = await control('models.search', { query, limit }, { signal });
    return {
      query,
      models: (Array.isArray(res?.models) ? res.models : []).map((m) => ({
        id: m.id,
        name: m.name,
        provider: m.provider,
        variants: m.variants,
        status: m.status,
      })),
    };
  }
  const res = await control('models.list', {}, { signal });
  return {
    defaultModel: res?.defaultModel ?? null,
    defaultAgent: res?.defaultAgent ?? null,
    defaultVariant: res?.defaultVariant ?? null,
    favoriteModels: res?.favoriteModels ?? [],
    recentModels: res?.recentModels ?? [],
    dispatchDefault: { model: DEFAULT_MODEL, variant: DEFAULT_VARIANT, agent: DEFAULT_AGENT },
  };
}

async function toolSessions(args, signal) {
  const input = {
    limit: clampNumber(args?.limit, 10, 1, 100),
    withStatus: args?.withStatus !== false,
    all: args?.all === true,
  };
  if (typeof args?.directory === 'string' && args.directory.trim()) input.directory = args.directory.trim();
  if (args?.inWork === true) input.inWork = true;
  if (args?.busy === true) input.busy = true;
  const res = await control('session.list', input, { signal });
  return {
    directory: res?.directory ?? input.directory ?? null,
    sessions: (Array.isArray(res?.sessions) ? res.sessions : []).map(slimSession),
  };
}

// One atomic claim per physical directory across MCP processes for this user.
const claims = new Set();
function release(file) {
  if (claims.delete(file)) fs.unlinkSync(file);
}
process.on('exit', () => { for (const file of claims) release(file); });

function serial(handler) {
  return async (args, signal) => {
    const directory = fs.realpathSync(requireDirectory(args));
    if (handler === toolDispatch && args.allowConcurrent === true) return handler(args, signal);
    const { dev, ino } = fs.statSync(directory, { bigint: true });
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    const file = path.join(DATA_DIR, `dispatch-${dev}-${ino}.lock`);
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      throw new ToolError(`目录正在派活或等待。若桥异常退出，请核实进程及会话后再清理锁 ${file}`);
    }
    claims.add(file);
    try {
      const list = await control('session.list', { directory, limit: 100, withStatus: true }, { signal });
      if (!Array.isArray(list.sessions)) throw new ToolError('无法确认目录会话状态，已停止派活');
      const status = s => typeof s?.status === 'string' ? s.status : s?.status?.type;
      const active = list.sessions.filter(s => ['busy', 'waiting'].includes(status(s)));
      if (active.length) throw new ToolError(`目录 ${directory} 已有正在运行或等待中的 OpenChamber 会话`,
        { busySessions: active.map(slimSession) });
      if (list.sessions.length >= 100 || list.hasMore || list.total > list.sessions.length ||
          list.sessions.some(s => status(s) !== 'idle')) {
        throw new ToolError('无法确认全部会话空闲，请先检查状态或归档历史会话');
      }
      // A nonblocking create can return before the session becomes visible.
      const pending = file + '.pending';
      const stamp = fs.statSync(pending, { throwIfNoEntry: false });
      if (stamp && Date.now() - stamp.mtimeMs < 45000) {
        const last = JSON.parse(fs.readFileSync(pending, 'utf8'));
        const reply = await latestAssistant(last.sessionId, directory, signal);
        if (!reply?.messageId || reply.messageId === last.baselineMessageId || !reply.completedAt) {
          throw new ToolError('上一轮任务刚下发，请等待会话完成后重试');
        }
      }
      if (stamp) fs.unlinkSync(pending);
      const result = await handler({ ...args, directory }, signal);
      if (args.wait !== true || result.timedOut) {
        const { sessionId, baselineMessageId } = result;
        fs.writeFileSync(pending, JSON.stringify({ sessionId, baselineMessageId }), { flag: 'wx', mode: 0o600 });
      }
      return result;
    } finally {
      release(file);
    }
  };
}

async function toolDispatch(args, signal) {
  const directory = requireDirectory(args);
  const prompt = requireString(args, 'prompt');
  const title = typeof args?.title === 'string' && args.title.trim() ? args.title.trim() : undefined;
  const model = typeof args?.model === 'string' && args.model.trim() ? args.model.trim() : DEFAULT_MODEL;
  const agent = typeof args?.agent === 'string' && args.agent.trim() ? args.agent.trim() : DEFAULT_AGENT;
  const variant = typeof args?.variant === 'string' && args.variant.trim() ? args.variant.trim() : DEFAULT_VARIANT;

  const payload = { directory, prompt, model, agent, variant };
  if (title) payload.title = title;

  const res = await control('session.create', payload, { signal });
  const sessionId = res?.sessionId ?? res?.id ?? res?.session?.id;
  if (!sessionId) {
    throw new ToolError('session.create 返回中没有 sessionId', { raw: res });
  }
  const resultDirectory = res?.directory || directory;
  // A freshly created session might still show an older baseline lookup as null.
  const baselineMessageId = null;
  baselineBySession.set(sessionId, baselineMessageId);
  const resolvedTitle = title ?? res?.title ?? null;
  appendEvent('dispatch', {
    taskId: sessionId,
    sessionId,
    title: resolvedTitle,
    directory: resultDirectory,
    prompt,
    model,
    variant,
    agent,
  });

  const out = {
    ok: true,
    sessionId,
    directory: resultDirectory,
    title: resolvedTitle,
    model,
    variant,
    agent,
    baselineMessageId,
    status: res?.sessionStatus ?? null,
  };
  if (res?.promptDispatched != null) out.promptDispatched = res.promptDispatched;

  if (args?.wait === true) {
    const waited = await waitForSession({
      sessionId,
      directory: resultDirectory,
      baselineMessageId,
      waitSec: args?.timeoutSec ?? DEFAULT_WAIT_SEC,
      signal,
    });
    Object.assign(out, waited);
  }
  return out;
}

async function toolSend(args, signal) {
  const directory = requireDirectory(args);
  const prompt = requireString(args, 'prompt');
  let sessionId = typeof args?.sessionId === 'string' && args.sessionId.trim() ? args.sessionId.trim() : null;
  let autoPicked = false;

  // Default to resuming the most recently updated idle session in this
  // directory when the caller does not pass a session id.
  if (!sessionId) {
    const list = await control('session.list', { directory, limit: 30, withStatus: true }, { signal });
    const sessions = Array.isArray(list?.sessions) ? list.sessions : [];
    const statusOf = (s) => (typeof s?.status === 'string' ? s.status : s?.status?.type);
    const idle = sessions
      .filter((s) => statusOf(s) === 'idle' && (s.id || s.sessionId))
      .sort((a, b) => (Number(b.updated) || 0) - (Number(a.updated) || 0));
    if (idle.length === 0) {
      throw new ToolError('该目录没有可续用的空闲 DeepSeek 会话；如需新建会话请调用 openchamber_dispatch。');
    }
    sessionId = idle[0].id || idle[0].sessionId;
    autoPicked = true;
  }

  const stRes = await control('session.status', { sessionId, directory }, { signal });
  const currentType = stRes?.sessionStatus?.type;
  if (currentType === 'busy') {
    throw new ToolError('该会话仍在 busy。先调用 openchamber_wait 等它结束，再发送新任务。');
  }
  if (currentType === 'waiting') {
    throw new ToolError('该会话正在 waiting（等用户处理问题/权限）。请让用户先在 OpenChamber 里处理，再继续。');
  }

  const before = await latestAssistant(sessionId, directory, signal).catch(() => null);
  const baselineMessageId = before?.messageId ?? null;

  const payload = { sessionId, directory, prompt };
  if (typeof args?.model === 'string' && args.model.trim()) payload.model = args.model.trim();
  if (typeof args?.agent === 'string' && args.agent.trim()) payload.agent = args.agent.trim();
  if (typeof args?.variant === 'string' && args.variant.trim()) payload.variant = args.variant.trim();

  const res = await control('session.send', payload, { signal });
  baselineBySession.set(sessionId, baselineMessageId);
  const outDirectory = res?.directory || directory;
  appendEvent('send', {
    taskId: sessionId,
    sessionId,
    directory: outDirectory,
    prompt,
    model: payload.model ?? null,
    agent: payload.agent ?? null,
  });

  const out = {
    ok: true,
    sessionId,
    directory: outDirectory,
    baselineMessageId,
    autoPicked,
    status: res?.sessionStatus ?? null,
  };
  if (res?.promptDispatched != null) out.promptDispatched = res.promptDispatched;

  if (args?.wait === true) {
    const waited = await waitForSession({
      sessionId,
      directory: out.directory,
      baselineMessageId,
      waitSec: args?.timeoutSec ?? DEFAULT_WAIT_SEC,
      signal,
    });
    Object.assign(out, waited);
  }
  return out;
}

async function toolWait(args, signal) {
  const sessionId = requireString(args, 'sessionId');
  const directory = requireDirectory(args);
  let baselineMessageId;
  if (args && Object.hasOwn(args, 'baselineMessageId')) {
    baselineMessageId = args.baselineMessageId;
  } else if (baselineBySession.has(sessionId)) {
    baselineMessageId = baselineBySession.get(sessionId);
  }
  return waitForSession({
    sessionId,
    directory,
    baselineMessageId,
    waitSec: args?.timeoutSec ?? DEFAULT_WAIT_SEC,
    includeLastAssistant: args?.includeLastAssistant !== false,
    signal,
  });
}

async function toolMessages(args, signal) {
  const sessionId = requireString(args, 'sessionId');
  const directory = requireDirectory(args);
  const lastAssistantOnly = args?.lastAssistant === true;
  if (lastAssistantOnly && args?.role && args.role !== 'assistant') {
    throw new ToolError('lastAssistant=true 不能和 role 非 assistant 一起用');
  }
  const role = lastAssistantOnly ? 'assistant' : ['all', 'assistant', 'user'].includes(args?.role) ? args.role : 'all';
  const last = args?.last === true || lastAssistantOnly;
  const all = args?.all === true && !last;
  const input = { sessionId, directory, role, all, last };
  if (!all && !last) input.limit = clampNumber(args?.limit, 5, 1, 50);

  const maxChars = clampNumber(args?.maxChars, 20000, 500, 100000);
  const res = await control('session.messages', input, { signal });
  const messages = (Array.isArray(res?.messages) ? res.messages : []).map((m) => slimMessage(m, maxChars));
  let total = 0;
  for (const m of messages) total += (m.text?.length ?? 0);
  const out = {
    sessionId,
    directory: res?.directory || directory,
    status: res?.sessionStatus ?? null,
    messages,
  };
  if (total > 60000) {
    out.note = '返回内容较长；可以减小 limit、用 lastAssistant=true，或调小 maxChars。';
  }
  return out;
}

const TRACK_PHASES = new Set(['goal', 'reviewing', 'fixing', 'done', 'goal_done', 'blocked']);

async function toolTrack(args) {
  // Tracking also works offline, without a prior health call.
  try { remember((connectionCache || discoverConnection()).token); } catch {}
  const phase = typeof args?.phase === 'string' ? args.phase.trim() : '';
  if (!TRACK_PHASES.has(phase)) {
    throw new ToolError('phase 必须是 goal / reviewing / fixing / done / goal_done / blocked 之一');
  }
  const directory = typeof args?.directory === 'string' && args.directory.trim() ? args.directory.trim() : undefined;
  const sessionId = typeof args?.sessionId === 'string' && args.sessionId.trim() ? args.sessionId.trim() : undefined;
  const title = typeof args?.title === 'string' && args.title.trim() ? args.title.trim() : undefined;
  const detail = typeof args?.detail === 'string' && args.detail.trim() ? args.detail.trim() : undefined;

  if (phase === 'goal') {
    if (!title) throw new ToolError('phase=goal 需要 title（简短目标名）');
    if (!directory) throw new ToolError('phase=goal 需要 directory（目标所在仓库绝对路径）');
    const goalId = `goal_${Date.now().toString(36)}`;
    appendEvent('goal', { goalId, title, detail: detail ?? null, directory });
    return { ok: true, phase, goalId, message: '已记录新目标，看板会开始追踪。' };
  }
  if ((phase === 'reviewing' || phase === 'fixing' || phase === 'done') && !sessionId) {
    throw new ToolError(`phase=${phase} 需要 sessionId`);
  }
  appendEvent(phase, {
    taskId: sessionId ?? null,
    sessionId: sessionId ?? null,
    directory: directory ?? null,
    detail: detail ?? null,
    title: title ?? null,
  });
  const labels = {
    reviewing: '已标记为 GPT 验收中。',
    fixing: '已标记为 GPT 修 bug 中。',
    done: '已标记该任务本轮验收通过。',
    goal_done: '已标记目标完成。',
    blocked: '已标记为等待用户处理。',
  };
  return { ok: true, phase, message: labels[phase] ?? '已记录，看板已更新。' };
}

const TOOLS = [
  {
    name: 'openchamber_health',
    description:
      '检查与 OpenChamber 桌面服务的连接是否正常。怀疑桥接断开、OpenChamber 重启过、或其它 openchamber_* 工具报连接错误时先调用它。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    handler: toolHealth,
  },
  {
    name: 'openchamber_projects',
    description: '列出 OpenChamber 中登记的项目（id、绝对路径、名称）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    handler: toolProjects,
  },
  {
    name: 'openchamber_models',
    description:
      '查看 OpenChamber 的模型。不传 query：返回默认/最近/收藏模型；传 query：在模型目录中搜索（例如 deepseek）。派活默认使用 opencode-go/deepseek-v4.1-flash。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '模型名或 id 关键词，例如 deepseek、gpt' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '搜索结果上限，默认 20' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: toolModels,
  },
  {
    name: 'openchamber_sessions',
    description:
      '列出 OpenChamber 会话及状态（idle / busy / waiting）。派新任务前先查同一目录是否有 busy 或 waiting 会话；也可按 directory 过滤。',
    inputSchema: {
      type: 'object',
      properties: {
        directory: { type: 'string', description: '按绝对路径过滤会话' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '默认 10' },
        withStatus: { type: 'boolean', description: '包含实时状态，默认 true' },
        all: { type: 'boolean', description: '包含已归档会话，默认 false' },
        inWork: { type: 'boolean', description: '只返回 In work 的会话' },
        busy: { type: 'boolean', description: '只返回正在运行的会话' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: toolSessions,
  },
  {
    name: 'openchamber_dispatch',
    description:
      '在 OpenChamber 新建一个 DeepSeek 工作会话并发送任务（默认使用 OpenCode Go 套餐的 opencode-go/deepseek-v4.1-flash，variant=max，agent=build），返回 sessionId 和 baselineMessageId。仅在需要新会话时使用；同一目标的后续轮次请优先用 openchamber_send 复用现有会话，以保留上下文并节省时间。默认立即返回；wait=true 时阻塞等到会话空闲并带回最后一条 assistant 回复。为保护主目录，若同一目录已有 busy/waiting 会话会拒绝派活（除非 allowConcurrent=true）。',
    inputSchema: {
      type: 'object',
      properties: {
        directory: { type: 'string', description: '工作目录绝对路径（DeepSeek 直接在该目录改代码）' },
        prompt: { type: 'string', description: '完整任务说明：目标、涉及文件、约束、验收标准、要跑的测试' },
        title: { type: 'string', description: '会话标题（简短中文或英文）' },
        model: { type: 'string', description: '默认 opencode-go/deepseek-v4.1-flash（OpenCode Go 套餐）' },
        agent: { type: 'string', description: '默认 build' },
        variant: { type: 'string', description: '默认 max（最高档）；一般不用传' },
        wait: { type: 'boolean', description: '是否等待完成，默认 false' },
        timeoutSec: { type: 'integer', minimum: 0, maximum: 900, description: 'wait=true 时最长等待秒数，默认 300' },
        allowConcurrent: { type: 'boolean', description: '跳过同目录并发检查，默认 false' },
      },
      required: ['directory', 'prompt'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    handler: serial(toolDispatch),
  },
  {
    name: 'openchamber_send',
    description:
      '给一个空闲的现有 DeepSeek 会话发送后续任务（默认的续派/复用路径，保留 DeepSeek 上下文）。sessionId 省略时自动选择该目录最近更新的空闲会话（返回 autoPicked: true 与新 baselineMessageId）；传入 sessionId 则发往指定会话。若会话 busy 或 waiting 会拒绝，先用 openchamber_wait 等它空闲。wait=true 时阻塞等到完成并带回最后一条 assistant 回复。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '可选；目标会话 id。省略时自动选择该目录最近更新的空闲会话' },
        directory: { type: 'string', description: '会话所在的绝对目录' },
        prompt: { type: 'string', description: '任务内容' },
        model: { type: 'string', description: '一般省略，沿用会话当前模型' },
        agent: { type: 'string', description: '一般省略' },
        variant: { type: 'string', description: '一般省略' },
        wait: { type: 'boolean', description: '是否等待完成，默认 false' },
        timeoutSec: { type: 'integer', minimum: 0, maximum: 900, description: 'wait=true 时最长等待秒数，默认 300' },
      },
      required: ['directory', 'prompt'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    handler: serial(toolSend),
  },
  {
    name: 'openchamber_wait',
    description:
      '阻塞等待 DeepSeek 会话不再 busy（变为 idle 或 waiting），返回状态和最后一条 assistant 回复。请传入 dispatch/send 返回的 baselineMessageId（省略时若本进程记得也会自动用），避免任务刚派出尚未开始就被误判完成。timeoutSec 默认 300、最大 900；超时返回 timedOut:true 且状态仍 busy，此时再调用一次继续等。不要快速轮询；waiting 表示需要用户到 OpenChamber 处理。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        directory: { type: 'string', description: '会话所在的绝对目录' },
        baselineMessageId: { type: 'string', description: 'dispatch/send 返回的 baselineMessageId' },
        timeoutSec: { type: 'integer', minimum: 0, maximum: 900, description: '最长等待秒数，默认 300' },
        includeLastAssistant: { type: 'boolean', description: '是否附带最后一条 assistant 回复，默认 true' },
      },
      required: ['sessionId', 'directory'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: toolWait,
  },
  {
    name: 'openchamber_messages',
    description:
      '读取 DeepSeek 会话的文本消息（默认最近 5 条）。lastAssistant=true 只取最后一条 assistant 回复；last=true 只取最后一条；all=true 取全部；长文本会按 maxChars 截断。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        directory: { type: 'string', description: '会话所在的绝对目录' },
        role: { type: 'string', enum: ['all', 'assistant', 'user'], description: '默认 all' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '默认 5' },
        last: { type: 'boolean', description: '只取最后一条符合条件的消息' },
        lastAssistant: { type: 'boolean', description: '只取最后一条 assistant 回复' },
        all: { type: 'boolean', description: '取全部文本消息' },
        maxChars: { type: 'integer', minimum: 500, maximum: 100000, description: '每条消息最大字符数，默认 20000' },
      },
      required: ['sessionId', 'directory'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: toolMessages,
  },
  {
    name: 'openchamber_track',
    description:
      '向本地可视化看板（http://127.0.0.1:4780）登记 GPT 侧的工作阶段，只写本地事件日志，不调用 OpenChamber 模型、不消耗 DeepSeek 额度。流程：开始新目标时 phase=goal（需 directory + title，可选 detail）；开始验收 phase=reviewing（需 sessionId）；开始修 bug phase=fixing（需 sessionId，detail 写 bug）；本轮验收通过 phase=done（需 sessionId）；整个目标完成 phase=goal_done（带 directory/detail）；需要用户处理 phase=blocked（detail 写原因）。',
    inputSchema: {
      type: 'object',
      properties: {
        phase: {
          type: 'string',
          enum: ['goal', 'reviewing', 'fixing', 'done', 'goal_done', 'blocked'],
          description: 'goal=新目标；reviewing=GPT 验收中；fixing=GPT 修 bug 中；done=任务本轮通过；goal_done=目标完成；blocked=等你处理',
        },
        directory: { type: 'string', description: '仓库绝对路径（goal 时必填）' },
        sessionId: { type: 'string', description: '对应 DeepSeek 会话 id（reviewing/fixing/done 必填）' },
        title: { type: 'string', description: 'goal 时的简短目标名' },
        detail: { type: 'string', description: '可选说明：用户需求摘要、bug 描述、阻塞原因或最终结果' },
      },
      required: ['phase'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    handler: toolTrack,
  },
];

// ---------------------------------------------------------------------------
// MCP stdio protocol

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));
const TOOLS_PUBLIC = TOOLS.map(({ handler, ...pub }) => pub);

const inflight = new Map();

function write(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function writeResult(id, result) {
  write({ jsonrpc: '2.0', id, result });
}

function writeError(id, code, message) {
  write({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handleRequest(msg) {
  const { id, method, params } = msg;

  if (method === 'initialize') {
    ensureDashboard();
    const protocolVersion = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18';
    writeResult(id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'openchamber-bridge', version: VERSION },
      instructions:
        'OpenChamber bridge: use openchamber_* tools to delegate implementation work to DeepSeek sessions inside OpenChamber. Dispatch with an absolute directory; pass the returned baselineMessageId to openchamber_wait; do not edit a directory while a worker session there is busy.',
    });
    return;
  }

  if (method === 'notifications/initialized' || method === 'initialized') return;
  if (method === 'notifications/cancelled') {
    const requestId = params?.requestId;
    const controller = inflight.get(requestId);
    if (controller) controller.abort();
    return;
  }
  if (method === 'ping') {
    if (id !== undefined) writeResult(id, {});
    return;
  }
  if (method === 'tools/list') {
    writeResult(id, { tools: TOOLS_PUBLIC });
    return;
  }
  if (method === 'tools/call') {
    const name = params?.name;
    const tool = TOOL_MAP.get(name);
    if (!tool) {
      writeResult(id, {
        content: [{ type: 'text', text: JSON.stringify({ error: `未知工具: ${name}` }) }],
        isError: true,
      });
      return;
    }
    const controller = new AbortController();
    inflight.set(id, controller);
    try {
      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      const result = await tool.handler(args, controller.signal);
      writeResult(id, {
        content: [{ type: 'text', text: safeJSON(result, 2) }],
      });
    } catch (error) {
      if (error?.name === 'AbortError') return;
      const payload = { error: error?.message ?? String(error), ...(error?.details ?? {}) };
      writeResult(id, {
        content: [{ type: 'text', text: safeJSON(payload, 2) }],
        isError: true,
      });
    } finally {
      inflight.delete(id);
    }
    return;
  }

  if (id !== undefined) writeError(id, -32601, 'Method not found');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (error) {
    log('invalid JSON on stdin:', error?.message ?? String(error));
    return;
  }
  if (msg && typeof msg === 'object' && typeof msg.method === 'string') {
    handleRequest(msg).catch((error) => {
      if (msg.id !== undefined) {
        writeResult(msg.id, {
          content: [{ type: 'text', text: safeJSON({ error: error?.message ?? String(error) }) }],
          isError: true,
        });
      }
    });
  }
});
rl.on('close', () => {
  for (const controller of inflight.values()) controller.abort();
  process.exit(0);
});
