#!/usr/bin/env node
// Keep Codex's stdio endpoint stable across worker reloads. Never replay a
// request after a crash: session.create/send may already have reached the API.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const worker = fileURLToPath(new URL('./bridge-worker.mjs', import.meta.url));
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const pending = new Set();
let active;
let draining = false;
let closing = false;
function send(reply) {
  if (!process.stdout.write(JSON.stringify(reply) + '\n')) input.pause();
}
process.stdout.on('drain', () => input.resume());

function launch() {
  const child = spawn(process.execPath, [worker], { stdio: ['pipe', 'pipe', 'inherit'] });
  active = child;
  // close follows spawn errors and the final stdout line.
  child.on('error', () => {});
  child.stdin.on('error', () => child.kill());
  const output = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  output.on('line', line => {
    let reply;
    try { reply = JSON.parse(line); } catch { child.kill(); return; }
    if (pending.delete(reply.id)) send(reply);
    if ((draining || closing) && !pending.size) rotate();
  });
  child.on('close', () => {
    if (active !== child) return;
    active = undefined;
    draining = false;
    for (const id of pending) {
      send({ jsonrpc: '2.0', id, error: { code: -32603,
        message: '桥工作进程中断，结果未知。请先核对会话和事件，避免重复派活。下一次调用将启动新进程。' } });
    }
    pending.clear();
  });
  return child;
}

function rotate() {
  if (!active) return;
  if (pending.size) { draining = true; return; }
  const old = active;
  active = undefined;
  draining = false;
  old.stdin.end();
}

input.on('line', line => {
  if (closing) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (typeof msg?.method !== 'string') return;
  if (msg.method === 'notifications/cancelled') {
    pending.delete(msg.params?.requestId);
    active?.stdin.write(line + '\n');
    if (draining && !pending.size) rotate();
    return;
  }
  if (msg.id !== undefined) pending.add(msg.id);
  const child = active || launch();
  child.stdin.write(line + '\n');
});
process.on('SIGHUP', rotate);
function shutdown() {
  closing = true;
  input.close();
  process.stdin.pause();
  active?.stdin.end();
}
input.on('close', () => {
  // Allow piped requests to flush. Bound shutdown if a worker is waiting on I/O.
  if (!pending.size) return shutdown();
  closing = true;
  setTimeout(() => active?.stdin.end(), 3000).unref();
});
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
