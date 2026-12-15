# Codex × OpenChamber Bridge

[![Tests](https://github.com/VinceYann/codex-openchamber-bridge/actions/workflows/test.yml/badge.svg)](https://github.com/VinceYann/codex-openchamber-bridge/actions/workflows/test.yml)
![Node.js](https://img.shields.io/badge/Node.js-18%2B-08776d)
[![MIT](https://img.shields.io/badge/license-MIT-b63c18)](LICENSE)

**在 Codex 里提需求，交给 DeepSeek 实现，再由 Codex 验收和修复。** 打开本地看板，随时查看代码改到了哪一步、哪个任务需要你处理。

[快速开始](#快速开始) · [看板预览](#看板预览) · [远程部署](#远程部署) · [配置与维护](#配置与维护) · [隐私边界](#隐私边界) · [测试指南](TESTING.md)

## 工作原理

![Codex 通过 MCP 桥向 OpenChamber 派活。DeepSeek 写入代码后，Codex 在同一工作目录验收和修复。看板合并桥事件和实时会话状态。](docs/architecture.svg)

**实线**表示派活与代码操作，**虚线**表示看板读取的数据。[放大查看架构图](docs/architecture.svg)

| 阶段 | 谁来做 | 你能看到什么 |
| --- | --- | --- |
| 拆解 | [Codex](https://openai.com/codex/) 加载 [调度规则](SKILL.md)，登记目标并检查目录 | 当前目标、执行位置、任务拆分 |
| 实现 | [OpenChamber](https://github.com/openchamber/openchamber) 中的 DeepSeek 直接修改工作目录 | 工单、模型、进度和等待提醒 |
| 验收 | DeepSeek 空闲后，Codex 检查差异、运行测试并修复问题 | 待验收、GPT 处理中、完成 |

同一目录默认串行执行。桥用跨进程文件锁协调请求，发现正在运行或等待处理的会话时会拒绝重复派活。

同一目标内的多次迭代默认复用同一个 DeepSeek 会话：首轮用 `openchamber_dispatch` 新建，后续用 `openchamber_send` 发回该会话（省略 `sessionId` 时自动选择该目录最近更新的空闲会话），只有没有可用空闲会话、切换到无关任务、上下文过长或用户明确要求新会话时才新建，以保留上下文并节省时间。

## 快速开始

需要 macOS 或 Linux、Node.js **18+**、已登录且支持 MCP 和 Skills 的 Codex，以及正在运行的 OpenChamber。桥只用 Node 内置模块，无需安装 npm 依赖。

默认使用 OpenCode Go 的 `opencode-go/deepseek-v4.1-flash`，档位 `max`，代理 `build`。请先确认账户可用，或在派活时明确指定其他可用模型和档位。

> [!IMPORTANT]
> 安装会更新 Codex **全局**开发规则，并为该 MCP 设置 `default_tools_approval_mode = "approve"`。工作会话直接修改当前仓库，任务内容可能发送给模型服务商。请在可信环境中使用，先阅读[隐私边界](#隐私边界)。

### 1. 安装桥与 Skill

```bash
git clone https://github.com/VinceYann/codex-openchamber-bridge.git
cd codex-openchamber-bridge
node install.mjs
```

<details>
<summary>安装会修改哪些文件？</summary>

| 默认位置 | 变化 |
| --- | --- |
| `~/.agents/skills/openchamber-lead/SKILL.md` | 安装调度规则，并在 `~/.codex/skills/` 下建立链接或更新同名技能 |
| `~/.codex/AGENTS.md` | 合并并更新默认开发规则块 |
| `~/.codex/config.toml` | 注册 `openchamber`，记录 Node 和入口脚本的绝对路径 |

已有的同名真实技能目录会保留其他文件。移动桥目录或更换 Node 路径后，请在新的安装目录重新执行 `node install.mjs`。详见 [install.mjs](install.mjs)。

</details>

### 2. 确认连接

**新开一个 Codex 会话**，先做一次不派活的检查。

> 只回答问题。调用 `openchamber_health`，告诉我连接状态、默认模型和档位。

返回 `connected: true` 后即可开始。若工具没有出现，运行 `codex mcp get openchamber` 检查注册信息。若工具可用但未连接，检查 [OpenChamber 连接配置](#配置与维护)。

### 3. 试一次真实任务

在临时项目中向 Codex 提出普通开发需求。例如：

> 新建 triangle.py，实现 triangle(n) 求 1 到 n 的整数和。用 Python 验证 triangle(7) 等于 28，不要提交。

打开 [本机看板](http://127.0.0.1:4780) 查看工单。MCP 初始化时会尝试自动启动看板。

**只想让 Codex 直接处理？** 在需求中写明「不用 OpenChamber」「直接改」或「只回答问题」，即可跳过默认派活。

## 看板预览

| 本机 · 4780 | 服务器 · SSH 转发至 4781 |
| :---: | :---: |
| [![本机看板演示，青色位置徽标](docs/screenshots/dashboard-local.png)](docs/screenshots/dashboard-local.png) | [![服务器看板演示，橙色位置徽标](docs/screenshots/dashboard-server.png)](docs/screenshots/dashboard-server.png) |

两张截图使用演示数据，点击可查看原图。五张卡片演示不同阶段，实际使用时同一工作目录默认串行。

- **确认在哪台机器执行**：浏览器标题、顶栏、目标卡和工单详情都标明位置。
- **追踪一次派活**：点击卡片查看每轮任务、回复摘录和调度记录。切换到历史目标后，刷新页面仍保留选择。切回最新目标可恢复自动跟随。
- **处理等待**：出现「需要你处理」时，到 OpenChamber 对应会话回答问题或授权，再让 Codex 继续。

## 远程部署

在服务器上安装桥并运行 Codex 和 OpenChamber，让两个代理访问同一份代码。本机浏览器通过 SSH 隧道查看服务器看板。

**在服务器执行**，将 `build-01` 换成方便辨认的标签。

```bash
mkdir -p ~/.local/share
git clone https://github.com/VinceYann/codex-openchamber-bridge.git ~/.local/share/codex-openchamber-bridge
cd ~/.local/share/codex-openchamber-bridge
MACHINE_KIND=server MACHINE_LABEL=build-01 node install.mjs
```

**在本机执行**，将 `your-server` 换成 SSH 别名。

```bash
ssh -L 4781:127.0.0.1:4780 -N your-server
```

保持隧道运行，打开 [服务器看板](http://127.0.0.1:4781)。本机看板仍使用 4780。若远程 Codex 已在运行，请重载 MCP 配置并新开远程会话。[systemd 示例](examples/systemd/codex-remote-control.service) 仅适用于需要管理远程控制的部署，使用前请核对路径。

## 配置与维护

<details>
<summary><strong>OpenChamber 连接配置</strong> · 自动发现与手动覆盖</summary>

桥优先使用成对设置的 `OPENCHAMBER_BRIDGE_URL` 和 `OPENCHAMBER_BRIDGE_TOKEN`，其次读取 `~/.config/codex-openchamber-bridge.json`。手动配置格式如下，示例不含真实凭据。

```json
{ "url": "http://127.0.0.1:<port>", "token": "<client token>" }
```

未手动配置时，桥会尝试发现本机桌面 App 或回环地址上的 headless 服务。桌面连接会读取本地设置和运行中进程的客户端参数；较新版本若没有暴露客户端参数，则直接使用本地回环控制接口（`local-desktop`）。桥依赖 OpenChamber 的内部 `/api/openchamber/control` 接口，升级后建议重新检查连接。

执行位置保存在 `~/.config/codex-openchamber-bridge/machine.json`。例如 Linux 工作站可用 `MACHINE_KIND=local MACHINE_LABEL=本机 node install.mjs` 指定位置。

</details>

<details>
<summary><strong>9 个 MCP 工具</strong> · 查询、派活与验收</summary>

| 工具 | 用途 |
| --- | --- |
| `openchamber_health` | 检查连接和派活默认值 |
| `openchamber_projects` | 列出项目 |
| `openchamber_models` | 搜索模型及可用档位 |
| `openchamber_sessions` | 检查会话及忙闲状态 |
| `openchamber_dispatch` | 仅在新目标首轮或确需新会话时新建会话并派活 |
| `openchamber_send` | 默认续派路径：向现有空闲会话发送后续任务，保留上下文；省略 `sessionId` 时自动选择该目录最近空闲会话 |
| `openchamber_wait` | 等待会话，回收最新回复 |
| `openchamber_messages` | 查询会话消息 |
| `openchamber_track` | 记录目标、验收、修复、完成或阻塞阶段 |

</details>

<details>
<summary><strong>看板启动、数据保留与桥重载</strong></summary>

如需手动启动，请在桥目录执行：

```bash
mkdir -p ~/.config/codex-openchamber-bridge
nohup node dashboard.mjs >> ~/.config/codex-openchamber-bridge/dashboard.log 2>&1 &
```

[看板前端](dashboard.html) 约每 1.5 秒轮询并增量更新卡片。[看板后端](dashboard.mjs) 合并本机事件与会话状态。工单回复摘录最多 12000 个字符，API 返回最近 160 条事件，流水按目标过滤后最多显示 60 条。完整回复请在对应的 OpenChamber 会话中查看。

清空看板前先备份 `~/.config/codex-openchamber-bridge/events.jsonl`。移走该文件后，下次轮询会清空看板历史。

[server.mjs](server.mjs) 保留 stdio 连接。更新 [bridge-worker.mjs](bridge-worker.mjs) 后，可向已核实的入口进程发送 `SIGHUP`。若工作进程异常退出，桥不会自动重放未完成的请求。先检查会话和事件，避免重复派活。入口本身退出时需要客户端重新连接。

</details>

## 隐私边界

| 数据 | 存放或流向 |
| --- | --- |
| 任务、代码与回复 | 会话可能使用远程模型。请勿把密码、密钥或不允许外发的代码放进任务。 |
| 本地调度记录 | `events.jsonl` 可能包含提示词、回复、目录和会话 ID。[脱敏模块](privacy.mjs) 只能覆盖已知令牌及常见凭据格式。 |
| 看板与截图 | 看板仅监听 `127.0.0.1`，没有内置鉴权。不要直接公开端口。分享截图前检查主机名、项目路径、工单正文和用户信息。 |

## 开发与测试

```bash
npm test
```

测试使用临时 HOME 和模拟服务，无需真实模型。运行环境需允许监听本机回环端口。更多场景见 [TESTING.md](TESTING.md)。

本项目采用 [MIT 许可证](LICENSE)，与 OpenAI、OpenChamber、DeepSeek 无隶属关系。
