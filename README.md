# Claude Code development shell for DeepSeek Harness

让已安装的 Claude Code CLI 使用 DeepSeek Harness（DSH）中已经配置好的模型和凭据。插件在 `127.0.0.1` 上提供一个 Anthropic Messages 兼容端点，把 Claude Code 请求转换为 DSH 的 `ctx.llm.stream()` 调用，再把 DSH 流式块转换回 Anthropic SSE。

因此，Claude Code 不需要 Anthropic 账号，也不需要把 DSH 的上游 API Key 复制到 `settings.json` 或环境变量。模型、端点和凭据继续由 DSH 管理。

## English quick start

Install this directory from **Plugins > Add plugin**, keep DSH running with a default model selected, then run:

```powershell
node "<plugin-dir>\bin\dsh-claude.mjs" --doctor
node "<plugin-dir>\bin\dsh-claude.mjs"
```

The launcher validates both the DSH model and the Claude Code executable before starting. No Anthropic login is required.

Repository: <https://github.com/youngshaw01/dsh-claude-code-bridge>

## 工作原理

```text
Claude Code CLI
  │ ANTHROPIC_BASE_URL=http://127.0.0.1:<port>
  ▼
DSH 插件：Anthropic Messages ⇄ ctx.llm.stream()
  ▼
DSH 已配置的 provider / model / credentials
```

- 只监听 `127.0.0.1`，不监听局域网地址。
- 每次启动生成随机回环令牌；Claude Code 启动器从插件运行时状态读取它。
- 拒绝带 `Origin` 的浏览器请求，不返回 CORS 头。
- 不读取、打印或导出上游模型密钥。
- 支持流式和非流式 Messages、工具调用、工具结果、思考块、base64 图片、`/v1/models` 和 token 计数估算。

## 环境要求

- DeepSeek Harness `0.3.0-rc.4` 或与之兼容的版本。
- Node.js 24 或更高版本（DSH Desktop 已自带运行时，但终端启动器使用 PATH 中的 `node`）。
- 已安装 Claude Code CLI；本插件不需要 Claude 登录。
- DSH 中至少配置了一个可用的默认模型，或在插件配置中指定 `provider` 和 `model`。

## 安装

### 方式零：从 GitHub 克隆

```powershell
git clone https://github.com/youngshaw01/dsh-claude-code-bridge.git
cd dsh-claude-code-bridge
```

克隆后按下面的 Plugins 页面方式选择解压/克隆目录。

### 方式一：Plugins 页面

1. 打开 DSH 的 **Plugins** 页面。
2. 选择 **Add plugin** / **添加插件**。
3. 选择本包目录，例如：

```text
D:\deepseek-harness\work-spoce\claude-dsh-bridge
```

4. 启用后，插件会启动回环桥，并在当前 profile 的以下位置写入运行时状态：

```text
<DSH_PROFILE_DIR>\.plugin-state\claude-code-bridge\runtime.json
```

该文件包含每次启动的回环令牌，不是上游模型密钥。不要把它提交到 Git 或分享给他人。

CLI 安装命令在不同 DSH 版本间差异较大，因此本版本只推荐通过 Plugins 页面安装本地目录。

## 使用

### 1. 切换到 Claude Code 对话视图

Claude Code 现在作为原生 Conversation View 接入 DSH，不再替换整个主面板：

```text
对话 | Claude Code | 轨迹 | 上下文 | 编队 | 统计
```

- 点击 **Claude Code** 标签：查看同一个 Claude session 的连续消息、思考、工具调用和结果。
- 点击 **对话** 标签：恢复 DSH 原生 Chat。
- Claude 视图激活时会动态接管 composer seat，使用 Claude 专用输入框直接向 Host 发送消息，不再需要输入 `/claude`；切回 Chat 后自动恢复原生 composer。
- 仍然保留 `/claude` 命令，供 DSH Chat 和已有工作流兼容使用。
- Claude Code 视图工具栏提供 **终端** 和 **变更** 入口：终端复用 DSH 原生 terminal tab，变更页显示 Git 分支、文件状态和 staged/unstaged diff。
- 每个 DSH Session 独立记住所选 View；切换左侧 Session 或刷新后会恢复对应视图和历史。
- 也可以直接在 DSH Chat 输入 `/claude 你的任务`，不依赖 Claude Code 标签。

