# Changelog

按时间倒序记录本项目的改动、部署方式和踩过的坑。改完代码请在这里追加一条，
并同步更新 `README.md` / `AGENTS.md`，避免后续 agent 从旧文档得出错误结论。

## 2026-11-30

### 新增 ZCode（zcode-agent）支持

- 容器里的 ZCode 用 npm 包 `zcode-agent`（内含从 zai-org/ZCode Apache-2.0 源码构建的
  headless 引擎，`zcode-agent acp` 暴露标准 ACP 接口）。官方 ZCode CLI 没有公开 npm 包
  （`@zcode/cli` 在源码仓库里 `private: true`，GitHub Releases 只有桌面安装包），
  自构建发行包还需要自托管下载地址，所以选了维护中的第三方包（要求 Node ≥ 22.13）。
- 安装链路：`Dockerfile` 新增 `INSTALL_ZCODE`（默认 true），装进 `/opt/agents` 持久卷；
  后台 agent 列表可更新。`zcode-agent --version` 只打印版本即退出，版本探测安全。
- **模型配置的特殊性**：zcode-agent 的引擎把模型硬锁在 Z.ai 官方端点 + GLM 系列
  （GLM-5.4 / GLM-5.3 / GLM-5.3-Flash，effort `low/high/max`），每次运行把 `~/.zcode`
  复制进隔离 HOME 并把 provider 规则裁剪到只剩 `zai-api`（其 DESIGN §6.2），
  第三方 baseUrl / 模型列表不生效。因此“第三方模型”卡片对 ZCode 只写所选配置的
  **API Key** 到 `~/.zcode-agent/credentials.json`（等价 `zcode-agent login`，0600），
  与用户已有字段共存（`__agentHub.zcodeProfile` 标记）；分配 OpenAI-Responses /
  Anthropic 协议的配置时打警告。取消分配只删 hub 写入的字段。
- **MCP / CDP**：写入 `~/.zcode/cli/config.json` 的 `mcp.servers.agenthub-cdp`
  （`type: "stdio"` + `enabled: true`，这是 zcode 的 schema 要求）；`zcode-agent
  run/task` 默认继承这里的 MCP；ACP 会话的 MCP 由 T3 经协议传入。
- **Skills**：ZCode 技能目录 `~/.zcode/skills` 挂成 tmpfs（与 Claude 同构）；
  专有技能挂 `/root/.zcode-local-skills`，`entrypoint.sh` 新增 `sync_zcode_skills()`
  把专有（优先）和共享技能用符号链接并入，30 秒同步一次。
  zcode-agent 的隔离 HOME 会跟随符号链接复制技能内容，链接是官方设计支持的。
- **T3 接入**：T3 内置驱动不含 ZCode、ACP Registry 也没有该条目，文档说明用
  Settings → Providers → Show more → Local ACP command（可执行文件
  `zcode-agent-acp`）手动添加。不要尝试自动写 T3 设置注册 provider 实例。
- 挂载新增 `CONFIG_DIR/zcode:/root/.zcode`、`CONFIG_DIR/zcode-agent:/root/.zcode-agent`；
  `init.sh` / `entrypoint.sh` 建对应目录。后台 UI 的分配网格 4 列 → 5 列，
  CDP 状态名加 ZCode。
- `modelsSignature` 不含 ZCode：它的写入只有 credentials.json 的 key，不影响 T3
  模型列表，无需触发 T3 重启。

## 2026-11-22

### 后台支持按模型配置思考等级

- 每个模型新增 `efforts[]`（UI 里是逗号分隔的“思考等级”），默认 / 快速模型也能配置。
- OpenCode：写 `providers.agenthub.models[id].variants`（数组 + `settings.reasoningEffort`）。
  T3 的 OpenCode 选择器只读 `model.variants`；后台之前没有写，无法按模型控制等级
  （OpenCode 会自行生成默认 `low/medium/high`）。未勾选“推理”时写 `variants: []`，
  显式关掉这些默认等级。实测对象形式的 `variants` 会让整个 provider 校验失败，数组才行。
- Pi：写 `reasoning: true` + `thinkingLevelMap`，用 `null` 隐藏模型不支持的等级。
- Claude：显式等级优先写进 T3 的 `customModels.optionDescriptors`；没填时仍按网关
  `/v1/models` 的 `reasoning_efforts` 或 `low/high/max` 兜底。
- Codex：显式等级写进 `model_catalog_json` 的 `supported_reasoning_levels` 和
  `default_reasoning_level`；没填时沿用模板能力。
- 各 agent 只写自己支持的等级，未识别的值在保存结果里给出警告。
- `modelsSignature` 加入 `efforts`，修改等级会触发 T3 重启刷新模型列表。

### 文档校对（README / AGENTS）

- README 目录树补齐 `admin/lib/anthropic-proxy.js`、`admin/lib/t3-models.js`、
  `admin/package.json`、`admin/package-lock.json`、`CHANGELOG.md`、`.dockerignore` 等。
- 删除 README 里残留的会话 token 安全提示（属于对话内容，不应留在项目文档）。
- 补充：多模型 / 视觉 / 推理的能力标记、Claude 额外模型写入 T3 设置、
  技能共享/专有分层、中文字体、何时需要 `--build`。
- “这次改了什么”改为“历史改动”，并指向本文件。
- AGENTS 启动链路补上 `applyT3ClaudeModels()` 和 `/anthropic-proxy` 的 Basic Auth 例外。
- 前端内联脚本与 compose YAML 的校验命令改为 Node / 可选 YAML 解析器
  （当前容器没有 python3）。
