#!/usr/bin/env node
// Live dashboard for the Codex <-> OpenChamber bridge.
// Reads the bridge event log (~/.config/codex-openchamber-bridge/events.jsonl),
// merges live OpenChamber session status, and serves a small local web UI.

import { execFileSync } from 'node:child_process';
import { remember, redact, safeJSON } from './privacy.mjs';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST = '127.0.0.1';
const PORT = Number(process.env.OPENCHAMBER_BRIDGE_DASHBOARD_PORT) || 4780;
const EVENTS_PATH = path.join(os.homedir(), '.config', 'codex-openchamber-bridge', 'events.jsonl');
const SETTINGS_PATH = path.join(os.homedir(), '.config', 'openchamber', 'settings.json');
const MANUAL_CONFIG_PATH = path.join(os.homedir(), '.config', 'codex-openchamber-bridge.json');
const MACHINE_PATH = path.join(os.homedir(), '.config', 'codex-openchamber-bridge', 'machine.json');
const HTML_PATH = fileURLToPath(new URL('./dashboard.html', import.meta.url));
const MAX_EVENTS = 2000;

function readMachineInfo() {
  const cfg = readJson(MACHINE_PATH) || {};
  const hostname = os.hostname();
  const platform = process.platform;
  let kind = cfg.kind === 'local' || cfg.kind === 'server' ? cfg.kind : null;
  if (!kind) kind = platform === 'darwin' ? 'local' : 'server';
  const rawLabel = typeof cfg.label === 'string' && cfg.label.trim() ? cfg.label.trim() : '';
  const label = rawLabel || (kind === 'local' ? '本机' : hostname.replace(/\.local$/, ''));
  const display = kind === 'local' ? (label === '本机' ? '本机' : `本机 · ${label}`) : `服务器 ${label}`;
  return { kind, label, display, hostname, platform };
}

// ---------------------------------------------------------------------------
// OpenChamber connection (read-only control actions)

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function discoverConnection() {
  const envUrl = process.env.OPENCHAMBER_BRIDGE_URL;
  const envToken = process.env.OPENCHAMBER_BRIDGE_TOKEN;
  if (envUrl && envToken) return { baseUrl: envUrl.replace(/\/+$/, ''), token: envToken, source: 'env' };

  const manual = readJson(MANUAL_CONFIG_PATH);
  if (manual && typeof manual.url === 'string' && typeof manual.token === 'string' && manual.token) {
    return { baseUrl: manual.url.replace(/\/+$/, ''), token: manual.token, source: 'config' };
  }

  const settings = readJson(SETTINGS_PATH);
  const desiredPort = Number.isFinite(settings?.desktopLocalPort) ? Number(settings.desktopLocalPort) : null;
  const candidates = [];
  let localWebPort = null;
  try {
    const psBin = fs.existsSync('/bin/ps') ? '/bin/ps' : '/usr/bin/ps';
    const out = execFileSync(psBin, ['-axww', '-o', 'command'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    for (const line of out.split('\n')) {
      if (line.includes('@openchamber/web/build/server/index.js')) {
        const portMatch = /--port[= ](\d+)/.exec(line);
        if (portMatch) localWebPort = Number(portMatch[1]);
      }
      if (!line.includes('--openchamber-client-token=')) continue;
      const token = /--openchamber-client-token=(oc_client_desktop_[A-Za-z0-9_-]+)/.exec(line)?.[1];
      if (!token) continue;
      const ports = [];
      for (const m of line.matchAll(/--openchamber-local-origin=http:\/\/127\.0\.0\.1:(\d+)/g)) ports.push(Number(m[1]));
      for (const m of line.matchAll(/--openchamber-api-base-url=http:\/\/127\.0\.0\.1:(\d+)/g)) ports.push(Number(m[1]));
      candidates.push({ token, ports });
    }
  } catch {}

  if (desiredPort) {
    const match = candidates.find((c) => c.ports.includes(desiredPort)) || candidates[0];
    if (match) return { baseUrl: `http://127.0.0.1:${desiredPort}`, token: match.token, source: 'desktop-token' };
  }
  if (candidates.length > 0) {
    const chosen = candidates[0];
    return { baseUrl: `http://127.0.0.1:${chosen.ports[0] || desiredPort || 57123}`, token: chosen.token, source: 'desktop-token' };
  }
  if (localWebPort) {
    return { baseUrl: `http://127.0.0.1:${localWebPort}`, token: '', source: 'local-web' };
  }
  if (process.env.OPENCHAMBER_AGENT_TOOL_URL && process.env.OPENCHAMBER_AGENT_TOOL_TOKEN) {
    const u = new URL(process.env.OPENCHAMBER_AGENT_TOOL_URL);
    return { baseUrl: `http://${u.host}`, token: process.env.OPENCHAMBER_AGENT_TOOL_TOKEN, source: 'agent-tool-env' };
  }
  if (desiredPort) {
    return { baseUrl: `http://127.0.0.1:${desiredPort}`, token: '', source: 'local-desktop' };
  }
  throw new Error('OpenChamber 桌面服务未运行或找不到桌面令牌');
}

let connectionCache = null;

async function control(action, input = {}, timeoutMs = 3000) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (!connectionCache) connectionCache = discoverConnection();
      const conn = connectionCache;
      remember(conn.token);
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (conn.token) headers.Authorization = `Bearer ${conn.token}`;
      const res = await fetch(`${conn.baseUrl}/api/openchamber/control`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ action, input }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {}
      if (res.status === 401 || res.status === 403) {
        connectionCache = null;
        lastError = new Error(`OpenChamber 认证失败 (HTTP ${res.status})`);
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return data ?? {};
    } catch (error) {
      if (error?.message?.startsWith('OpenChamber 认证失败')) {
        lastError = error;
        continue;
      }
      connectionCache = null;
      if (attempt === 1) throw error;
      lastError = error;
    }
  }
  throw lastError ?? new Error('OpenChamber 请求失败');
}

