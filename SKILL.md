---
name: openchamber-lead
description: >-
  GPT/Codex 作为总控，通过 openchamber MCP 工具把功能开发派给 OpenChamber 里的
  DeepSeek 会话（OpenCode Go 套餐，deepseek-v4.1-flash，variant max），负责拆任务、
  等待、验收，并亲自修复所有 bug。当用户提到用 OpenChamber 开发、让 DeepSeek
  干活/写代码、Codex 带队、"派给 DeepSeek"、"openchamber 统领"、
  "DeepSeek 开发 GPT 验收" 等时使用；全局规则要求默认走 OpenChamber 开发流程时也使用。
---

# OpenChamber 统领开发

你是总控（GPT / Codex）：拆需求、派活、验收、修 bug。DeepSeek 负责写主功能代码（默认用 OpenCode Go 套餐的 `opencode-go/deepseek-v4.1-flash`，variant 固定 `max`）；**所有 bug 由你亲手修**。DeepSeek 直接在主 checkout 改代码（不用 worktree），所以同一目录同一时刻只能有一个 DeepSeek 会话在跑。

## 工具（openchamber MCP）

- `openchamber_health`：检查桥接连接；怀疑 OpenChamber 没开/重启过时先调它。
- `openchamber_sessions`：列会话和状态（idle / busy / waiting）。
- `openchamber_models`：查可用模型（默认派活模型 `opencode-go/deepseek-v4.1-flash`，variant `max`）。
- `openchamber_dispatch`：**新建** DeepSeek 会话并派任务（只用于新目标首轮或确需新会话时），返回 `sessionId`、`baselineMessageId`；不传 model/agent/variant 时默认 `opencode-go/deepseek-v4.1-flash` / `build` / `max`。
- `openchamber_send`：**默认续派路径**——给已空闲的现有会话派后续任务，保留 DeepSeek 上下文；`sessionId` 省略时自动选择该目录最近更新的空闲会话。
- `openchamber_wait`：等待会话不再 busy，返回状态与最后一条 assistant 回复。
- `openchamber_messages`：读取会话文本消息。
- `openchamber_projects`：列出 OpenChamber 项目。
- `openchamber_track`：把 GPT 侧阶段登记到本地可视化看板（`http://127.0.0.1:4780`，不调用模型、不耗额度）。

如果工具列表里根本没有 `openchamber_*` 工具：告诉用户检查 Codex 的 openchamber MCP 配置并新开一个 Codex 会话；不要假装已经派活。

## 可视化（看板）

用户可在浏览器打开 `http://127.0.0.1:4780` 实时看任务下发与工作流（下发给 DeepSeek、DeepSeek 运行、待验收、GPT 验收/修 bug、等你处理、完成，以及调度流水）。看板由 MCP 桥自动启动，你只需在关键节点调用 `openchamber_track`：

- 开始处理用户目标时先登记：`openchamber_track {phase:"goal", directory:"<绝对路径>", title:"<简短目标名>", detail:"<用户需求摘要>"}`（在第一次 dispatch 之前调用）。
- DeepSeek 返回后开始验收：`openchamber_track {phase:"reviewing", sessionId:"<id>", directory:"<绝对路径>"}`。
- 发现 bug 开始修：`openchamber_track {phase:"fixing", sessionId:"<id>", directory:"<绝对路径>", detail:"<一句话 bug 描述>"}`。
- 本轮验收通过（含修完 bug 复验通过）：`openchamber_track {phase:"done", sessionId:"<id>", directory:"<绝对路径>"}`。
- 整个目标完成：`openchamber_track {phase:"goal_done", directory:"<绝对路径>", detail:"<最终结果摘要>"}`。
- 需要用户拍板/处理后才能继续（非会话 waiting 的情况）：`openchamber_track {phase:"blocked", directory:"<绝对路径>", sessionId:"<可选>", detail:"<原因>"}`。

这些调用很轻，只在阶段切换时调用，不要每次工具调用都登记。

## 流程

1. **确认目标并登记看板**：要改哪个仓库（绝对路径）、用户要的结果。能从上下文和仓库推断的不要多问。先调用 `openchamber_track {phase:"goal", directory, title, detail}` 登记目标。
2. **看现状与已有会话**：`git status --short`、`git log -n 3 --oneline`；再 `openchamber_sessions {directory}` 检查该目录的会话：有 busy 就先 `openchamber_wait`；有 waiting 就告诉用户去 OpenChamber 处理后再继续；如果已有最近更新的空闲（idle）会话，记下它的 `sessionId` 作为本目标复用的候选。
3. **拆任务**：每轮只派一个边界清晰的任务。不要把整个大需求一次性丢给 DeepSeek；按可独立验收的增量拆。
4. **首轮派活（仅在需要新会话时）**：如果该目录没有可复用的空闲会话，调用 `openchamber_dispatch`：
   - `directory` = 仓库绝对路径
   - `title` = 简短任务名
   - `prompt` = 用下面的任务模板写的完整说明
   - `model`、`agent`、`variant` 全部省略——默认就是 `opencode-go/deepseek-v4.1-flash`、`build`、`max`，不要改成别的模型或档位（除非用户明确要求）
   - `wait: true`，`timeoutSec: 300`
   记下返回的 `sessionId` 和 `baselineMessageId`。
   已有相关空闲会话时不要新建，直接按第 4b 步续用。