- 已核对：`admin/lib/*.js`、实际 Hono 路由、`.env.example`、MCP 写入路径、字体包。

### Skills 分共享 / 专有两层（修正挂载设计）

- 需求：`WORKSPACE_DIR/.agents/skills` 是共享技能；`CONFIG_DIR/<agent>/skills`
  是某个 agent 的专有技能。
- 旧问题：compose 把共享 `skills` 直接挂到 `/root/.claude/skills`，遮住了
  `CONFIG_DIR/claude/skills`；`init.sh` 还把专有技能复制进共享目录，无法分层。
- 新设计：
  - Codex / OpenCode / Pi 原生同时读取 `~/.agents/skills` 和自己的目录
    （`~/.codex/skills`、`~/.config/opencode/skills`、`~/.pi/agent/skills`），无需改动。
  - Claude 只认 `~/.claude/skills`：compose 把它挂成 **tmpfs**，
    `CONFIG_DIR/claude/skills` 另挂到 `/root/.claude-local-skills`，
    `entrypoint.sh` 的 `sync_claude_skills()` 用符号链接合并两者，专有优先。
    Claude 官方支持技能目录内的符号链接。
  - `init.sh` 不再把专有技能合并到共享目录，只创建各目录。
- 新增/删除技能后 30 秒内同步符号链接，但 agent 要新开会话才会重新扫描。
- 已验证各 agent 的原生技能路径；Claude 的符号链接行为以官方文档
  （symlinked folders）为准。

### Claude 额外模型、Pi 思考等级、中文字体

- **Claude Code 在 T3 里只显示主模型**：T3 的 Claude 选择器只从 Claude CLI 探测结果和
  `providerInstances.claudeAgent.config.customModels` 取模型，`ANTHROPIC_MODEL` 只决定主模型。
  新增 `admin/lib/t3-models.js`，把后台里分配给 Claude 的 `models[]` 写进
  `$T3CODE_HOME/userdata/settings.json`（默认 `~/.t3/userdata/settings.json`）。
  - 该字段由 Agent Hub 整体替换管理；取消 Claude 分配会清空。
  - T3 会在下次 provider 状态刷新时读取（实测约 20 秒后出现在缓存）；保存模型配置时后台仍会重启 T3。
  - T3 的 `hiddenModels`、其他 provider 实例和设置项保持不变。
- **Pi 不能选思考等级**：T3 的 Pi 驱动只有在 Pi 模型声明 `reasoning: true` 时才显示思考等级。
  模型列表新增“推理”勾选，写 `~/.pi/agent/models.json` 的 `reasoning: true`。
- **Claude 的思考等级**：勾选“推理”的 Claude 模型会在 `customModels` 里生成 `effort`
  选项；等级优先取网关 `/v1/models` 返回的 `reasoning_efforts`，取不到时用
  `low/high/max` 兜底。网关明确返回 `supports_reasoning: false` 时不生成选项。
- **中文/emoji 乱码**：镜像补装 `fonts-noto-cjk`、`fonts-noto-color-emoji`。T3 预览浏览器
  使用容器系统字体，缺字体时中文网页显示为方块；这是字体问题，不是 CDP/T3 配置问题。
- 后台模型列表新增第二个勾选项，`modelsSignature` 纳入 `reasoning`，改动后会触发 T3 重启。
- 文档：同步 `README.md` / `AGENTS.md`，新增本文件。

验证方式：

```bash
node --check admin/server.js
for f in admin/lib/*.js; do node --check "$f"; done
# 内联脚本语法检查见 AGENTS.md
# 用临时 HOME + 假网关 /v1/models 测 t3-models.js 的 customModels 写入
```

### `a2b59c3` feat: 单配置支持多模型与视觉能力，Anthropic 转发并入后台端口

- 模型配置新增 `models[]`：默认 / 快速模型之外的任意多个模型都会写进
  OpenCode、Pi（以及 Codex 的 `model_catalog_json`）的模型列表。
- 每个模型可单独标记 `vision`：OpenCode `capabilities.input`、Pi `input`、
  Codex `input_modalities`。
- Anthropic 转发不再单独监听 3775，改为挂在管理后台同端口的 `/anthropic-proxy`；
  该路径不走 Basic Auth，但会校验调用方 key 是否等于分配给 Claude 的配置。
- 模型变更签名纳入额外模型与视觉标记，保存后仍会重启 T3 刷新列表。
- 注意：旧配置只有 `defaultModel` / `fastModel`，`normalizeModels` 会自动补进 `models[]`。

### `b73448b` fix: 修复 Claude Code 400，支持单配置双协议与 Codex 自定义模型

- Claude Code 请求里的 `x-anthropic-billing-header:` 块会被部分网关（`llms.zj-qq.cn`）拒绝，
  新增 `admin/lib/anthropic-proxy.js` 去掉该块后转发。
- `protocol: "both"`：同一配置同时给 OpenAI（Codex/OpenCode/Pi）和 Anthropic（Claude）使用，
  不用为同一个网关建两份配置。
- Codex 自定义模型写入 `~/.codex/agenthub-models.json` 并设置 `model_catalog_json`，
  条目以 `codex debug models --bundled` 为模板（需要完整 `base_instructions`）。
- 注意：`ANTHROPIC_BASE_URL` 不能带末尾 `/v1`，Claude SDK 会自己追加 `/v1/messages`。

### `9ea5c07` 及更早

- 统一镜像命名 `agent-hub/t3-agents`、Compose 服务名 `t3code`。
- 配对码解析、快速模型写入 OpenCode/Pi、后台保存后重启 T3 等修复。