// ---------------------------------------------------------------------------
// Incremental event log reader

let cache = { offset: 0, remainder: '', events: [] };

function readEvents() {
  let stat;
  try {
    stat = fs.statSync(EVENTS_PATH);
  } catch {
    if (cache.offset !== 0 || cache.events.length > 0) cache = { offset: 0, remainder: '', events: [] };
    return cache.events;
  }
  if (stat.size < cache.offset) cache = { offset: 0, remainder: '', events: [] };
  if (stat.size > cache.offset) {
    const length = stat.size - cache.offset;
    const buffer = Buffer.alloc(length);
    const fd = fs.openSync(EVENTS_PATH, 'r');
    try {
      fs.readSync(fd, buffer, 0, length, cache.offset);
    } finally {
      fs.closeSync(fd);
    }
    cache.offset = stat.size;
    const chunk = cache.remainder + buffer.toString('utf8');
    const lines = chunk.split('\n');
    cache.remainder = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const event = JSON.parse(trimmed);
        if (event && typeof event === 'object' && typeof event.type === 'string') cache.events.push(event);
      } catch {}
    }
    if (cache.events.length > MAX_EVENTS) cache.events.splice(0, cache.events.length - MAX_EVENTS);
  }
  return cache.events;
}

// ---------------------------------------------------------------------------
// State derivation

