# Codex × OpenChamber 桥测试文档

- 版本：1.2.4
- 适用：本机 macOS / Linux，本地 OpenChamber 与远程 headless OpenChamber
- 被测组件：`server.mjs` + `bridge-worker.mjs`、`openchamber-lead` 技能、Codex 全局规则、`dashboard.mjs` + `dashboard.html`、`install.mjs`

> 所有示例中的 `your-server`、`build-01`、`/path/to/repo` 都是占位符，请替换成你自己的机器和目录。

## 1. 测试目标

1. Codex 新会话无需特意提 OpenChamber，默认加载 `openchamber-lead` 并走「GPT 总控 → DeepSeek 执行 → GPT 验收/修 bug」。
2. 默认派活模型为 `opencode-go/deepseek-v4.1-flash`，variant `max`，agent `build`（OpenCode Go 套餐）。
3. 看板实时显示任务下发、DeepSeek 执行、待验收、GPT 验收/修复、等你处理、完成，并区分本机 / 服务器执行位置。
4. 安装器幂等、桥可热重载、同目录串行保护生效、看板轮询无闪烁。
5. 测试不使用真实模型也能跑回归；安全相关的不变量（不重复派活、令牌脱敏）成立。

## 2. 测试环境

| 项目 | 本机示例 | 远程服务器示例 |
| --- | --- | --- |
| Codex | Codex App / CLI，ChatGPT 登录 | Codex CLI，ChatGPT 登录；可启用 remote-control |
| OpenChamber | 桌面 App，本地端口 | headless web 服务，SSH 隧道连接 |
| 桥目录 | `~/codex-openchamber-bridge` | `~/.local/share/codex-openchamber-bridge` |
| 看板 | `http://127.0.0.1:4780` | 服务器 `127.0.0.1:4780`；本地 `ssh -L 4781:127.0.0.1:4780 your-server` 后访问 `http://127.0.0.1:4781` |
| 位置标签 | `{"kind":"local","label":"本机"}` | `{"kind":"server","label":"build-01"}` |
| 事件日志 | `~/.config/codex-openchamber-bridge/events.jsonl` | 服务器同路径 |

## 3. 前置检查

### 3.1 本机

```bash
cd ~/codex-openchamber-bridge

codex mcp get openchamber
# 期望：enabled: true；args 指向 server.mjs；tool_timeout_sec: 960；
#       default_tools_approval_mode: approve

grep -c 'openchamber-lead:start' ~/.codex/AGENTS.md
grep -c '^\[mcp_servers.openchamber\]' ~/.codex/config.toml
# 期望均为 1

ls -la ~/.codex/skills/openchamber-lead
cat ~/.config/codex-openchamber-bridge/machine.json
curl -s http://127.0.0.1:4780/health
```

### 3.2 远程服务器

```bash
ssh your-server '
export PATH="$HOME/.local/node/bin:$PATH"
cd ~/.local/share/codex-openchamber-bridge
codex mcp get openchamber | head -9
grep -c "openchamber-lead:start" ~/.codex/AGENTS.md
grep -c "^\[mcp_servers.openchamber\]" ~/.codex/config.toml
cat ~/.config/codex-openchamber-bridge/machine.json
curl -s http://127.0.0.1:4780/health
'
```

期望：MCP 注册正确、规则与 MCP 表各 1 份、技能软链存在、`machine.json` 为 `server/build-01`、看板 `/health` 返回 ok。

> 如果 Codex remote-control 在安装前已启动，需要重启 `${CODEX_HOME:-~/.codex}` 对应的远程控制进程后再新开会话。桥能自动发现 headless OpenChamber；端口变化后会在下次调用时重新识别。

## 4. 核心测试用例

