// Isolated regression tests for install.mjs.
// Every install runs in a throwaway HOME/CODEX_HOME and cleans up afterwards.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_DIR = path.dirname(fileURLToPath(import.meta.url));
const INSTALLER = path.join(REPO_DIR, 'install.mjs');
const SKILL_SOURCE = path.join(REPO_DIR, 'SKILL.md');

const RULE_START = '<!-- openchamber-lead:start -->';
const RULE_END = '<!-- openchamber-lead:end -->';
const MCP_HEADER = '[mcp_servers.openchamber]';
const EXPECTED_MCP_TABLE = [
  MCP_HEADER,
  `command = ${JSON.stringify(process.execPath)}`,
  `args = [${JSON.stringify(path.join(REPO_DIR, 'server.mjs'))}]`,
  'startup_timeout_sec = 20',
  'tool_timeout_sec = 960',
  'default_tools_approval_mode = "approve"',
].join('\n');

function createSandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-install-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const home = path.join(root, 'home');
  const codexHome = path.join(root, 'codex-home');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });

  assert.notEqual(path.resolve(home), path.resolve(os.homedir()));
  if (process.env.CODEX_HOME) {
    assert.notEqual(path.resolve(codexHome), path.resolve(process.env.CODEX_HOME));
  }

  return {
    home,
    codexHome,
    agentsPath: path.join(codexHome, 'AGENTS.md'),
    configPath: path.join(codexHome, 'config.toml'),
    agentsSkillDir: path.join(home, '.agents', 'skills', 'openchamber-lead'),
    codexSkillDir: path.join(codexHome, 'skills', 'openchamber-lead'),
  };
}