function deriveState(events, liveById, connected, liveError) {
  const goals = [];
  const goalById = new Map();
  const latestGoalByDir = new Map();
  let latestGoalId = null;
  const tasks = new Map();

  const meta = { title: '', directory: '' };

  function goalForDirectory(directory, ts) {
    const gid = latestGoalByDir.get(directory);
    if (gid && goalById.has(gid)) return goalById.get(gid);
    const id = `implicit:${directory || 'unknown'}`;
    if (!goalById.has(id)) {
      const goal = {
        id,
        title: '直接指令',
        detail: '未用 openchamber_track 声明目标时，自动按目录归组。',
        directory: directory || '',
        startedAt: ts,
        doneAt: null,
        summary: null,
        blocked: null,
        implicit: true,
      };
      goals.push(goal);
      goalById.set(id, goal);
      latestGoalByDir.set(directory, id);
      if (!latestGoalId) latestGoalId = id;
    }
    return goalById.get(id);
  }

  function getOrCreateTask(event, fallbackTitle) {
    const sessionId = event.sessionId;
    let task = tasks.get(sessionId);
    if (task) return task;
    const directory = event.directory || '';
    const live = liveById.get(sessionId);
    const goal = goalForDirectory(directory, event.ts);
    task = {
      id: sessionId,
      title: fallbackTitle || live?.title || event.title || 'DeepSeek 会话',
      directory,
      model: live?.model ?? null,
      agent: live?.agent ?? null,
      goalId: goal.id,
      createdAt: event.ts,
      updatedAt: event.ts,
      phase: 'working',
      phaseDetail: null,
      blockedReason: null,
      doneAt: null,
      rounds: [],
    };
    tasks.set(sessionId, task);
    return task;
  }

  function latestRound(task, event) {
    if (task.rounds.length === 0) {
      task.rounds.push({ index: 1, prompt: null, sentAt: event.ts, reply: null, wait: null });
    }
    return task.rounds[task.rounds.length - 1];
  }

  function clearGoalBlocked(task) {
    if (!task) return;
    const goal = goalById.get(task.goalId);
    if (goal) goal.blocked = null;
  }

  const eventGoalId = new WeakMap();

  for (const event of events) {
    if (!event || typeof event.type !== 'string') continue;
    const ts = Number(event.ts) || 0;
    switch (event.type) {
      case 'goal': {
        if (!event.goalId || goalById.has(event.goalId)) {
          if (event.goalId) eventGoalId.set(event, event.goalId);
          break;
        }
        const goal = {
          id: event.goalId,
          title: event.title || '未命名目标',
          detail: event.detail || '',
          directory: event.directory || '',
          startedAt: ts,
          doneAt: null,
          summary: null,
          blocked: null,
          implicit: false,
        };
        goals.push(goal);
        goalById.set(goal.id, goal);
        latestGoalId = goal.id;
        if (goal.directory) latestGoalByDir.set(goal.directory, goal.id);
        eventGoalId.set(event, goal.id);
        break;
      }
      case 'goal_done': {
        let goal = event.directory ? goalById.get(latestGoalByDir.get(event.directory)) : null;
        if (!goal) goal = goalById.get(latestGoalId);
        if (!goal) break;
        eventGoalId.set(event, goal.id);
        goal.doneAt = ts;
        goal.summary = event.detail || goal.summary || '';
        goal.blocked = null;
        for (const task of tasks.values()) {
          if (task.goalId !== goal.id) continue;
          if (['awaiting_review', 'reviewing', 'fixing', 'blocked'].includes(task.phase)) {
            task.phase = 'done';
            task.doneAt = ts;
            task.blockedReason = null;
            task.updatedAt = Math.max(task.updatedAt, ts);
          }
        }
        break;
      }
      case 'dispatch': {
        if (!event.sessionId) break;
        let task = tasks.get(event.sessionId);
        if (!task) {
          task = getOrCreateTask(event, event.title);
        }
        if (event.title) task.title = event.title;
        if (event.directory) task.directory = event.directory;
        if (event.model) task.model = event.variant ? `${event.model} (${event.variant})` : event.model;
        if (event.agent) task.agent = event.agent;
        task.phase = 'working';
        task.phaseDetail = null;
        task.blockedReason = null;
        task.doneAt = null;
        task.updatedAt = ts;
        task.rounds.push({ index: task.rounds.length + 1, prompt: event.prompt ?? '', sentAt: ts, reply: null, wait: null });
        clearGoalBlocked(task);
        eventGoalId.set(event, task.goalId);
        break;
      }
      case 'send': {
        if (!event.sessionId) break;
        const task = getOrCreateTask(event, event.title);
        if (event.directory) task.directory = event.directory;
        if (event.model) task.model = event.model;
        if (event.agent) task.agent = event.agent;
        task.phase = 'working';
        task.phaseDetail = null;
        task.blockedReason = null;
        task.doneAt = null;
        task.updatedAt = ts;
        task.rounds.push({ index: task.rounds.length + 1, prompt: event.prompt ?? '', sentAt: ts, reply: null, wait: null });
        clearGoalBlocked(task);
        eventGoalId.set(event, task.goalId);
        break;
      }
      case 'wait_result': {
        if (!event.sessionId) break;
        const task = getOrCreateTask(event);
        if (event.directory && !task.directory) task.directory = event.directory;
        const round = latestRound(task, event);
        const statusType = event.statusType || 'unknown';
        const timedOut = event.timedOut === true;
        round.wait = { statusType, timedOut, waitedSec: event.waitedSec ?? null, at: ts };
        if (event.text) round.reply = { text: event.text, messageId: event.messageId ?? null, at: ts };
        if (statusType === 'idle' && !timedOut) {
          if (['working', 'waiting_user', 'awaiting_review'].includes(task.phase)) task.phase = 'awaiting_review';
          task.blockedReason = null;
        } else if (statusType === 'waiting') {
          if (task.phase !== 'done') {
            task.phase = 'waiting_user';
            task.blockedReason = 'DeepSeek 正在等你处理（问题 / 权限 / 页面）';
          }
        }
        task.updatedAt = ts;
        eventGoalId.set(event, task.goalId);
        break;
      }
      case 'reviewing': {
        if (!event.sessionId) break;
        const task = getOrCreateTask(event);
        task.phase = 'reviewing';
        task.phaseDetail = event.detail || null;
        task.blockedReason = null;
        task.updatedAt = ts;
        clearGoalBlocked(task);
        eventGoalId.set(event, task.goalId);
        break;
      }
      case 'fixing': {
        if (!event.sessionId) break;
        const task = getOrCreateTask(event);
        task.phase = 'fixing';
        task.phaseDetail = event.detail || null;
        task.blockedReason = null;
        task.updatedAt = ts;
        clearGoalBlocked(task);
        eventGoalId.set(event, task.goalId);
        break;
      }
      case 'done': {
        if (!event.sessionId) break;
        const task = getOrCreateTask(event);
        task.phase = 'done';
        task.doneAt = ts;
        task.phaseDetail = event.detail || null;
        task.blockedReason = null;
        task.updatedAt = ts;
        clearGoalBlocked(task);
        eventGoalId.set(event, task.goalId);
        break;
      }
      case 'blocked': {
        if (event.sessionId) {
          const task = getOrCreateTask(event);
          task.phase = 'blocked';
          task.blockedReason = event.detail || '需要你处理';
          task.updatedAt = ts;
          eventGoalId.set(event, task.goalId);
        } else {
          const goal = event.directory ? goalById.get(latestGoalByDir.get(event.directory)) : goalById.get(latestGoalId);
          if (goal && !goal.doneAt) {
            goal.blocked = { detail: event.detail || '需要你处理', at: ts };
            eventGoalId.set(event, goal.id);
          }
        }
        break;
      }
      default:
        break;
    }
  }

  function effectiveStage(task, liveStatus) {
    const phase = task.phase;
    if (phase === 'done') return 'done';
    if (phase === 'blocked') return 'blocked';
    if (phase === 'reviewing') return 'reviewing';
    if (phase === 'fixing') return 'fixing';
    const lastRound = task.rounds[task.rounds.length - 1];
    const lastWait = lastRound?.wait;
    if (phase === 'waiting_user') {
      if (liveStatus === 'idle') return 'awaiting_review';
      return 'waiting';
    }
    if (phase === 'awaiting_review') {
      if (liveStatus === 'busy') return 'working';
      return 'awaiting_review';
    }
    // working / starting
    if (liveStatus === 'waiting') return 'waiting';
    if (liveStatus === 'busy') return 'working';
    if (lastWait && lastWait.statusType === 'idle' && !lastWait.timedOut) return 'awaiting_review';
    if (liveStatus === 'idle' && !lastWait) {
      // Just dispatched: give OpenChamber a moment to show busy; if the wait
      // already timed out it stays in working.
      return 'starting';
    }
    return task.rounds.length > 0 ? 'working' : 'starting';
  }

  function columnOf(stage) {
    if (stage === 'starting' || stage === 'working') return 'working';
    if (stage === 'awaiting_review') return 'awaiting_review';
    if (stage === 'reviewing' || stage === 'fixing') return 'gpt';
    if (stage === 'waiting' || stage === 'blocked') return 'waiting';
    return 'done';
  }

  const taskList = [];
  for (const task of tasks.values()) {
    const live = liveById.get(task.id);
    const liveStatus = live?.status?.type ?? null;
    if (live?.title && (!task.title || task.title === 'DeepSeek 会话')) task.title = live.title;
    if (live?.model) task.model = live.model;
    if (live?.agent) task.agent = live.agent;
    const stage = effectiveStage(task, liveStatus);
    const goal = goalById.get(task.goalId);
    task.liveStatus = liveStatus;
    task.liveWaitingOn = live?.status?.waitingOn ?? null;
    task.stage = stage;
    task.column = columnOf(stage);
    task.updatedAt = Math.max(task.updatedAt, live?.updatedAt ? new Date(live.updatedAt).getTime() || 0 : 0);
    taskList.push({ ...task, goalTitle: goal?.title ?? null });
  }
  taskList.sort((a, b) => b.updatedAt - a.updatedAt);

  for (const goal of goals) {
    const own = taskList.filter((t) => t.goalId === goal.id);
    const done = own.filter((t) => t.column === 'done').length;
    goal.progress = { total: own.length, done, active: own.length - done };
    goal.status = goal.doneAt ? 'done' : goal.blocked ? 'blocked' : 'active';
  }
  goals.sort((a, b) => b.startedAt - a.startedAt);

  const taskTitleById = new Map(taskList.map((t) => [t.id, t.title]));
  const goalTitleById = new Map(goals.map((g) => [g.id, g.title]));
  const taskById = new Map(taskList.map((t) => [t.id, t]));
  const enrichedEvents = events.slice(-160).map((event) => {
    const task = event.sessionId ? taskById.get(event.sessionId) : null;
    const resolvedGoalId = eventGoalId.get(event) ?? task?.goalId ?? (event.goalId ?? null);
    const goal = resolvedGoalId ? goalById.get(resolvedGoalId) : null;
    const base = {
      ts: event.ts,
      type: event.type,
      goalId: resolvedGoalId,
      lane:
        event.type === 'wait_result'
          ? 'deepseek'
          : ['goal', 'goal_done', 'reviewing', 'fixing', 'done', 'blocked', 'dispatch', 'send'].includes(event.type)
            ? 'gpt'
            : 'system',
      sessionId: event.sessionId ?? null,
      taskTitle: event.sessionId ? taskTitleById.get(event.sessionId) ?? event.title ?? null : null,
      goalTitle: goal?.title ?? event.title ?? null,
    };
    switch (event.type) {
      case 'goal':
        return { ...base, title: event.title, detail: event.detail };
      case 'goal_done':
        return { ...base, detail: event.detail };
      case 'dispatch':
        return { ...base, prompt: event.prompt, model: event.model };
      case 'send':
        return { ...base, prompt: event.prompt };
      case 'wait_result':
        return {
          ...base,
          statusType: event.statusType,
          timedOut: event.timedOut === true,
          waitedSec: event.waitedSec,
          replyText: event.text ?? null,
        };
      default:
        return { ...base, detail: event.detail ?? null };
    }
  });

  return {
    now: Date.now(),
    machine: readMachineInfo(),
    connected,
    openchamberUrl: connectionCache?.baseUrl ?? null,
    liveError: liveError ?? null,
    latestGoalId,
    goals: goals.map((g) => ({
      id: g.id,
      title: g.title,
      detail: g.detail,
      directory: g.directory,
      startedAt: g.startedAt,
      doneAt: g.doneAt,
      summary: g.summary,
      blocked: g.blocked,
      implicit: g.implicit,
      status: g.status,
      progress: g.progress,
    })),
    tasks: taskList,
    events: enrichedEvents,
  };
}

