# Codex × OpenChamber Bridge

![Node](https://img.shields.io/badge/node-%E2%89%A518-3c873a)
![License](https://img.shields.io/badge/license-MIT-d2481f)
[![test](https://github.com/VinceYann/codex-openchamber-bridge/actions/workflows/test.yml/badge.svg)](https://github.com/VinceYann/codex-openchamber-bridge/actions/workflows/test.yml)

**GPT 负责拆解和验收，DeepSeek 负责写代码，Codex 负责修 bug——全过程在一块实时看板上可见。**

一个零依赖的本地 MCP 桥 + Codex Skill + 实时任务看板，把 [Codex](https://openai.com/codex/)（ChatGPT Plus 登录）和 [OpenChamber](https://github.com/openchamber/openchamber) 里的 DeepSeek（OpenCode Go）串成一条完整的开发流水线。Codex 不再只是自己写代码，而是像技术负责人一样把任务派给 DeepSeek、等待结果、检查 diff、跑测试，并亲自修复所有 bug；每一步都写入本地看板。

![任务调度台：本机看板](docs/screenshots/dashboard-local.png)

<sub>本机看板：执行位置显示「本机」，工作流、任务列、调度流水和等你处理提醒都实时更新。</sub>

![任务调度台：服务器看板](docs/screenshots/dashboard-server.png)

<sub>服务器看板通过 SSH 隧道打开：执行位置显示「服务器 build-01」，用于区分不同机器上的工作流。</sub>

---

## 特性

- **标准 MCP stdio 服务**：9 个工具覆盖健康检查、项目/模型/会话查询、派活、续派、等待、读消息和看板阶段登记。
- **默认 Codex 总控流程**：`openchamber-lead` Skill + 全局 `~/.codex/AGENTS.md` 规则，普通开发任务默认走「GPT 总控 → DeepSeek 执行 → GPT 验收/修 bug」。
- **默认 DeepSeek Flash Max**：派活默认使用 OpenCode Go 套餐的 `opencode-go/deepseek-v4.1-flash`，variant `max`，agent `build`；每个任务也可显式覆盖。
- **执行位置可见**：看板顶栏、目标卡片和工单详情显示「本机」或「服务器 <名称>」，浏览器标题同步带上位置。
- **实时看板**：1.5 秒轮询、增量 DOM 更新、相对时间原地刷新、新卡片只播放一次入场动画；任务换列不重建卡片，不闪烁。
- **主 checkout 串行保护**：同一目录已有 busy/waiting 会话时拒绝再派活；跨进程文件锁避免重复创建。
- **重载安全**：`server.mjs` 是稳定的 MCP 入口，`bridge-worker.mjs` 是实际工作进程；更新 worker 后可 `SIGHUP` 热重载，未完成请求不会自动重放。
- **隐私保护**：事件、看板和 MCP 工具结果会对已知令牌和常见凭据格式做脱敏；看板只监听 `127.0.0.1`。
- **幂等安装器**：自动安装 Skill、写入全局规则、注册/更新 Codex MCP 配置，并支持 `machine.json` 位置标签。
- **零第三方依赖**：只用 Node 内置模块，前端也是单文件 HTML/CSS/JS。

## 架构

```mermaid
flowchart LR
  U[你] --> C[Codex / GPT<br/>ChatGPT Plus]
  C -->|MCP stdio| S[server.mjs<br/>稳定入口]
  S --> W[bridge-worker.mjs<br/>MCP 工具实现]
  W -->|OpenChamber control API| O[OpenChamber]
  O --> D[DeepSeek worker<br/>OpenCode Go · Flash Max]
  D --> R[仓库 checkout]
  C -->|验收 / 修 bug| R
  W --> E[(~/.config/.../events.jsonl)]
  E --> V[dashboard.mjs + dashboard.html]
  V --> B[浏览器看板]
```

默认情况下，Codex、OpenChamber 和 DeepSeek 会话跑在**同一台机器**上（本机 Mac 或某台 Linux 服务器），所以 GPT 能直接检查 DeepSeek 改过的同一份代码。

## 快速开始

### 前置条件

- Node.js **≥ 18**（开发验证使用 Node 22 / 24）
- Codex CLI 或 Codex App，已用 ChatGPT 登录，且支持 MCP 与 skills
- OpenChamber 正在运行（桌面 App，或通过 SSH 远程连接的 headless 服务）
- OpenCode Go 套餐可用的 DeepSeek 模型（默认 `opencode-go/deepseek-v4.1-flash` + `max`）

### 本机安装

```bash
git clone https://github.com/VinceYann/codex-openchamber-bridge.git
cd codex-openchamber-bridge

# 安装 Skill、全局默认规则和 MCP 配置
node install.mjs

# 可选：手动启动看板（通常由 MCP 桥首次调用时自动拉起）
nohup node dashboard.mjs >> ~/.config/codex-openchamber-bridge/dashboard.log 2>&1 &
```

安装后**新开一个 Codex 会话**。直接说开发任务即可，例如：

> 给当前仓库加一个 CSV 导出功能，补测试验证。

Codex 会加载 `openchamber-lead`，拆任务、派给 DeepSeek、等待完成、检查代码并跑测试，然后自己修掉发现的问题。

### 看板

- 本机：<http://127.0.0.1:4780>
- 远程服务器（端口转发到本机 4781）：

```bash
ssh -L 4781:127.0.0.1:4780 your-server
```

然后打开 <http://127.0.0.1:4781>。顶栏会显示 `执行位置 · 服务器 <名称>`，不会和本机看板混淆。

### 安装到远程服务器

把整个目录复制到服务器，在服务器上执行安装：

```bash
scp -r codex-openchamber-bridge user@your-server:~/.local/share/codex-openchamber-bridge
ssh user@your-server 'cd ~/.local/share/codex-openchamber-bridge && MACHINE_KIND=server MACHINE_LABEL=build-01 node install.mjs'
```

服务器上同样需要登录 Codex、运行 OpenChamber，并确保 OpenCode Go 套餐可用。Codex 远程控制（`codex remote-control`）如果在安装前已经启动，需要重启一次才能在远程会话里加载新的 MCP 配置。

## 工作流程

1. **目标登记**：Codex 调用 `openchamber_track({ phase: "goal" })`，看板出现当前目标。
2. **下发任务**：Codex 调用 `openchamber_dispatch`，默认创建 `opencode-go/deepseek-v4.1-flash`（variant `max`，agent `build`）的 DeepSeek 会话。
3. **DeepSeek 执行**：DeepSeek 在主 checkout 写主功能、跑测试，看板显示「DeepSeek 工作中」。
4. **等待**：Codex 调用 `openchamber_wait` 长轮询，完成后读取最后回复；等待期间不改同一仓库。
5. **GPT 验收**：Codex 自己 `git diff`、运行测试、检查边界；看板显示「GPT 验收中」。
6. **GPT 修 bug**：发现问题由 Codex **亲自修**（不派回 DeepSeek），复测通过后登记 `done`。
7. **交付**：本轮完成后继续下一任务，或调用 `goal_done` 结束目标。

`openchamber-lead` Skill 中包含完整的任务模板和规则；安装器会把 Skill 放到 `~/.agents/skills/openchamber-lead` 并软链到 `~/.codex/skills/openchamber-lead`。

## 配置

### 连接 OpenChamber

MCP 桥按以下顺序自动发现连接：

1. 环境变量 `OPENCHAMBER_BRIDGE_URL` + `OPENCHAMBER_BRIDGE_TOKEN`
2. `~/.config/codex-openchamber-bridge.json`：`{"url": "http://127.0.0.1:<port>", "token": "<client token>"}`
3. 本机 OpenChamber 桌面 App：读取 `~/.config/openchamber/settings.json` 端口，并从桌面进程参数获取桌面令牌
4. 服务器上的 headless OpenChamber：从进程参数识别 `@openchamber/web/build/server/index.js --port <port>`（loopback 无需令牌）

独立部署或带访问密码的服务器，优先使用第 1/2 种手动配置。

### 执行位置标签

`~/.config/codex-openchamber-bridge/machine.json`：

```json
{ "kind": "local", "label": "本机" }
```

或：

```json
{ "kind": "server", "label": "build-01" }
```

安装时可写入：

```bash
MACHINE_KIND=server MACHINE_LABEL=build-01 node install.mjs
```

看板顶栏、目标卡片、工单详情和浏览器标题都会显示这个位置。

### 看板刷新与数据量

前端每 1.5 秒请求一次 `/api/state`，后端实时会话状态缓存 0.9 秒。任务看板采用按会话 id 的增量更新：已有卡片复用 DOM 节点，只更新真正变化的卡片；相对时间和耗时由独立的 1 秒文本 ticker 原地刷新；新卡片只入场动画一次。

为控制体积：工单里 DeepSeek 回复摘录最多 12000 个字符；`/api/state` 最多返回最近 160 条事件；调度流水按目标过滤后最多显示 60 条。完整历史仍可在 `events.jsonl` 中查看。验收与排障步骤见 [TESTING.md](./TESTING.md)。

### 清空看板历史

```bash
rm -f ~/.config/codex-openchamber-bridge/events.jsonl
```

看板会在下一次轮询时自动归零。

## 项目结构

| 文件 | 作用 |
| --- | --- |
| `server.mjs` | 稳定的 MCP stdio 入口；管理 worker 生命周期与热重载 |
| `bridge-worker.mjs` | MCP 工具实现、OpenChamber 自动发现、派活/等待/锁/事件与脱敏 |
| `dashboard.mjs` | 看板后端：事件增量读取、状态推导、实时会话合并、`/api/state` |
| `dashboard.html` | 单文件看板前端：目标、工作流、任务列、流水、工单抽屉、主题 |
| `install.mjs` | 幂等安装 Skill、Codex 全局规则、MCP 配置和机器标签 |
| `SKILL.md` | Codex 技能：GPT 总控 / DeepSeek 执行 / GPT 验收修 bug 的流程规则 |
| `privacy.mjs` | 令牌与常见凭据格式脱敏 |
| `*.test.mjs` | 安装器、桥、看板、重载与恢复的回归测试 |
| `TESTING.md` | 可复现的测试/验收清单 |
| `examples/systemd/` | 可选的 Codex remote-control systemd 单元示例 |

## 开发与测试

```bash
npm test
# 或
node --test *.test.mjs
```

测试使用临时 HOME、临时 CODEX_HOME 和回环模拟服务，不访问真实模型，也不会修改你的项目或配置。

## 安全与隐私

- 看板只监听 `127.0.0.1:4780`，**没有内置鉴权**；不要把它暴露到公网。
- `events.jsonl` 和看板会包含任务 prompt 与 DeepSeek 回复；桥会对已知令牌和常见凭据格式做脱敏，但**不要在这些内容里粘贴秘密**。
- Codex MCP 的 `default_tools_approval_mode = "approve"` 会在安装时由安装器写入，方便自动派活；请只在你信任的本地环境和仓库中使用。
- 本仓库与 OpenAI、OpenChamber、DeepSeek 均无隶属关系；相关名称为各自所有者的商标。

## 已知限制

- 依赖 OpenChamber 的内部 `/api/openchamber/control` 接口；已在 OpenChamber 2.x 验证，后续版本仍可能变化。
- Skill、`AGENTS.md` 规则、Codex MCP 审批配置是 Codex 专用约定；桥本身是标准 MCP，其他 MCP 客户端可自行接入。
- 默认模型/档位绑定 OpenCode Go 的 `opencode-go/deepseek-v4.1-flash` + `max`；使用其他供应商时需要在派活时显式指定模型。
- 主要支持 macOS / Linux；安装器的符号链接与进程发现逻辑未针对 Windows 适配。
- 当前默认假设 Codex、OpenChamber、DeepSeek 工作目录在同一台机器上；跨机器执行需要额外的远程验收方案。

## License

MIT。见 [LICENSE](./LICENSE)。