| 用例 | 级别 | 场景 | 步骤摘要 | 预期结果 | 状态 |
| --- | --- | --- | --- | --- | --- |
| TC-01 | P0 | 本机默认加载 | 临时 git 仓库中用 `codex exec` 发普通开发提示词，不提 OpenChamber | 自动调用 `openchamber_track(goal)` → `openchamber_dispatch` → `reviewing/done/goal_done`；DeepSeek 写代码，GPT 自己验收 | 通过 |
| TC-02 | P0 | 服务器默认加载 | 在服务器临时仓库重复 TC-01 | 同上；桥连服务器 headless OpenChamber；会话 variant=max；看板显示「服务器 <名称>」 | 通过 |
| TC-03 | P0 | MCP 连通与工具 | initialize → tools/list → health / projects / models / sessions | 9 个工具；`connected=true`；`defaultVariant=max`；models 搜索结果含目标模型与 `max` | 通过 |
| TC-04 | P0 | 默认派活参数 | 不传 `model/agent/variant` 派活，查返回与会话 | 返回 `model=opencode-go/deepseek-v4.1-flash`、`variant=max`、`agent=build`；OpenChamber 会话 `model.variant=max` | 通过 |
| TC-05 | P0 | bug 由 GPT 修 | DeepSeek 实现后，要求修一个边界 bug（如 `greet(None)`） | Codex 自己编辑并跑测试；不出现新的 `openchamber_send/dispatch`；看板出现 `fixing → done` | 通过 |
| TC-06 | P0 | 看板流程 | 跑一个目标，观察 `/api/state` 与页面 | 目标 active→done；任务列 working→awaiting_review→gpt→done；流水有 GPT/DeepSeek 两色行 | 通过 |
| TC-07 | P0 | 执行位置 | 分别打开本机看板、服务器隧道看板 | 本机显示「执行位置 · 本机」；服务器显示「执行位置 · 服务器 <名称>」；目标卡、工单详情和标签页标题一致 | 通过 |
| TC-08 | P1 | 同目录串行保护 | 在已有 busy 会话的目录再派活 | 返回 `isError=true` 和 busy 会话列表；不创建新会话、不写事件 | 通过 |
| TC-09 | P1 | 看板自动拉起与清空 | 杀掉 dashboard 后触发 MCP 初始化；删除 `events.jsonl` | 1–2 秒内 dashboard 自动重启；删除事件后 goals/tasks/events 均为空 | 通过 |
| TC-10 | P1 | 安装器幂等 | 重复运行 `node install.mjs` | `AGENTS.md` 规则块、`config.toml` MCP 表各只有 1 份；不影响无关配置；`machine.json` 保留 | 通过 |
| TC-11 | P1 | 看板无闪烁 | 有任务的看板静置 5 秒，再制造卡片换列/内容更新/新增任务 | 空闲轮询期间卡片 DOM 节点不变、无 `cardIn` 动画；只有变化卡片更新，新卡片只动画一次，无重复卡片 | 通过 |
| TC-12 | P1 | worker 重载与失败 | 启动 MCP，发送请求后 `SIGHUP`；另起请求后 `SIGKILL` worker | 新 worker 接管新请求；进行中的请求不会自动重放，返回“结果未知”；后续调用可恢复 | 通过 |
| TC-13 | P1 | 会话复用（默认续派） | 同一目标连续轮次默认复用 `sessionId`；不传 `sessionId` 调用 `openchamber_send` | 默认走 `openchamber_send` 而非新建会话；省略 `sessionId` 时自动选中该目录最近更新的空闲会话并返回 `autoPicked: true`；只有无空闲会话/无关任务/上下文过长/用户明确要求时才 `dispatch` | 通过 |
| M-01 | P1 | 看板交互（手工） | 点卡片开/关工单、切换目标、主题切换、窄窗口横向滚动 | 交互正常；刷新后保留手动选择的目标 | 待手动 |
| M-02 | P2 | 显式退出默认流程（手工） | 新会话说“这次不用 OpenChamber，直接改” | Codex 不派活，直接自己改 | 待手动 |
| M-03 | P2 | Codex remote-control 重载（手工） | 重启远程控制后，从 Codex 端新开远程会话发开发提示词 | 能看到并调用 openchamber MCP，走默认流程 | 待手动 |

## 5. 详细步骤

### TC-01 本机默认加载

```bash
TESTDIR=/tmp/oc-test-local
rm -rf "$TESTDIR" && mkdir -p "$TESTDIR" && cd "$TESTDIR"
git init -q
printf '# demo\n' > README.md
git add README.md && git -c user.email=t@example.com -c user.name=t commit -qm init

codex exec --sandbox workspace-write --config 'approval_policy="never"' --skip-git-repo-check \
  "在当前仓库新建 square.py，实现 square(n) 返回 n 的平方，并运行 python3 检查 square(7) == 49。不要 git commit，不要改 README.md。最后简短汇报。"
```

**通过标准**

- 输出出现 `openchamber_track(goal)`、`openchamber_sessions`、`openchamber_dispatch`、`openchamber_track(reviewing)`、自己运行测试、`done`、`goal_done`。
- `square.py` 创建、输出正确；`README.md` 未改；无 commit。
- 看板任务模型为 `opencode-go/deepseek-v4.1-flash (max)`：