let liveCache = { at: 0, result: null };

async function getLiveSessions() {
  const now = Date.now();
  if (liveCache.result && now - liveCache.at < 900) return liveCache.result;
  try {
    const res = await control('session.list', { limit: 100, withStatus: true }, 2500);
    const sessions = Array.isArray(res?.sessions) ? res.sessions : [];
    const result = { ok: true, sessions, error: null };
    liveCache = { at: now, result };
    return result;
  } catch (error) {
    const result = { ok: false, sessions: [], error: error?.message ?? String(error) };
    liveCache = { at: now, result };
    return result;
  }
}

async function buildState() {
  const events = readEvents();
  const live = await getLiveSessions();
  const liveById = new Map();
  for (const session of live.sessions) {
    const status = session.status && typeof session.status === 'object' ? session.status : { type: session.status };
    liveById.set(session.id, {
      id: session.id,
      title: session.title ?? null,
      directory: session.directory ?? null,
      model:
        session.model && typeof session.model === 'object'
          ? `${session.model.providerID ?? ''}/${session.model.id ?? session.model.modelID ?? ''}${session.model.variant ? ` (${session.model.variant})` : ''}`
          : session.model ?? null,
      agent: session.agent ?? null,
      status,
      updatedAt: session.updated,
    });
  }
  return deriveState(events, liveById, live.ok, live.error);
}

// ---------------------------------------------------------------------------
// HTTP server

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`);
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = fs.readFileSync(HTML_PATH, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      const state = await buildState();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(safeJSON(state));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, service: 'openchamber-bridge-dashboard', port: PORT }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'not found' }));
  } catch (error) {
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: '看板状态读取失败' }));
  }
});

server.on('error', (error) => {
  if (error?.code === 'EADDRINUSE') {
    console.error(`[dashboard] port ${PORT} already in use; assuming another dashboard instance is running.`);
    process.exit(0);
  }
  console.error('[dashboard] server error:', redact(error?.message ?? String(error)));
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`[dashboard] OpenChamber bridge dashboard: http://${HOST}:${PORT}`);
});