例如：

```text
/claude 读取 README.md，并用三句话总结
```

这条命令不会进入 DSH 默认 agent loop，也不会创建 DSH model message；它会写入 `command/run` / `command/done` 记录，并由 Claude Code 专用命令卡片显示任务、执行状态和最终文本。Claude Code 视图与 `/claude` 命令共享同一个 Claude session 映射。

命令卡片会实时显示完整执行流程：

- 初始化信息、模型和工作目录。
-  thinking 与正文的增量输出。
- 工具调用、工具参数和工具结果。
- 重试、权限、状态提示与错误。
- 最终结果、轮数和耗时。

Claude Code 视图和命令卡片都通过同源 SSE 推送，支持断线重连和历史重放。连续对话事件保存在 `<DSH_PROFILE_DIR>/.plugin-state/claude-code-bridge/conversations/`，重启后可恢复可视历史。事件缓存有数量/字节上限，超限会丢弃较早事件并提示。

DSH 智能体也可以直接调用 `claude_code_run` 工具：

```json
{
  "prompt": "读取 README.md 并总结",
  "cwd": "D:\\your\\project"
}
```

`cwd` 可省略，默认使用当前 DSH Session 的工作目录。

### 当前套壳能力

- **原生 DSH 外壳**：Claude Code 是 Conversation View，复用 header、composer seat、右侧栏、主题和 Session 导航；composer 内可直接切换当前 Session 模型。
- **模型一致性**：Claude Code 使用当前 DSH Session 选择的 provider/model/reasoning effort，不再固定使用全局默认模型。
- **Token 统计**：桥接层按 run 聚合真实 DSH usage，在 Claude 视图、composer 和命令卡片中显示输入/输出 token。
- **DSH Skills 复用**：运行时将当前工作区可模型调用的 DSH skills 注入 Claude 系统上下文；Claude 可按需用 Read 打开 skill 源文件并遵循指令。
- **连续 Claude 会话**：消息、thinking、工具调用和结果按 Session 持久化，并通过 SSE 实时推送和重放。
- **代码开发工具**：默认允许 Read/Glob/Grep/Edit/Write/Bash，可修改文件、运行测试和 Git 命令。
- **阅读体验**：用户气泡、Markdown 标题/列表/代码块、可折叠 thinking、顶部工具栏固定、左侧对话刻度快速跳转、Follow/Back-to-latest 滚动到对话底部。
- **对话组织**：按用户消息分轮展示，最终回答直接呈现；thinking 与工具调用收进“执行流程”，完成后自动折叠，减少过程噪音。
- **空白 Session 兼容**：没有 DSH 对话历史的 Session 也能直接进入 Claude Code 视图，不会因原生 blank 状态而白屏。
- **专业工具卡片**：Bash 命令与输出、Read/Search 结果、Edit/Write Diff、运行/成功/错误状态。
- **开发工作区**：Claude Code 视图可直接打开 DSH 原生 Terminal 和 Git Changes 右侧栏，查看分支、文件状态、staged/unstaged diff。
- **Composer 操作**：提供回到最新、完全权限/只读切换、模型切换、指令菜单、文本文件附加、对话导出和重置上下文。
- **运行中追加**：Claude 执行时仍可输入并点击“追加”；消息会进入队列，在当前任务结束后自动按顺序执行。停止或重置会清空待执行队列。
- **当前 composer 限制**：暂不支持图片附件、`@file` 引用和 DSH 原生 slash command 菜单；需要这些能力时请切回 DSH Chat。

后续演进方向包括图片/多模态附件、持久 Runner、审批规则、Checkpoint/Worktree、MCP/Skills/Agents 图形管理和用量看板；这些尚未在本版本实现。

### 会话上下文续接

每个 DSH Session 会自动保存对应的 Claude Code session id：