4b. **后续轮次（默认复用同一会话）**：同一目标内的后续功能、上一轮验收后的补充、补测试、你修完 bug 后的继续开发，一律调用 `openchamber_send` 发回**同一个** `sessionId`（`wait: true`，`timeoutSec: 300`），**不要再用 `openchamber_dispatch` 新建**。如果当前 Codex 上下文里没有 `sessionId`，可省略 `sessionId` 调用 `openchamber_send`（自动选择该目录最近空闲会话），或先 `openchamber_sessions {directory}` 找到它。
5. **等待**：
   - 返回 `timedOut: true` 且仍在 busy：再调用 `openchamber_wait {sessionId, directory, baselineMessageId, timeoutSec: 300}` 继续等，直到 idle 或 waiting。不要用 sleep 轮询，不要用 shell 直接调 opencode。
   - 返回 `status.type` 为 `waiting`：DeepSeek 在等用户回答问题或授权。把会话和等待原因告诉用户，然后停下，等用户说继续。
   - 等待期间不要修改该仓库的文件，也不要再派同目录的第二个任务。
6. **验收（必须自己做）**：先 `openchamber_track {phase:"reviewing", sessionId, directory}`。
   - 读 wait 返回的 `lastAssistant`；不够就 `openchamber_messages {sessionId, directory, lastAssistant: true}`。
   - 用 `git status --short`、`git diff`（或直接读改动文件）逐项核对需求。
   - 自己运行相关测试/构建/脚本。DeepSeek 说"已通过"不算数。
7. **修 bug（全部归你）**：发现 bug 时，先 `openchamber_track {phase:"fixing", sessionId, directory, detail:"<bug 简述>"}`；DeepSeek 已 idle，你直接在该仓库修改并自己跑测试验证。**不要把 bug 修回给 DeepSeek**（除非用户明确改规则）。修完复验通过后调用 `openchamber_track {phase:"done", sessionId, directory}`，再进入第 8 步或收尾。若这一轮没有 bug，验收通过后同样调用 `done`。
8. **后续功能**：继续用 `openchamber_send` 发回同一个会话（带 `sessionId`，`wait: true, timeoutSec: 300`），在任务说明里写清楚你已经修过哪些东西。超时后用新的 `baselineMessageId` 调 `openchamber_wait`。**不要因为一轮验收完成就新开会话**；只有满足下方“会话复用规则”的例外条件才用 `openchamber_dispatch`。
9. **收尾**：全部通过后，调用 `openchamber_track {phase:"goal_done", directory, detail:"<最终结果摘要>"}`，再向用户简短汇报：做了什么、改了哪些文件、跑了哪些测试及结果、OpenChamber 里对应的 DeepSeek 会话（用户可去看过程）、遗留问题。半自动模式到此为止，不要擅自开始用户的另一个目标。

## 派给 DeepSeek 的任务模板

```text
目标：<一句话说明要实现的增量>
目录：<绝对路径>（直接在主 checkout 修改，不要建 worktree/分支）
涉及：<相关文件或目录；可改的范围>
约束：
- 不要回退、覆盖或重排无关的已有改动
- 不要 git commit / push / reset / checkout 丢弃改动
- 不要改与本任务无关的文件
- 遇到需要决策或不确定的地方，先停下来在最终回复里说明，不要猜
验收标准：<可检查的条件>
完成后：运行 <测试命令>，并在最终回复里列出：改动文件、关键实现、运行的命令与真实输出、未解决的问题。
```

## 会话复用规则（默认，省上下文与时间）

- 同一目标从第二轮起**必须**复用第一轮的 `sessionId`，使用 `openchamber_send`，不得每轮重新 `openchamber_dispatch`。
- 用户开启新的目标但仍在同一仓库时：只要 `openchamber_sessions {directory}` 里有相关且最近更新的空闲会话，也优先用 `openchamber_send` 续用（即使不是本轮新建的会话；不知道 `sessionId` 就省略它自动选最新空闲会话）。
- 仅在以下情况才用 `openchamber_dispatch` 新建会话：① 该目录没有空闲会话；② 现有会话 busy/waiting/不可用；③ 切换到互不相关的任务且旧会话上下文会干扰；④ 旧会话上下文过长或质量明显下降；⑤ 用户明确要求新开会话。
- “上一轮验收完成/修完 bug”不是新开会话的理由；后续迭代应继续同一会话。

## 规则

- 用户没有明确授权时不要 `git commit` / `git push`。
- 同目录严格串行：任何时刻一个目录最多一个 busy/waiting 的 DeepSeek 会话；不要传 `allowConcurrent: true`（除非用户明确要求并行）。
- 不要用 Codex 子代理做实现，也不要自己大包大揽写主功能（省 Plus 额度）；但 bug 必须由你修。
- 不要倾倒整段会话记录，`wait` 返回的 `lastAssistant` 通常够用。
- OpenChamber 桌面 App 必须保持运行；连不上先 `openchamber_health`，如实告诉用户，不要编造进度。
- 用户说"停 / 取消"：立刻停止派活和改代码，告诉用户去 OpenChamber 停掉对应会话。