function runInstall(sandbox) {
  const env = { ...process.env, HOME: sandbox.home, CODEX_HOME: sandbox.codexHome };
  delete env.MACHINE_KIND;
  delete env.MACHINE_LABEL;

  const result = spawnSync(process.execPath, [INSTALLER], {
    cwd: REPO_DIR,
    env,
    encoding: 'utf8',
  });
  assert.equal(
    result.status,
    0,
    `install.mjs exited with ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
}

function countOccurrences(text, needle) {
  return text.split(needle).length - 1;
}

function countMcpTables(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => /^\s*\[mcp_servers\.openchamber\]\s*$/.test(line))
    .length;
}

function getTableBlock(text, header) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === header);
  if (start === -1) return null;

  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n').trim();
}

function getRuleBlock(text) {
  const start = text.indexOf(RULE_START);
  const end = text.indexOf(RULE_END);
  assert.notEqual(start, -1, 'missing openchamber-lead start marker');
  assert.notEqual(end, -1, 'missing openchamber-lead end marker');
  assert.ok(end > start, 'rule end marker must follow start marker');
  return text.slice(start, end + RULE_END.length);
}

function assertCanonicalMcpTable(config) {
  assert.equal(countMcpTables(config), 1, 'expected exactly one openchamber MCP table');
  assert.equal(getTableBlock(config, MCP_HEADER), EXPECTED_MCP_TABLE);
}

function assertSkillUpdated(sandbox) {
  const source = fs.readFileSync(SKILL_SOURCE, 'utf8');
  const installedSkill = path.join(sandbox.agentsSkillDir, 'SKILL.md');
  const linkedSkill = path.join(sandbox.codexSkillDir, 'SKILL.md');

  assert.ok(fs.existsSync(installedSkill), 'installed SKILL.md is missing');
  assert.ok(fs.existsSync(linkedSkill), 'Codex skills SKILL.md is missing');
  assert.equal(fs.readFileSync(installedSkill, 'utf8'), source);
  assert.equal(fs.readFileSync(linkedSkill, 'utf8'), source);
}

test('repeated install is idempotent and installs the skill', (t) => {
  const sandbox = createSandbox(t);

  runInstall(sandbox);
  const firstAgents = fs.readFileSync(sandbox.agentsPath, 'utf8');
  const firstConfig = fs.readFileSync(sandbox.configPath, 'utf8');

  assert.equal(countOccurrences(firstAgents, RULE_START), 1);
  assert.equal(countOccurrences(firstAgents, RULE_END), 1);
  assertCanonicalMcpTable(firstConfig);
  assertSkillUpdated(sandbox);

  runInstall(sandbox);
  const secondAgents = fs.readFileSync(sandbox.agentsPath, 'utf8');
  const secondConfig = fs.readFileSync(sandbox.configPath, 'utf8');

  assert.equal(secondAgents, firstAgents);
  assert.equal(secondConfig, firstConfig);
  assert.equal(countOccurrences(secondAgents, RULE_START), 1);
  assert.equal(countOccurrences(secondAgents, RULE_END), 1);
  assertCanonicalMcpTable(secondConfig);
  assertSkillUpdated(sandbox);
});

test('merges two existing rule blocks into one and keeps surrounding text', (t) => {
  const sandbox = createSandbox(t);
  const seeded = [
    '# My global rules',
    '',
    'Keep this opening note.',
    '',
    RULE_START,
    'OLD RULE ONE',
    RULE_END,
    '',
    'Keep the note between the blocks.',
    '',
    RULE_START,
    'OLD RULE TWO',
    RULE_END,
    '',
    'Keep this closing note.',
    '',
  ].join('\n');
  fs.writeFileSync(sandbox.agentsPath, seeded);

  runInstall(sandbox);
  const agents = fs.readFileSync(sandbox.agentsPath, 'utf8');

  assert.equal(countOccurrences(agents, RULE_START), 1);
  assert.equal(countOccurrences(agents, RULE_END), 1);
  assert.doesNotMatch(agents, /OLD RULE (ONE|TWO)/);
  assert.ok(agents.includes('# My global rules'));
  assert.ok(agents.includes('Keep this opening note.'));
  assert.ok(agents.includes('Keep the note between the blocks.'));
  assert.ok(agents.includes('Keep this closing note.'));
  assert.ok(agents.indexOf('Keep this opening note.') < agents.indexOf('Keep the note between the blocks.'));
  assert.ok(agents.indexOf('Keep the note between the blocks.') < agents.indexOf('Keep this closing note.'));

  const baseline = createSandbox(t);
  runInstall(baseline);
  const baselineAgents = fs.readFileSync(baseline.agentsPath, 'utf8');
  assert.equal(countOccurrences(baselineAgents, RULE_START), 1);
  assert.equal(getRuleBlock(agents), getRuleBlock(baselineAgents));

  runInstall(sandbox);
  assert.equal(fs.readFileSync(sandbox.agentsPath, 'utf8'), agents);
  assert.equal(countOccurrences(fs.readFileSync(sandbox.agentsPath, 'utf8'), RULE_START), 1);
});

test('merges duplicate openchamber MCP tables into one canonical table', (t) => {
  const sandbox = createSandbox(t);
  const seeded = [
    '# user config',
    'model = "gpt-5"',
    '',
    MCP_HEADER,
    'command = "/old/one/node"',
    'args = ["/old/one/server.mjs"]',
    'startup_timeout_sec = 5',
    '',
    '[mcp_servers.github]',
    'command = "npx"',
    'args = ["-y", "@modelcontextprotocol/server-github"]',
    '',
    MCP_HEADER,
    'command = "/old/two/node"',
    'args = ["/old/two/server.mjs"]',
    'tool_timeout_sec = 10',
    '',
    '[profiles.work]',
    'approval_policy = "on-request"',
    '',
  ].join('\n');
  fs.writeFileSync(sandbox.configPath, seeded);

  runInstall(sandbox);
  const config = fs.readFileSync(sandbox.configPath, 'utf8');

  assertCanonicalMcpTable(config);
  assert.equal(countOccurrences(config, '/old/one'), 0);
  assert.equal(countOccurrences(config, '/old/two'), 0);
  assert.ok(config.includes('# user config'));
  assert.ok(config.includes('model = "gpt-5"'));
  assert.equal(
    getTableBlock(config, '[mcp_servers.github]'),
    ['[mcp_servers.github]', 'command = "npx"', 'args = ["-y", "@modelcontextprotocol/server-github"]'].join('\n'),
  );
  assert.equal(
    getTableBlock(config, '[profiles.work]'),
    ['[profiles.work]', 'approval_policy = "on-request"'].join('\n'),
  );

  runInstall(sandbox);
  const configAfterSecondRun = fs.readFileSync(sandbox.configPath, 'utf8');
  assertCanonicalMcpTable(configAfterSecondRun);
  assert.equal(configAfterSecondRun, config);
});

test('preserves unrelated TOML tables and top-level settings', (t) => {
  const sandbox = createSandbox(t);
  const preservedSnippets = [
    '# my own Codex config',
    'model = "gpt-5"',
    'approval_policy = "on-request"',
    [
      '[mcp_servers.github]',
      'command = "npx"',
      'args = ["-y", "@modelcontextprotocol/server-github"]',
      'env = { GITHUB_TOKEN = "dummy" }',
    ].join('\n'),
    [
      '[profiles.work]',
      'model = "gpt-5"',
      'approval_policy = "on-request"',
    ].join('\n'),
    [
      '[projects."/tmp/example"]',
      'trust_level = "trusted"',
    ].join('\n'),
  ];
  const seeded = `${preservedSnippets[0]}\n${preservedSnippets.slice(1, 3).join('\n')}\n\n${preservedSnippets.slice(3).join('\n\n')}\n`;
  fs.writeFileSync(sandbox.configPath, seeded);

  runInstall(sandbox);
  const config = fs.readFileSync(sandbox.configPath, 'utf8');

  assertCanonicalMcpTable(config);
  for (const snippet of preservedSnippets) {
    assert.ok(config.includes(snippet), `missing preserved config content:\n${snippet}`);
  }
  assert.ok(config.indexOf('model = "gpt-5"') < config.search(/^\[/m), 'top-level setting moved below a table');
});

test('preserves user files in a real same-name Codex skill directory and updates SKILL.md', (t) => {
  const sandbox = createSandbox(t);
  fs.mkdirSync(path.join(sandbox.codexSkillDir, 'notes'), { recursive: true });
  fs.writeFileSync(path.join(sandbox.codexSkillDir, 'SKILL.md'), 'stale skill\n');
  fs.writeFileSync(path.join(sandbox.codexSkillDir, 'user-notes.md'), 'keep my local notes\n');
  fs.writeFileSync(path.join(sandbox.codexSkillDir, 'notes', 'extra.txt'), 'keep nested notes\n');

  runInstall(sandbox);

  assert.equal(
    fs.readFileSync(path.join(sandbox.codexSkillDir, 'user-notes.md'), 'utf8'),
    'keep my local notes\n',
  );
  assert.equal(
    fs.readFileSync(path.join(sandbox.codexSkillDir, 'notes', 'extra.txt'), 'utf8'),
    'keep nested notes\n',
  );
  assertSkillUpdated(sandbox);
});

test('preserves user files in a real installed skill directory while refreshing SKILL.md', (t) => {
  const sandbox = createSandbox(t);
  fs.mkdirSync(sandbox.agentsSkillDir, { recursive: true });
  fs.writeFileSync(path.join(sandbox.agentsSkillDir, 'SKILL.md'), 'stale skill\n');
  fs.writeFileSync(path.join(sandbox.agentsSkillDir, 'user-notes.md'), 'keep my installed notes\n');

  runInstall(sandbox);

  assert.equal(
    fs.readFileSync(path.join(sandbox.agentsSkillDir, 'user-notes.md'), 'utf8'),
    'keep my installed notes\n',
  );
  assertSkillUpdated(sandbox);
  assert.equal(
    fs.readFileSync(path.join(sandbox.codexSkillDir, 'user-notes.md'), 'utf8'),
    'keep my installed notes\n',
  );
});