- 第一次在 Claude Code 视图发送消息或执行 `/claude` 时创建 Claude 会话。
- 后续在同一 DSH Session、同一工作目录发送消息时自动使用 `--resume`，可以接着说“继续”“修改上面的方案”等。
- 工作目录变化时开始新的 Claude 会话，避免跨项目串上下文。
- 不同 DSH Session 之间相互隔离；fork 出的新 Session 不会自动继承映射。
- 同一 DSH Session 同时只允许一个 Claude Code 任务；第二个任务会收到“已有任务运行中”的错误，避免并发写入同一 Claude 会话。
- 映射保存在 `<DSH_PROFILE_DIR>/.plugin-state/claude-code-bridge/claude-sessions/`，不包含模型密钥，插件重启后仍可续接。

需要让插件忘记当前 Session 的 Claude 上下文映射时发送：

```text
/claude-reset
```

该命令会取消当前 Session 中正在运行的 Claude Code 任务，并删除插件保存的映射；Claude Code 本地 transcript 不会被删除。

### 2. 检查桥接器

```powershell
node "D:\deepseek-harness\work-spoce\claude-dsh-bridge\bin\dsh-claude.mjs" --doctor
```

Windows 也可以运行：

```powershell
"D:\deepseek-harness\work-spoce\claude-dsh-bridge\bin\dsh-claude.cmd" --doctor
```

输出会显示当前 DSH provider/model、回环地址、Claude Code 可执行文件和健康状态。模型未就绪或 Claude Code 找不到时，`--doctor` 会失败；输出不会显示令牌。

### 3. 启动交互式 Claude Code

```powershell
node "D:\deepseek-harness\work-spoce\claude-dsh-bridge\bin\dsh-claude.mjs"
```

启动器会自动设置：

- `ANTHROPIC_BASE_URL`
- `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY`
- `ANTHROPIC_MODEL`
- `ANTHROPIC_DEFAULT_SONNET_MODEL` / `OPUS` / `HAIKU`

所有模型别名都指向同一个 DSH 模型。CLI 的其他参数会原样传递，例如：

```powershell
node "D:\deepseek-harness\work-spoce\claude-dsh-bridge\bin\dsh-claude.mjs" --resume
```

### 4. 非交互式调用

```powershell
node "D:\deepseek-harness\work-spoce\claude-dsh-bridge\bin\dsh-claude.mjs" -p "用一句话说明你是谁，不要调用工具" --model dsh --no-session-persistence
```

### 5. 在 DSH 对话中查看状态

插件默认注册 `claude_code_status` 工具。可以直接对 DSH 说：

```text
调用 claude_code_status，告诉我怎样启动 Claude Code。
```

工具返回启动命令、当前 provider/model 和运行时状态文件路径，不返回回环令牌或上游密钥。

## 配置

默认情况下，插件读取 DSH 的当前默认模型。当前 profile 使用 `step/step-5` 时，不需要额外配置。

如需固定模型，在 profile 的 `cordis.patch.yml` 中覆盖插件行：

```yaml
- id: claude-code-bridge
  name: '@local/dsh-claude-code-bridge'
  config:
    provider: step
    model: step-5
    modelAlias: dsh
    port: 0
    requestTimeoutMs: 600000
    maxRequestBodyBytes: 33554432
    visionMode: auto
    statusTool: true
    runTool: true
    slashCommand: true
    claudePermissionMode: acceptEdits
    claudeAllowedTools: Read,Glob,Grep,Edit,Write,Bash
    claudeMaxTurns: 20
    runTimeoutMs: 600000
```