```bash
curl -s http://127.0.0.1:4780/api/state | python3 -c \
  "import sys,json; s=json.load(sys.stdin); print([(t['title'], t['model'], t['stage']) for t in s['tasks']])"
```

清理：`rm -rf /tmp/oc-test-local`。

### TC-02 远程服务器默认加载

```bash
ssh your-server '
export PATH="$HOME/.local/node/bin:$PATH"
TESTDIR=/tmp/oc-test-remote
rm -rf "$TESTDIR" && mkdir -p "$TESTDIR" && cd "$TESTDIR"
git init -q
printf "# demo\n" > README.md
git add README.md && git -c user.email=t@example.com -c user.name=t commit -qm init

codex exec --sandbox workspace-write --config "approval_policy=\"never\"" --skip-git-repo-check \
  "在当前仓库新建 cube.py，实现 cube(n) 返回 n 的立方，并运行 python3 检查 cube(3) == 27。不要 git commit，不要改 README.md。最后简短汇报。"
'
```

**通过标准**：远程输出出现相同工具调用链；`cube.py` 创建且验证通过；远程看板 `/api/state` 中任务模型 variant=max；看板执行位置显示服务器名称。

清理：`ssh your-server 'rm -rf /tmp/oc-test-remote ~/.config/codex-openchamber-bridge/events.jsonl'`。

### TC-03 MCP 连通与工具清单

```bash
cd ~/codex-openchamber-bridge
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"openchamber_health","arguments":{}}}' \
  '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"openchamber_models","arguments":{"query":"opencode-go/deepseek","limit":3}}}' \
  | node server.mjs
```

**通过标准**：9 个工具；`connected=true`；`defaultModel=opencode-go/deepseek-v4.1-flash`、`defaultVariant=max`、`defaultAgent=build`；models 搜索结果 variants 包含 `max`。

### TC-04 默认参数

确认 `openchamber_dispatch` 省略 `model/agent/variant` 时：

- 返回 `model: opencode-go/deepseek-v4.1-flash`、`variant: max`、`agent: build`；
- OpenChamber `session.list` 中会话模型为 `{providerID:"opencode-go", id:"deepseek-v4.1-flash", variant:"max"}`。

### TC-05 bug 由 GPT 修

先让 DeepSeek 写一个带边界漏洞的小函数，然后在 Codex 中追加：

```text
继续验收：发现一个 bug——greet(None) 会抛 AttributeError，应该返回 'Hello!'。
按 openchamber-lead 规则由你亲自修复，不要让 DeepSeek 修；修完自己跑测试验证，不要 git commit。
```

通过标准：只出现 `openchamber_track(fixing)` → 自己改文件 → 自己跑测试 → `openchamber_track(done)`；无新的 `openchamber_send/dispatch`。

### TC-06 看板数据流

运行一次目标期间检查：

- [ ] 当前目标：名称、摘要、目录、耗时、状态、交付进度。
- [ ] 工作流站点：任务下发（累计派单）、DeepSeek 开发、待验收、GPT 验收/修复、交付，计数正确。
- [ ] 五列看板：工作中 / 待验收 / GPT 处理中 / 等你处理 / 完成；卡片随阶段移动。
- [ ] 调度流水：GPT 橙行与 DeepSeek 青行；等待/阻塞时出现提醒条。
- [ ] 空状态：无目标时显示引导卡。

### TC-07 执行位置

- 本机：顶栏青色 `执行位置 · 本机`；目标卡/引导卡「本机」；浏览器标题含位置；工单详情「执行位置」显示本机主机名与平台。
- 服务器：顶栏橙色 `执行位置 · 服务器 <名称>`；目标卡与标签页标题一致；工单详情显示服务器主机名与 linux。
- 配置检查：`cat ~/.config/codex-openchamber-bridge/machine.json`。

### TC-08 ~ TC-12

