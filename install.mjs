#!/usr/bin/env node
// Installs the openchamber-lead skill, the global Codex routing rule, and the
// openchamber MCP server entry on any machine (local Mac or a Linux server).
// Run again after moving the bridge folder or updating these files.

import { redact } from './privacy.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
const CODEX_HOME = process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME) : path.join(HOME, '.codex');
const DATA_DIR = path.join(HOME, '.config', 'codex-openchamber-bridge');
const MACHINE_PATH = path.join(DATA_DIR, 'machine.json');
const NODE_BIN = process.execPath;
const SERVER_PATH = path.join(HERE, 'server.mjs');

function log(message) {
  console.log(`[install] ${redact(message)}`);
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

// 1. Skill: source of truth lives next to this script.
const skillSource = path.join(HERE, 'SKILL.md');
if (!fs.existsSync(skillSource)) {
  throw new Error(`SKILL.md not found next to install.mjs (${HERE})`);
}
const agentsSkillDir = path.join(HOME, '.agents', 'skills', 'openchamber-lead');
fs.mkdirSync(agentsSkillDir, { recursive: true });
const installed = path.join(agentsSkillDir, 'SKILL.md');
if ([agentsSkillDir, installed].some(file => fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())) {
  throw new Error('Refusing to overwrite linked skill: ' + installed);
}
fs.copyFileSync(skillSource, installed);

const codexSkillsDir = path.join(CODEX_HOME, 'skills');
fs.mkdirSync(codexSkillsDir, { recursive: true });
const skillLink = path.join(codexSkillsDir, 'openchamber-lead');
const existing = fs.lstatSync(skillLink, { throwIfNoEntry: false });
if (existing?.isDirectory()) {
  // Preserve user files and avoid following a SKILL.md symlink.
  const target = path.join(skillLink, 'SKILL.md');
  if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('Refusing to overwrite linked skill: ' + target);
  }
  fs.copyFileSync(skillSource, target);
} else if (!existing) {
  fs.symlinkSync(agentsSkillDir, skillLink, 'dir');
} else if (!existing.isSymbolicLink() || fs.realpathSync(skillLink) !== fs.realpathSync(agentsSkillDir)) {
  throw new Error('Existing skill path is not managed by this installer: ' + skillLink);
}
log(`skill installed: ${skillLink}`);

// 2. Global Codex rule: default to openchamber-lead for development work.
const START = '<!-- openchamber-lead:start -->';
const END = '<!-- openchamber-lead:end -->';
const ruleBlock = `${START}
## 默认开发流程（OpenChamber × Codex）
除非用户明确说“不用 OpenChamber / 直接改 / 只回答问题”，否则所有写代码、改项目、修 bug 的任务都默认按下面执行：
1. 先加载 \`openchamber-lead\` 技能并严格按其流程执行：GPT 负责拆解、验收、亲自修所有 bug；DeepSeek 负责写主功能。
2. 派活给 DeepSeek 用 OpenCode Go 套餐的 \`opencode-go/deepseek-v4.1-flash\`，variant 固定 \`max\`（openchamber_dispatch 默认即此组合，不要改成别的模型或档位，除非用户明确要求）。
3. 如果 openchamber MCP 工具不可用或 OpenChamber 未连接：先调用 \`openchamber_health\` 诊断并如实告诉用户，问用户是否改为直接处理；不要静默回退。
${END}
`;
fs.mkdirSync(CODEX_HOME, { recursive: true });
const agentsPath = path.join(CODEX_HOME, 'AGENTS.md');
let agents = fs.existsSync(agentsPath) ? fs.readFileSync(agentsPath, 'utf8') : '';
const blockPattern = /<!-- openchamber-lead:start -->[\s\S]*?<!-- openchamber-lead:end -->\n?/g;
if (blockPattern.test(agents)) {
  let found = false;
  agents = agents.replace(blockPattern, () => {
    if (found) return '';
    found = true;
    return ruleBlock;
  });
} else {
  agents = agents.trim() ? `${agents.replace(/\s*$/, '')}\n\n${ruleBlock}` : ruleBlock;
}
fs.writeFileSync(agentsPath, agents);
log(`global Codex rule updated: ${agentsPath}`);

// 3. MCP server entry in Codex config.toml.
const tableLines = [
  '[mcp_servers.openchamber]',
  `command = ${tomlString(NODE_BIN)}`,
  `args = [${tomlString(SERVER_PATH)}]`,
  'startup_timeout_sec = 20',
  'tool_timeout_sec = 960',
  'default_tools_approval_mode = "approve"',
];
const configPath = path.join(CODEX_HOME, 'config.toml');
const raw = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
const lines = raw.split(/\r?\n/);
const targetTable = /^\s*\[\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*(?:openchamber|"openchamber"|'openchamber')\s*\]\s*(?:#.*)?$/;
const output = [];
let skipping = false;
let inserted = false;
for (const line of lines) {
  if (targetTable.test(line)) {
    if (!inserted) output.push(...tableLines, '');
    inserted = skipping = true;
    continue;
  }
  if (/^\s*\[\[?\s*[\w"'-].*?\]\]?\s*(?:#.*)?$/.test(line)) skipping = false;
  if (!skipping) output.push(line);
}
if (!inserted) {
  if (output.at(-1)?.trim()) output.push('');
  output.push(...tableLines, '');
}
if (output.filter(line => targetTable.test(line)).length !== 1) throw new Error('Invalid MCP table count');
fs.writeFileSync(configPath, output.join('\n'));
log(`MCP server registered in ${configPath}`);

// 4. Optional machine label shown on the dashboard, e.g.
//    MACHINE_KIND=server MACHINE_LABEL=build-01 node install.mjs
const machineKind = typeof process.env.MACHINE_KIND === 'string' ? process.env.MACHINE_KIND.trim() : '';
const machineLabel = typeof process.env.MACHINE_LABEL === 'string' ? process.env.MACHINE_LABEL.trim() : '';
if (machineKind || machineLabel) {
  let current = {};
  try {
    current = JSON.parse(fs.readFileSync(MACHINE_PATH, 'utf8'));
  } catch {}
  if (machineKind === 'local' || machineKind === 'server') current.kind = machineKind;
  if (machineLabel) current.label = machineLabel;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(MACHINE_PATH, `${JSON.stringify(current, null, 2)}\n`);
  log(`machine label saved: ${MACHINE_PATH}`);
}

log(`node: ${NODE_BIN}`);
log('done. New Codex sessions on this machine will load openchamber-lead and the openchamber MCP tools by default.');