| 字段 | 默认值 | 说明 |
|---|---|---|
| `provider` | 空 | DSH provider route；与 `model` 同时留空时使用 DSH 默认模型 |
| `model` | 空 | DSH model id |
| `modelAlias` | `dsh` | Claude Code 发送到桥接器的模型名 |
| `port` | `0` | 回环端口；`0` 表示由系统选择空闲端口 |
| `requestTimeoutMs` | `600000` | 单次模型请求超时 |
| `maxRequestBodyBytes` | `33554432` | 请求体上限 |
| `maxTokens` | 未设置 | 可选的输出 token 上限覆盖 |
| `reasoningEffort` | 未设置 | 可选的 DSH reasoning effort 覆盖 |
| `visionMode` | `auto` | `auto` 接收 base64 图片；`text_only` 替换为文字占位 |
| `statusTool` | `true` | 是否注册 `claude_code_status` 工具 |
| `runTool` | `true` | 是否注册 `claude_code_run` 工具 |
| `slashCommand` | `true` | 是否注册 `/claude` 命令 |
| `claudePermissionMode` | `acceptEdits` | 非交互 Claude Code 的权限模式；允许文件编辑 |
| `claudeAllowedTools` | `Read,Glob,Grep,Edit,Write,Bash` | 预批准并限制为这些工具；默认开放编辑和 Bash/Git |
| `claudeMaxTurns` | `20` | 每次任务最大 Claude Code 轮数 |
| `runTimeoutMs` | `600000` | 单次 Claude Code 任务超时 |
| `claudeNodePath` | 空 | 可选 Node 可执行文件；空值优先使用 DSH 自带 Node |

当前版本每个 DSH profile 运行一个回环桥接器，但每个 DSH Session 可独立选择 provider/model；模型目录和切换由 DSH 的 llm 服务提供。

## 安全说明

- 回环令牌只授权访问本机桥接器，不是 DSH 上游密钥。
- 运行时状态文件以 `0600` 权限创建；Windows 上依赖用户目录的 ACL 继承。
- 插件卸载或禁用时会停止监听并删除自己的运行时状态文件。
- 不要把 `<DSH_PROFILE_DIR>/.plugin-state/claude-code-bridge/runtime.json` 提交到版本库。
- `conversations/` 中的 JSONL 会保存用户消息、thinking、工具参数和工具结果，可能包含敏感内容；文件以 `0600` 创建，不要分享或提交。
- Claude Code 仍拥有自己的会话记录、工具执行和权限设置。请在可信目录中运行，并谨慎使用 `--dangerously-skip-permissions`。
- 选择 Claude Code 后，任务会交给独立 CLI 进程；默认预批准 `Read/Glob/Grep/Edit/Write/Bash`，可以修改文件、运行测试和 Git 命令。操作以当前用户权限执行，DSH 不逐工具审批，也不使用 bypass permissions。
- `claude_code_run` 的 `cwd` 必须在当前 DSH Session 工作区内；越界路径会被拒绝。
- Claude Code 的 snapshot/SSE/messages/reset/cancel/changes 路由除 owner-only 认证外，还在 Host 侧校验 Session Agent 仍存活，并拒绝运行中的 DSH turn 发起 Claude 消息；Client 会等待 Session 打开后再连接。
- 工作区校验只限制子进程的 `cwd`，不是安全沙箱。预批准的 Bash 可以执行当前用户权限的任意命令，包括工作区外读取、写入、删除和输出；只在可信目录中使用。
- 当前非交互执行不加载 user/project/local settings、MCP、hooks、skills 或 Chrome，以减少意外副作用。

## 已知限制

- 桥接器只在 DSH 运行且插件启用时可用。
- Claude Code 的工具能力取决于所选 DSH 模型和 provider 是否支持工具调用。
- `tool_choice` 的强制指定目前不转发；Claude Code 常规自动工具选择不受影响。
- URL 图片和 PDF/document 块会替换为文字占位；base64 PNG/JPEG/WebP/GIF 会在 DSH attachment service 可用时接收。
- 非 Anthropic 模型的思考格式、工具参数质量和上下文窗口可能与 Claude 模型不同。
- 桥接调用不会在 DSH Session 日志中创建事件；Claude Code 会话仍由 Claude Code 自己保存。
- token 计数是本地估算，不向 provider 发送额外计数请求。
- Claude Code 的提示词、对话历史和工具结果会经 DSH 发送给所选 provider，并计入该 provider 的配额与账单。
- Claude Code 是插件注册的 Conversation View，不是 DSH 原生 agent preset；完整流程通过插件 SSE 实时展示，不使用 DSH 原生 assistant/tool Session 事件。
- Claude Code 专用 composer 支持文本文件附加，但暂不支持图片附件、`@file` 引用或 DSH 原生 slash command；DSH Chat 的原生 composer 和 `/claude` 命令仍保留原有行为。
- Claude Code 的非交互执行会自动续接同一 DSH Session 的上下文；`/claude-reset` 清除映射。需要交互式继续时仍使用终端启动器。
- `/claude-reset` 和 Claude Code 视图中的“重置上下文”只删除 session 映射，不删除插件可视历史或 Claude 本地 transcript；清历史需要单独 destructive 操作。
- 实时执行流程需要 GUI 与 DSH 之间使用 HTTP(S)。当前 Windows Desktop 构建检测到本机 HTTP 连接；若某个 Desktop/Worker 布局使用 `file://` + IPC，命令卡片会显示“实时流程不可用”，但最终结果仍可显示。