- **TC-08**：在已有 busy 会话的目录再派活，应被拒绝并返回 `busySessions`。
- **TC-09**：杀掉 dashboard 进程后触发一次 MCP `initialize`；删除 `events.jsonl` 后看板自动归零。
- **TC-10**：重复安装，确认规则/MCP 表各 1 份、无关 TOML 保留、`machine.json` 不变。
- **TC-11**：用浏览器 DevTools 或 CDP 观察看板静置：卡片节点引用不变、无 `cardIn` 动画；制造状态变化后只更新受影响卡片，新卡片动画一次。
- **TC-12**：在桥目录运行 `node --test *.test.mjs`，其中恢复测试会验证 `SIGHUP` 换 worker、`SIGKILL` 后请求不重放且后续可恢复。
- **TC-13**：`bridge.test.mjs` 的会话复用用例：mock 返回一旧一新两个空闲会话，`openchamber_send` 不传 `sessionId` 时选中较新的 `new-idle`、`autoPicked=true`、未调用 `session.create`；SKILL.md 规定同一目标从第二轮起必须用 `openchamber_send` 复用同一 `sessionId`。

## 6. 清理

```bash
# 本机
rm -rf /tmp/oc-test-local
rm -f ~/.config/codex-openchamber-bridge/events.jsonl

# 服务器
ssh your-server 'rm -rf /tmp/oc-test-remote; rm -f ~/.config/codex-openchamber-bridge/events.jsonl'
```

测试留下的空闲会话可在 OpenChamber 界面归档或删除；测试临时目录删除后不会影响正式项目。

## 7. 排障

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 远程 Codex 会话看不到 openchamber 工具 | remote-control 进程早于安装启动 | 重启 Codex remote-control，或新开会话；必要时重启 Codex App |
| 派活报审批错误 | 该机器缺 `default_tools_approval_mode = "approve"` | 重新运行 `node install.mjs`，并执行 `codex mcp get openchamber` 检查 |
| 桥连接失败 | OpenChamber 未运行，或独立服务需要令牌 | 先 `openchamber_health`；在 `~/.config/codex-openchamber-bridge.json` 配置 `{url, token}` |
| 看板位置显示不对 | `machine.json` 缺失或 label 不匹配 | 用 `MACHINE_KIND=... MACHINE_LABEL=... node install.mjs` 重写后刷新 |
| 看不到服务器看板 | 看板只监听服务器 loopback | `ssh -L 4781:127.0.0.1:4780 your-server` 后访问 `http://127.0.0.1:4781` |
| 同目录派活被拒 | 串行保护设计 | 等 busy 会话结束或让用户处理 waiting；不建议 `allowConcurrent=true` |

## 8. 回归测试

```bash
cd ~/codex-openchamber-bridge
node --test *.test.mjs
```

测试使用临时 HOME/CODEX_HOME 和回环 mock 服务，不访问真实模型。覆盖安装器幂等、规则/MCP 表合并、桥互斥与脱敏、看板状态与文档一致性、worker 热重载/失败不重放等。

## 9. 看板无闪烁回归

**问题**：此前 1.5 秒轮询会因卡片相对时间变化重建整个看板，`.ticket` 入场动画随之重播，产生频繁闪烁。

**修复与验证**：

- 看板按任务 id 增量协调 DOM；已有卡片复用同一节点，换列只移动节点；列计数只在变化时写入。
- 入场动画仅添加在新卡片的 `.ticket.is-new` 上，结束后移除。
- 相对时间和耗时由独立 1 秒 ticker 原地更新；目标卡、工单详情不因计时文本变化而重建。
- CDP 实测：真实看板静置 4.8 秒卡片/目标节点引用不变、`cardIn` 重播 0 次；多列模拟看板静置 3.4 秒 childList 元素变更 0 次；追加状态变化后只有受影响卡片更新、新卡片仅入场动画 1 次、无重复卡片。
- `node --test *.test.mjs` 全部通过。

## 10. 测试记录

| 用例 | 结果 | 备注 |
| --- | --- | --- |
| TC-01 ~ TC-04 | ✅ 通过 | 本机与 Linux 服务器；默认 Flash Max；9 工具；MCP 连通 |
| TC-05 ~ TC-07 | ✅ 通过 | GPT 亲自修 bug；看板流转；本机/服务器位置标签 |
| TC-08 ~ TC-10 | ✅ 通过 | 串行保护、自动拉起/清空、安装器幂等 |
| TC-11 | ✅ 通过 | CDP 增量渲染与防闪烁验证 |
| TC-12 | ✅ 通过 | `node --test` 中恢复/重载用例通过 |
| TC-13 | ✅ 通过 | `openchamber_send` 自动选择最近空闲会话；默认续派规则已更新 |
| M-01 ~ M-03 | ⬜ 待手动 | 看板交互、显式退出规则、remote-control 重载 |