## 故障排查

### `Claude Code bridge is not ready`

确认 DSH 正在运行、插件已启用，并且运行时状态文件存在。运行 `--doctor` 查看具体错误。

### `invalid bridge token`

不要手动设置 `ANTHROPIC_*` 环境变量；使用包内启动器，它会读取当前运行时状态。DSH 重启后令牌会变化，旧终端需要重新运行启动器。

### 找不到 `claude`

安装 Claude Code CLI，或设置绝对路径：

```powershell
$env:CLAUDE_CODE_CLI_PATH = "C:\path\to\claude.exe"
node "D:\deepseek-harness\work-spoce\claude-dsh-bridge\bin\dsh-claude.mjs" --doctor
```

### 模型报错或正文为空

先在 DSH 普通对话中确认同一 provider/model 可用。若模型把输出预算全部用于思考，可增大插件的 `maxTokens`，或设置 `reasoningEffort: off`（模型支持时）。

## 迁移到其他电脑

1. 复制整个插件目录；其中不包含 DSH 模型密钥。
2. 在新电脑安装 Node.js 24+ 和 Claude Code CLI（无需登录）。
3. 在新电脑的 DSH 中配置模型与凭据。
4. 通过 **Plugins > Add plugin** 安装同一个目录。
5. 运行以下命令，再启动 Claude Code：

```powershell
node "<plugin-dir>\bin\dsh-claude.mjs" --doctor
node "<plugin-dir>\bin\dsh-claude.mjs"
```

把 `<plugin-dir>` 替换成实际插件目录。若使用便携 tgz，先解压，再把解压出的 `package` 目录作为本地插件安装。

## 验证状态

已在以下环境完成实测：

- Windows Desktop
- DeepSeek Harness `0.3.0-rc.4`
- Claude Code CLI `2.1.81`
- DSH 默认模型 `step/step-5`

验证结果：

- `--doctor` 健康检查通过。
- Claude Code 非交互式文本调用通过。
- Claude Code 通过桥接器调用 `Read` 工具、回传工具结果并继续回答通过。
- Claude Code 已注册为原生 Conversation View，可复用 DSH header、composer、模型选择和右侧栏。
- Claude Code 视图已完成真实消息、同一 session 自动续接、历史重放、Markdown/工具卡片和返回 DSH Chat 的端到端验证。
- `claude_code_run` 工具已通过真实文本和 `Read` 工具调用。
- 38 项协议、服务器、启动器、runner、流式事件、SSE 路由、生命周期、会话存储、会话路由和工作区边界自动化测试通过。
- 禁用插件后运行时状态被清理，重新启用后桥接器恢复。
- SSE 快照/历史重放已通过自动化测试；Claude Code 原生 View 实时 UI 已实测，idle `/claude` 命令卡片仍未单独实测。
- 同一 DSH Session 的两次 `claude_code_run` 已实测续接：第一轮记住 `BLUEBERRY77`，第二轮成功返回该词，且 Claude session id 保持一致。

macOS、Linux 和 npm/Source 启动方式尚未实测。

## 参考

本实现独立编写，架构调研参考了以下项目：

- [MnemosyneOS/dsh-claude-code-cli](https://github.com/MnemosyneOS/dsh-claude-code-cli)：社区 Claude Code ⇄ DSH `ctx.llm.stream()` 回环桥。
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)：DSH 官方仓库与插件文档。
