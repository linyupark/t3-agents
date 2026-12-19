# AGENTS.md

本文件给接手本项目的 AI agent 使用。改代码前先读完，尤其是“关键约定”和“验证”两节。

## 项目是什么

T3 Code Agent Hub：在单个 Docker 容器里运行 T3 Code 控制面、多个 agent CLI（Claude Code / Codex / OpenCode / Pi / ZCode / DeepSeek dsh / Antigravity CLI）和可选的 Multica runtime，并附带一个无构建步骤的 Hono 管理后台。

- 仓库：<https://github.com/linyupark/t3-agents>
- 基础镜像：`node:24-bookworm-slim`
- 代码形态：纯 ESM JavaScript，没有 TypeScript、没有前端打包步骤
- 对外端口：T3 默认 `3773`，管理后台默认 `3774`，均可在 `.env` 改
- 容器使用 `network_mode: host`，容器内的 `127.0.0.1` 就是宿主机；没有 `ports:` 映射，`.env` 里的端口就是宿主机实际监听端口

## 目录速查

| 路径 | 作用 |
|---|---|
| `Dockerfile` | 安装系统依赖、agent CLI（含 `tar` 和官方 Antigravity CLI）、`chrome-devtools-mcp`、后台依赖；创建 `/etc/gitconfig` |
| `docker-compose.yml` | 单服务定义、持久化挂载、环境变量、`shm_size`；宿主机路径和端口通过 `${VAR}` 从 `.env` 读取 |
| `entrypoint.sh` | 准备目录/权限/技能视图/Claude 状态，source 加固脚本，然后 `exec node /opt/agent-hub/server.js` |
| `scripts/harden_t3.sh` | T3 启动前加固：写 managed policy（关遥测/更新、锁 agent 反馈与设备指令；浏览器默认不锁）、设 `DO_NOT_TRACK` 等环境变量、删匿名 ID；`T3_HARDENING=0` 可整体关闭 |
| `init.sh` | 宿主机初始化：建目录、生成 `.env` 的 `ADMIN_TOKEN`、迁移旧 Claude 状态、修复 gitconfig 路径 |
| `admin/server.js` | Hono 后台路由 + 子进程 supervisor（T3、Multica） |
| `admin/lib/store.js` | 设置读写、原子写入、Basic Auth token |
| `admin/lib/models.js` | 第三方模型配置生成/清理，返回需要注入的环境变量 |
| `admin/lib/t3-models.js` | 把 Claude 的额外模型写进 T3 自己的 `providerInstances.claudeAgent.config.customModels`（T3 的 Claude 选择器只认这里） |
| `admin/lib/t3-providers.js` | 分配 ZCode / dsh 时把 Local ACP provider 写进 T3 的 `providerInstances`（`agentHubZcode` / `agentHubDsh`）；ZCode 用 `scripts/zcode-acp-shim.cjs` + `scripts/zcode-model-patch.cjs` 接入自定义模型；用户手工加的同类 provider 不重复创建。另自动启用 T3 内置的 `antigravity` provider（`applyT3AntigravityProvider()`，仅在 PATH 有 `agy`/`antigravity` 且不存在任何 `driver: "antigravity"` 实例时创建默认实例，已有实例不动） |
| `admin/lib/anthropic-proxy.js` | 挂在管理后台同端口 `/anthropic-proxy` 的 Anthropic 转发：去掉 Claude Code 的 `x-anthropic-billing-header` 块，再转发到真实上游 |
| `admin/lib/antigravity.js` | 同步 Antigravity 共享技能 manifest：`~/.gemini/config/skills.json` 的 `entries` 补进 `/root/.agents/skills`（保留已有条目/`inherits`，只补进缺失的共享目录项；坏 JSON 只告警不改写） |
| `admin/lib/bili.js` | billion-context（bili）压缩代理：配置文件写入（`~/.config/billion-context/billion-context.json`）、health 探测、`/bili/` 前缀 URL 与直连 URL 的互转 |
| `admin/lib/browser.js` | CDP 探测、`chrome-devtools-mcp` 管理、各 agent 的 MCP 配置写入/清理、T3 浏览器状态 |
| `admin/lib/agents.js` | Agent/工具版本查询与更新：npm 包走 `/opt/agents`；Antigravity CLI 走官方 release manifest（下载 + sha512 校验 + 版本校验后原子替换 `/root/.local/bin/agy`） |
| `admin/lib/multica.js` | Multica CLI 封装（config/login/daemon） |
| `admin/lib/procs.js` | 子进程管理、进程组终止、环形日志 |
| `admin/lib/t3.js` | `t3 pair` 解析 |
| `admin/public/index.html` | 单页 UI，所有 CSS/JS 内联 |
| `CHANGELOG.md` | 按时间记录每次改动和踩过的坑；改完代码要追加，方便后续 agent 了解现状 |

运行时目录（默认在宿主机 `CONFIG_DIR=./config` 或 `WORKSPACE_DIR=./workspace` 下，均已 gitignore）：

- `CONFIG_DIR/admin/settings.json`：后台设置（含 Multica token、模型 key），权限 0600
- `CONFIG_DIR/admin/admin-token`：未设置 `ADMIN_TOKEN` 时自动生成的密码
- `CONFIG_DIR/claude/.claude.json`：Claude 全局状态（`CLAUDE_CONFIG_DIR=/root/.claude`）
- `CONFIG_DIR/zcode/cli/config.json`：ZCode 运行配置（MCP 等），zcode-agent 会读取
- `CONFIG_DIR/zcode/v2/provider_config.json`：ZCode 的 provider 规则；hub 写入 `zai-api` 的 Anthropic `baseUrl`，原文件备份到 `~/.zcode-agent/zcode-provider-config.backup.json`
- `CONFIG_DIR/zcode-agent/`：zcode-agent 凭据（`credentials.json`，0600）、模型目录（`agenthub-models.json`：真实模型 id/视觉/思考等级）、provider 配置备份、会话与缓存
- `CONFIG_DIR/dsh/`：DeepSeek Harness 的 `$DSH_HOME`（acp profile、cordis.patch.yml、凭据；`models.js`/`browser.js` 只写 `profiles/acp/cordis.patch.yml`，key 走环境变量不落盘）
- `CONFIG_DIR/gemini/`：Antigravity CLI / ACP 配置（`~/.gemini`）；`config/skills` 存专有技能，`config/mcp_config.json` 存全局 MCP，`config/skills.json` 存共享技能 manifest（后台维护），`antigravity-cli/settings.json` 是独立 CLI 设置；T3 的 antigravity 驱动会链接这里的 MCP/skills 到自己的 profile
- `CONFIG_DIR/git/gitconfig`：git 全局配置（`GIT_CONFIG_GLOBAL`）
- `CONFIG_DIR/logs/{t3,multica,admin}.log`
- `WORKSPACE_DIR/`：agent 工作区，`/workspace` 挂载点

## 启动链路

1. `entrypoint.sh`：建目录、修复权限、确保 `.claude.json` 和 gitconfig 存在；把 `/root/.claude-local-skills`（Claude 专有）和 `/root/.agents/skills`（共享）用符号链接合并到 `/root/.claude/skills`（tmpfs）；source `/opt/agent-hub/harden_t3.sh` 做 T3 加固（写 `/etc/t3code/policy.json`、export `DO_NOT_TRACK=1` 等，`T3_HARDENING=0` 关闭），再 `exec node /opt/agent-hub/server.js`。
2. `server.js`：
   - `loadSettings()` 读取 `DATA_DIR/settings.json`；
   - `applyModelConfig()` 写入各 agent 模型配置，并把 Codex key 放进 `AGENT_HUB_CODEX_KEY`；
   - `applyT3ClaudeModels()` 把 Claude 的额外模型写进 T3 的 `providerInstances.claudeAgent.config.customModels`；
   - `applyT3AcpProviders()` 按分配写入/迁移 ZCode（`agentHubZcode`，shim）和 dsh（`agentHubDsh`）的 Local ACP provider；
   - `applyT3AntigravityProvider()` 在 PATH 有 `agy`/`antigravity` 且 T3 设置里没有 `driver: "antigravity"` 实例时写入默认实例 `antigravity`（`authMethod: oauth-personal`）；
   - `applyAntigravitySkillsConfig()` 把共享技能目录登记到 `~/.gemini/config/skills.json`；
   - `applyBrowserConfig()` 异步写入/清理 `agenthub-cdp` MCP；
   - 启动 Hono，监听 `ADMIN_BIND:ADMIN_PORT`；
   - `ManagedProcess` 用 `t3 serve --host $T3_BIND --port $T3_PORT` 拉起 T3，按配置恢复 Multica。
3. 后台路由除 `/healthz` 和 Anthropic 转发路径 `/anthropic-proxy/**` 外都经过 Basic Auth；转发路径由 `anthropic-proxy.js` 单独校验请求里的 key。

## 关键约定

### 1. 不要用文件级 bind mount 挂载会被原子写入的配置

Claude Code 写 `.claude.json` 的方式是“临时文件 + rename”。如果把它挂成单个文件，rename 会 `EBUSY`。因此：

- Compose 挂的是目录 `CONFIG_DIR/claude:/root/.claude`（默认 `./config/claude`）；
- 设置 `CLAUDE_CONFIG_DIR=/root/.claude`，状态文件落在目录内的 `.claude.json`；
- `init.sh` / `entrypoint.sh` 负责从旧布局迁移。

同样的坑也适用于 git 配置：现在挂载目录 `CONFIG_DIR/git:/root/.config/git`（默认 `./config/git`），由 `GIT_CONFIG_GLOBAL` 指向目录里的 `gitconfig`。

**新增任何会被程序写入的配置时，优先挂目录，不要挂单个文件。**

### 2. Git 配置与 safe.directory

- 镜像内 `/etc/gitconfig` 写入了 `[safe] directory = *`。原因是 workspace 来自 bind mount，宿主 uid 与容器 root 不一致时 git 会拒绝操作。这是单用户容器的有意设置，不要删除。
- git 全局配置在 `CONFIG_DIR/git/gitconfig`（默认 `config/git/gitconfig`），通过 `GIT_CONFIG_GLOBAL` 读取；`entrypoint.sh` 会保证目录和文件存在。
- 不要恢复 `./config/git/gitconfig:/root/.gitconfig` 这种文件挂载，Docker 在源文件不存在时会把它建成目录，容器内所有 git 命令都会报错。

### 3. MCP / CDP

- 统一 MCP 名称是 `agenthub-cdp`，命令等价于 `chrome-devtools-mcp --browser-url=<CDP_URL>`。
- 写入位置：
  - Claude：`$CLAUDE_CONFIG_DIR/.claude.json` 顶层 `mcpServers.agenthub-cdp`
  - Codex：`~/.codex/config.toml` 的 `[mcp_servers.agenthub-cdp]`
  - OpenCode：`~/.config/opencode/opencode.json` 的 `mcp.servers.agenthub-cdp`
  - Pi：`~/.pi/agent/mcp.json` 的 `mcpServers.agenthub-cdp`
  - ZCode：`~/.zcode/cli/config.json` 的 `mcp.servers.agenthub-cdp`（zcode-agent run/task 默认继承这里的 MCP；ACP 会话的 MCP 由 T3 经协议传入）
  - DeepSeek (dsh)：`~/.dsh/profiles/acp/cordis.patch.yml` 的 `dsh-mcp-client` insert 行（`serverName: agenthub-cdp`、`transport: stdio`、`failOnStartupError: false`）；与 `models.js` 写的 `llm-pi-ai` patch 行同文件共存，各自只清自己的行
  - Antigravity：`~/.gemini/config/mcp_config.json` 的 `mcpServers.agenthub-cdp`（`{command,args,env:{}}`）；保留其他条目，取消时只删自己的键；T3 会话会把这个文件链接进 provider profile
- 清理时只删 `agenthub-cdp`，绝不能动用户已有的其他 MCP 条目。dsh 补丁里按固定 id（MCP 是 `agenthub-cdp-mcp`，模型是 `llm-pi-ai` patch 条目里的 `providers.agenthub`）识别 hub 写的行；**不能按对象引用过滤**（parse 两次的对象不同），也不能删整个文件（用户自定义行会丢）。`models.js` 的旧行清理只认 `agenthub-hub-models` / `agenthub-key-env` 两个 id，不能用 `agenthub-` 前缀，否则会误删 MCP 行。
- `chrome-devtools-mcp` 镜像内装在 `/usr/local`；后台更新会装进持久卷 `/opt/agents`，并优先使用卷里的版本。
- **T3 自带预览浏览器不能接外部 CDP**：它固定启动自己下载的 headless Chrome，用 `--remote-debugging-pipe` 控制。T3 内 agent 用 `preview_*` 工具；外部 CDP 是另一套给 agent 用的工具。
- root 容器必须保留 `T3CODE_SERVER_BROWSER_SANDBOX=0`，否则 Chrome sandbox 起不来；`shm_size: ${SHM_SIZE:-1g}` 的默认值也不要删。
- 镜像必须保留 `fonts-noto-cjk` 和 `fonts-noto-color-emoji`：T3 的预览浏览器用容器系统字体，缺中文包时网页会显示成方块（百度、中文站点最明显）。这是运行时 Chrome 的问题，不是 T3 或 CDP 配置问题。

### 4. 模型配置

- Claude Code 只能接 Anthropic 兼容端点。Claude 的 SDK 会自己追加 `/v1/messages`，所以 `ANTHROPIC_BASE_URL` 必须去掉末尾的 `/v1`；`anthropic-proxy.js` 里的 `resolveAnthropicBase()` 会自动处理，`applyModelConfig()` 会打警告，不要改回原样。
- 协议选 `both` 时，同一个配置同时给 OpenAI（Codex/OpenCode/Pi 默认）和 Anthropic（Claude）使用：OpenAI 用 `baseUrl`，Anthropic 用 `anthropicBaseUrl`，留空则自动把 `baseUrl` 末尾的 `/v1` 去掉。不要为同一个网关建两份配置。
- Claude Code 会在请求的 `system` 数组里塞一个 `x-anthropic-billing-header:` 块，值在第三方端点上为空；部分网关（如 `llms.zj-qq.cn`）会因此返回 400 `Illegal API invocation from an unapproved channel`。`admin/lib/anthropic-proxy.js` 把转发挂在管理后台**同一个端口**的 `/anthropic-proxy` 路径上（不单独监听端口），`ANTHROPIC_BASE_URL` 指向 `http://127.0.0.1:${ADMIN_PORT}/anthropic-proxy`；该路径不走 Basic Auth，但会校验调用方带的 key 与分配给 Claude 的配置一致。`CLAUDE_PROXY=0` 可关闭。
- 自定义模型 ID 不在 Claude Code 内置清单里时，用 `CLAUDE_CODE_MAX_CONTEXT_TOKENS` 声明窗口（配置里的“上下文窗口”字段）；否则 Claude 会按 1M 猜测。
- Codex 只支持 OpenAI Responses（`wire_api = "responses"`）。
- OpenCode / Pi 两种协议都支持。
- **ZCode（zcode-agent）可以接任意 Anthropic Messages 兼容网关，并把后台模型注册成自己的模型**：引擎每次运行把 `~/.zcode` 复制进隔离 HOME 并把 provider 规则裁剪到只剩 `zai-api`（见其 DESIGN §6.2），但保留 `zai-api` 规则的 `api.baseUrl`，只替换 access key。hub 在 `~/.zcode/v2/provider_config.json` 写入 `api.type=anthropic-messages` + 后台配置的 `baseUrl`（首次写入前备份原文件，取消分配还原），并把 key 写进 `~/.zcode-agent/credentials.json`（等价 `zcode-agent login`，与已有字段共存，`__agentHub.zcodeProfile` 标记 hub 管理）。**不要让 `zai-api` 的 baseUrl 停留在 `https://api.z.ai/api/anthropic` 却配第三方 key**——这是升级前的错误状态，会认证失败。
- **后台模型 id 原样注册，不做映射**：`admin/lib/models.js` 把每个模型写进 zai-api 规则的 `personalModelIds`，并在 `modelConfigRules.providerModelRules` 里生成 `{providerId:'zai-api', modelId, config:{properties:{contextWindow,inputFormat:{supportsImage}}, optionSpecs:{reasoningLevel:{values,map}, maxOutputTokens}}}`。zcode-agent 的 ACP 层原本写死只认三个 GLM id；`scripts/zcode-model-patch.cjs` 作为 `node --require` 预加载模块替换 `normalizeModel/supportedEfforts/supportsImage/effortProblem` 并扩展 `OFFICIAL_IDS`，`scripts/zcode-acp-shim.cjs` 用 `node --require ... zcode-agent-acp.js` 启动它（不要用 `NODE_OPTIONS`，否则引擎子进程也会被 patch）。**模型必须支持工具调用（tool calls）**，否则会报 `invalid_model_request`（如 `agnes-3.0-flash`）。
- **回退**：补丁检查 `lib/models.js` 的导出结构；zcode-agent 升级后结构变化时 `apply()` 返回 false，shim 退回按 `zcodeModel` 映射到 GLM 官方 id 的旧模式；`ZCODE_NATIVE_MODELS=0` 可强制回退。**不要删掉 shim / patch 或把 provider 改回 `zcode-agent-acp`**，否则 T3 会显示内置三个 GLM id，选中后台模型时被 zcode-agent 拒绝。
- **T3 接入**：分配时 `admin/lib/t3-providers.js` 自动写 Local ACP provider（instance id `agentHubZcode`，命令 `/root/.local/bin/zcode-acp-shim.cjs`，由 `entrypoint.sh` 生成的 wrapper，避免只读挂载丢执行位导致 T3 报 “Local ACP executable is not available”）；旧版 hub 写的 `zcode-agent-acp` 会原地迁移，用户手工加的同类 provider 不重复创建。T3 没有 ZCode 内置驱动，ACP 是唯一接入路径。
- **DeepSeek (dsh) 官方 API 与第三方网关是两条路**：官方 API 用 `DEEPSEEK_API_KEY`（api-key provider 默认读取），模型列表自动从 DeepSeek API 拉取；第三方网关走 `llm-pi-ai` 的 provider route，写在 `~/.dsh/profiles/acp/cordis.patch.yml`（`$DSH_HOME` 下）。**必须 patch 已有的 `id: llm-pi-ai` 条目，不能 insert 一个新的 `@deepseek-ai/dsh-llm-pi-ai` 插件实例**：acp profile 已经加载过该插件，重复实例会报 `configurable provider "amazon-bedrock" is already declared`，agenthub 的模型也不会注册。`config` 是整体替换而非深合并，`writeDshPatch()` 会把用户在同一文件里对 `llm-pi-ai` 写的普通对象配置合并进来；遇到 `!!js` 表达式则跳过并警告，不覆盖。同时把 `acp` 和 `agent-default-model` 的 `provider`/`model` 指到 agenthub 的 `defaultModel`（这两个条目的用户配置也会合并），否则新会话默认落到没有 key 的 `deepseek-official`。hub 写 `apiKeyEnv: AGENT_HUB_DSH_KEY`（key 经 supervisor 的 process.env 注入、不落盘，和 Codex 同模式），env key 变化会触发 T3 重启（`server.js` 与 Codex 一起处理）；取消分配只删 hub 的 patch 行。思考等级写模型的 `reasoningEfforts`（level→API 值映射），dsh 的默认等级是 `off/low/high/max`。dsh 对第三方网关默认不信任 developer 角色（pi-ai 兼容开关），网关报错时优先在 route 的 `compat` 加 `supportsDeveloperRole: false` 和 `maxTokensField: max_tokens`——hub 不代写，留给用户。T3 通过 Local ACP provider 接入（`admin/lib/t3-providers.js` 自动写 instance id `agentHubDsh`，命令 `/root/.local/bin/dsh --profile acp`，即 `entrypoint.sh` 生成的 wrapper，转调 `scripts/dsh-acp-shim.cjs` 把 ACP initialize 写死的 `0.0.1` 改成已安装包的真实版本，如 `0.3.0-rc.1`）；T3 源码对 dsh 的 ACP probe 有专门的历史隔离处理（`isolateDeepSeekProbeHistory`），按命令 basename 判断，必须叫 `dsh` 且带 `--profile acp`。
- **Antigravity CLI (agy) 走 T3 内置 `antigravity` 驱动，不参与后台第三方模型分配**：T3 Code 0.1.16 内置该驱动（默认禁用），`t3-providers.js` 只在 PATH 有 `agy` 且设置里没有任何 `driver: "antigravity"` 实例时创建默认实例；已有实例（用户改过登录方式/`binaryPath`/多账号）绝不覆盖，id `antigravity` 被其他 driver 占用时只告警。驱动只支持 T3 自己的登录方式（`oauth-personal` / `oauth-business` / `gemini-api-key` / `agent-platform`），**不支持自定义 baseUrl、`modelProvider: "gemini"` 或 `customModelsConfig`**，并且启动 `agy acp --gemini-dir <profile> --app-data-dir antigravity-acp` 时会剥离环境里的 `GEMINI_API_KEY` / `GOOGLE_*` 再按实例登录方式注入；模型和思考等级来自账号/端点，由 `session/new` 返回。独立 CLI 的设置文件 `~/.gemini/antigravity-cli/settings.json` 随 `CONFIG_DIR/gemini` 持久化，但 T3 会话不会复制它，也不要在后台模型配置里给 agy 写第三方模型。Antigravity 的遥测由账号设置控制，T3 的 `agy acp` 启动参数不含 `--disable-telemetry`。T3 要求 Antigravity CLI ≥ 1.5.1。
- **默认模型、快速模型和额外模型都要写进模型列表**：配置里的 `models[]` 是完整列表（`normalizeModels` 会把 `defaultModel` / `fastModel` 自动补进去）。OpenCode 用 `providers.agenthub.models` + 顶层 `model` / `small_model`，Pi 用 `models[]`，Codex 用 `model_catalog_json`。只写 `defaultModel` 会让快速模型和额外模型在 T3 里根本不出现。
- **视觉能力按模型声明**：勾选“视觉”时写 OpenCode `capabilities.input = ["text","image"]`、Pi `input = ["text","image"]`、Codex `input_modalities = ["text","image"]`。不勾选就不写，按纯文本处理；不要假设 agent 会自己探测网关模型的图片能力。Claude Code 没有对应配置项。
- **思考等级按模型声明**：每个模型条目可以填写 `efforts[]`（后台 UI 里是逗号分隔的“思考等级”），不同模型可以完全不同。勾选“推理”但没有填等级时，各 agent 使用自己的默认能力；填写后按 agent 白名单过滤，未识别的等级会忽略并给出警告。
  - OpenCode 写进 `providers.agenthub.models[id].variants`，形如 `[{ id, settings: { reasoningEffort } }]`；T3 从 OpenCode 的 `model.variants` 生成“Reasoning”选项。**OpenCode v2 的 `variants` 必须是数组，写成对象会让整个 provider 校验失败**。模型未勾选“推理”时写 `variants: []`，显式关掉 OpenCode 自己生成的默认 `low/medium/high`。
  - Pi 写 `reasoning: true` + `thinkingLevelMap`；`thinkingLevelMap[level] = null` 表示该等级不支持。Pi 只认 `off/minimal/low/medium/high/xhigh/max`。
  - Claude 在 T3 设置的 `customModels.capabilities.optionDescriptors` 里生成 `effort` 选项；只认 `low/medium/high/xhigh/max`。显式等级优先，没填时优先取网关 `/v1/models` 的 `reasoning_efforts`，取不到时用 `low/high/max` 兜底。
  - Codex 在 `model_catalog_json` 的条目里写 `supported_reasoning_levels` 和 `default_reasoning_level`；只认 `low/medium/high/xhigh/max/ultra`。没填等级时沿用 `codex debug models --bundled` 模板里的能力，不覆盖。
- **Claude 的额外模型必须写 T3 设置**：T3 的 Claude 选择器只从 CLI 探测结果和 `providerInstances.claudeAgent.config.customModels` 取模型，`ANTHROPIC_MODEL` 只能决定主模型。`admin/lib/t3-models.js` 会写 `$T3CODE_HOME/userdata/settings.json`（默认 `~/.t3/userdata/settings.json`），按当前配置**整体替换** hub 管理的 `customModels`；取消 Claude 分配时清空。该字段由 Agent Hub 独占管理，不要在里面手工加模型。T3 会在下次 provider 状态刷新时读取（实测写入后约 20 秒出现在缓存里）；保存模型配置时 `server.js` 仍会重启 T3 以确保刷新。
- Codex 的 key 通过环境变量 `AGENT_HUB_CODEX_KEY` 注入。**新增、替换或取消 Codex 分配后必须重启 T3**，否则旧 key 会残留；`server.js` 已有这段逻辑，改动时不要破坏。
- 保存模型配置后 `server.js` 会重启 T3 并等待就绪（`waitForT3Ready`）；T3 的模型列表在启动时读取，不重启不会刷新。
- **Codex 的模型选择器来自 app-server 的 `model/list`**。T3 不会从 `config.toml` 的 `model` 推断列表；后台会写 `~/.codex/agenthub-models.json` 并把 `model_catalog_json` 指向它，目录条目以 `codex debug models --bundled` 的输出为模板（`model_catalog_json` 要求完整的 `base_instructions`，手写容易缺字段导致整份目录被忽略）。不要改成只写 `models.json` 或只写 `model`。
- 给协议不兼容的 agent 分配配置时，要警告并清掉后台之前写入的配置，不能沿用旧端点。

### 5. 密钥与日志

- 仓库里绝不能出现真实 token、API key、私钥；`.env`、默认的 `config/`、`workspace/` 都已 gitignore。自定义 `CONFIG_DIR` / `WORKSPACE_DIR` 要自行加进 `.gitignore`。
- Multica token 只存在 `settings.json`（0600）；所有会返回给前端或写日志的 CLI 输出都要经过脱敏（参考 `redactSteps`）。
- 管理后台拒绝把 token 写进 URL 或外部请求。

### 6. Docker / 持久化

- 命名卷 `agent_npm`、`agent_local` 只在**首次创建**时从镜像初始化。给镜像新增 npm 包后，老卷不会自动出现；要么放到镜像内的 `/usr/local`，要么在后台提供安装按钮，并在 README 说明。
- Antigravity CLI 基础版本由 `ARG INSTALL_ANTIGRAVITY` 经官方 `install.sh` 装到镜像 `/usr/local/bin/agy`（不放进 `agent_npm`）；后台更新下载官方 release manifest 的 tarball，校验 sha512 和 `--version` 后原子替换 `/root/.local/bin/agy`（`agent_local` 卷，在 PATH 中优先于镜像版本）。compose 用 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 关闭 CLI 自更新；Dockerfile 需要 `tar`。
- Docker 命名统一为：镜像 `agent-hub/t3-agents`，Compose 服务/容器 `t3code`，命名卷 `agent_npm` / `agent_local`。不要重命名命名卷，改名会让容器挂到全新的空卷，已有安装数据会“消失”。
- 修改安装开关、想从镜像重新灌包：`docker compose down -v`（只删这两个命名卷，不影响 bind mount）。
- Compose 需要 ≥ 2.24（`env_file` 的 `required: false`）。
- 不要把宿主机的 `docker.sock` 挂进来。
- **源码是只读 bind mount，不是镜像内容**：compose 把 `admin/server.js`、`admin/lib`、
  `admin/public`、`scripts/`（挂到 `/opt/agent-hub/bin`，zcode-acp-shim.cjs 靠
  `__dirname` 找同目录的 zcode-model-patch.cjs）、`scripts/harden_t3.sh` 和
  `entrypoint.sh` 挂进容器。改这些代码 `git pull` + `docker compose restart` 即可；
  只有 `Dockerfile`、`admin/package.json`（依赖）或基础镜像变化才需要
  `docker compose up -d --build`。镜像内的同名副本只是挂载失效时的兜底。

### 7. `.env`、宿主机路径与端口

`.env` 是 Compose `${VAR}` 插值的来源；`.env.example` 同时作为 `env_file` 提供容器内默认值。`init.sh` 会从 `.env` 读取需要的键，**不要 source `.env`**（里面可能有任意内容）。

| 变量 | 默认值 | 用途 |
|---|---|---|
| `WORKSPACE_DIR` | `./workspace` | 宿主机工作区，挂到 `/workspace` |
| `CONFIG_DIR` | `./config` | 宿主机配置/缓存/日志根目录 |
| `HUB_SOURCE_DIR` | `.` | 源码挂载根；默认是 compose 文件所在目录（本仓库检出） |
| `T3_PORT` / `T3_BIND` | `3773` / `0.0.0.0` | `t3 serve --host/--port` |
| `ADMIN_PORT` / `ADMIN_BIND` | `3774` / `0.0.0.0` | Hono 监听地址 |
| `CDP_URL` | `http://127.0.0.1:16002` | 后台首次启动的默认 CDP 地址；保存过设置后以 `settings.json` 为准 |
| `SHM_SIZE` / `MEM_LIMIT` | `1g` / `6g` | `/dev/shm` 和容器内存上限 |
| `ADMIN_TOKEN` | 空 | 留空时由 `init.sh` 生成 |
| `T3_HARDENING` | `1` | T3 启动前加固开关（`scripts/harden_t3.sh`）；`0` 关闭 |
| `T3_HARDENING_BLOCK_INGEST` | `0` | `1` 时额外用 `/etc/hosts` 黑洞 `ingest.t3.codes`（policy 失效的最后防线） |
| `T3_HARDENING_POLICY_ORG` | `Agent Hub local policy` | managed policy 里的组织名（T3 必填字段，UI 显示 "Managed by …"） |
| `ZCODE_NATIVE_MODELS` | `1` | `1` 时给 zcode-agent 打运行时补丁，原生显示后台模型；`0` 回退到 GLM 官方 id 映射 |
| `T3_HARDENING_LOCK_AGENT_BROWSER` | `0` | `1` 时锁死 `enableAgentBrowserAccess=false`；默认不锁，保留 T3 内置预览浏览器 |

约定：

- `WORKSPACE_DIR`、`CONFIG_DIR` 只在宿主机侧生效；容器内路径仍然是 `/workspace`、`/root/.codex` 等，不要在容器代码里读这两个变量当目录。
- `network_mode: host` 下没有端口映射；`T3_PORT`、`ADMIN_PORT` 就是宿主机实际监听端口。新增端口配置时直接加 `.env` 变量和 `environment:` 插值，不要加 `ports:`。
- 新增挂载或 `init.sh` 目录时，一律使用 `${CONFIG_DIR:-./config}` / `${WORKSPACE_DIR:-./workspace}`，不要再硬编码 `./config`、`./workspace`。
- `init.sh` 的 `env_get` 只解析简单的 `KEY=value`（支持引号和行尾注释），不支持变量嵌套；文档里不要鼓励写 `WORKSPACE_DIR=$HOME/...`。
- 改路径不会自动迁移数据；换目录前先停容器并手动拷贝旧 `config/`、`workspace/`。改完 `.env` 后重跑一次 `./init.sh`，让新目录和权限先就位，再 `docker compose up -d`。

### 8. Skills（技能）

技能分共享和专有两层，`SKILL.md` 必须有 YAML frontmatter 的 `name` / `description`：

| 用途 | 宿主机路径 | 容器内位置 | 读取者 |
|---|---|---|---|
| 共享 | `WORKSPACE_DIR/.agents/skills` | `/root/.agents/skills` | 全部 agent |
| Claude 专有 | `CONFIG_DIR/claude/skills` | `/root/.claude-local-skills` → 符号链接进 `/root/.claude/skills` | Claude |
| Codex 专有 | `CONFIG_DIR/codex/skills` | `/root/.codex/skills` | Codex |
| OpenCode 专有 | `CONFIG_DIR/opencode/skills` | `/root/.config/opencode/skills` | OpenCode |
| Pi 专有 | `CONFIG_DIR/pi/agent/skills` | `/root/.pi/agent/skills` | Pi |
| ZCode 专有 | `CONFIG_DIR/zcode/skills` | `/root/.zcode-local-skills` → 符号链接进 `/root/.zcode/skills`（tmpfs） | ZCode |
| Antigravity 专有 | `CONFIG_DIR/gemini/config/skills` | `/root/.gemini/config/skills` | Antigravity |

- Codex / OpenCode / Pi 原生同时读取 `~/.agents/skills` 和自己的用户技能目录，不需要额外同步。
- DeepSeek (dsh) 原生读取 `~/.agents/skills`（user root，`skill-filesystem` 的 `resolveAgentsHome`）和项目的 `.agents/skills`，共享技能自动生效，不需要同步逻辑。
- Claude 只认 `~/.claude/skills`，所以 compose 把该路径挂成 **tmpfs**，`entrypoint.sh` 里的 `sync_claude_skills()` 把专有技能（优先）和共享技能用符号链接放进去；Claude 官方支持技能目录中的符号链接。
- ZCode（zcode-agent）读 `~/.zcode/skills`（同样 tmpfs），`entrypoint.sh` 的 `sync_zcode_skills()` 把专有技能（优先）和共享技能用符号链接并入。它的隔离运行会**跟随链接复制**技能内容，链接是安全的。
- Antigravity 原生读取 `~/.gemini/config/skills`（专有）、`~/.gemini/antigravity-cli/skills` 和 `~/.gemini/config/skills.json` 中登记的目录；`admin/lib/antigravity.js` 的 `applyAntigravitySkillsConfig()` 在启动/保存模型配置时把共享 `/root/.agents/skills` 以绝对路径补进 `entries`（保留用户已有 `entries` 和 `inherits`，文件损坏只告警不覆盖）。T3 的 antigravity 驱动会链接这份 manifest 和 `config/skills`、`antigravity-cli/skills` 到自己的 profile，所以共享/专有技能都会生效；改完需新开会话（必要时重启 T3 触发重新链接）。
- 不要用文件级/嵌套 bind mount 把共享目录直接挂到 `/root/.claude/skills`：那会遮住 `CONFIG_DIR/claude/skills`，并且无法同时表达两层。也不要再让 `init.sh` 把专有技能复制进共享目录。
- `sync_claude_skills()` 每 30 秒跑一次，新增/删除会同步；但 agent 只在进程/会话启动时扫描技能，必须新开会话（Pi 可 `/reload`）才能看到。

### 9. T3 加固（scripts/harden_t3.sh）

2026-12 对 pingdotgg/t3code 源码（commit e0661db）的审查结论（详细事件清单见 CHANGELOG 当日条目）：

- **遥测默认开启**：PostHog 风格批量 POST 到 `https://ingest.t3.codes/batch/`，安装 ID 存 `~/.t3/userdata/anonymous-id`（随机 UUID 的 SHA-256）。事件只含模型名/驱动/effort/token 计数/平台/WSL 发行版/项目与线程数量等聚合维度，**不含 prompt、代码、路径、git remote**。另有 T3 Connect relay 的 OTLP 链路追踪（发往构建内置端点，错误名/耗时，无地址与堆栈）。
- **T3 会给每个 agent 会话注入自己的 `t3-code` MCP 服务器**，并追加 runtime/PR 链接/编排指令（ACP agent 的用户 prompt 还会被 `<t3_code_instructions>` 包裹）。没有身份替换、品牌推广或把 T3 仓库文件塞进 prompt；注入代价主要是上下文变长。浏览器指令、设备指令、反馈指令可关；编排指令随 T3 MCP 走，关掉等于放弃委派/PR 功能，加固不碰它。
- 加固手段（全部是 T3 官方机制，源码出处见脚本头注释）：
  1. `/etc/t3code/policy.json`（managed policy）：`limits.telemetry=false`、`limits.updates.mode=off`，并锁死 `agentFeedback.mode=off`、`enableAgentDeviceAccess=false`（policy 只能关闭能力，不能开启）。`enableAgentBrowserAccess` **默认不写**，否则 T3 内置预览浏览器会被锁死；需要时可设 `T3_HARDENING_LOCK_AGENT_BROWSER=1` 显式锁为 false。
  2. 环境变量兜底：`DO_NOT_TRACK=1`、`T3CODE_TELEMETRY_ENABLED=false`、`T3CODE_OTEL_SDK_DISABLED=1`；另设 `DSH_TELEMETRY_MODE=DISABLED` 关掉 DeepSeek (dsh) 的 OTel session 上传（官方默认 `FEEDBACK_ONLY`，提交反馈时带上会话上下文，端点 `dsh-otel-collector.deepseeksvc.com`）。
  3. 每次启动删除 `anonymous-id`（T3 运行时会重新生成）。
  4. 可选 `T3_HARDENING_BLOCK_INGEST=1` 用 `/etc/hosts` 黑洞遥测域名。

**注意**：T3 对 policy 文件是**未知键拒绝启动**的严格校验（`ManagedPolicyDocument` + `onExcessProperty:"error"`）。升级 t3 版本后如果容器起不来、日志提示 policy 错误，先 `T3_HARDENING=0` 进容器看 `t3 policy check` 的报错，再按新 schema 调整 `scripts/harden_t3.sh`。`settings` 里的键必须是 T3 `ServerSettings` 顶层字段，`limits.updates.mode` 只认 `auto|off`。dsh 的 session-log（官方 API 请求附带会话日志）是给模型请求用的独立通道，不经 `DSH_TELEMETRY_MODE`；官方 API 场景如需关闭，在 `$DSH_HOME/profiles/acp/cordis.patch.yml` 把 `session-log-deepseek` 行 `disabled: true`。

## 常见改动

### 新增一个 agent CLI

1. `Dockerfile`：加 `ARG INSTALL_<NAME>` 和安装命令（非 npm 的 CLI 装到 `/usr/local/bin`，避免被 `agent_npm` 卷遮住）。
2. `admin/lib/agents.js`：加入 `AGENTS` 表（`key/name/pkg/bin/npm`）；非 npm CLI 设 `pkg: null, npm: false`，补版本解析和更新逻辑（参考 Antigravity 的 `release: 'antigravity'`，走 manifest 下载 + sha512 + 版本校验 + 原子替换）；`canUpdate` 需覆盖它。
3. `admin/lib/models.js`：如果支持第三方模型，增加配置生成/清理逻辑（T3 内置驱动不支持的能力不要硬接）。
4. `admin/lib/browser.js`：如果支持 MCP，增加 `writeX/removeX/configuredAgents` 分支。
5. `admin/lib/t3-providers.js` / `server.js`：需要接 T3 时增加 provider 实例写入/清理（Local ACP 或内置驱动），并在 `applyModels()` 调用；内置驱动要先判断已有实例，不能覆盖用户配置。
6. `docker-compose.yml`：需要持久化的配置目录加挂载，路径用 `${CONFIG_DIR:-./config}/<name>:/root/...`；必须时加环境变量/构建参数。
7. `init.sh` 和 `entrypoint.sh`：在 `CONFIG_DIR` 下建对应目录并设置权限；有技能目录的同步建好/做链接。
8. 更新 `README.md`、本文件、后台 UI 的说明（模型分配 label、浏览器 MCP、Agent/工具提示等）和 `admin/public/index.html`。
9. 在 `CHANGELOG.md` 追加一条记录。
10. 上下文压缩（billion-context / bili）：端点改写只走 `admin/lib/models.js` 与 `admin/lib/bili.js`，不要在单个 agent 的写入点单独拼 `/bili/` 前缀；bili 面板无鉴权，`bili.host` 默认保持 `127.0.0.1`。

### 新增后台 API

- 路由写在 `admin/server.js`；Basic Auth 中间件会自动覆盖，不需要单独鉴权。
- 写设置用 `saveSettings()`，不要直接 `fs.writeFile`。
- 返回给前端的敏感字段必须先脱敏。
- 需要长时间运行的命令用 `ManagedProcess` 或 `updateAgent` 的串行锁，不要在请求里裸 `exec`。

### 修改前端

- 没有构建步骤，直接改 `admin/public/index.html` 的内联 `<script>`。
- 改完用下面的方法做语法检查：

```bash
node -e '
const fs = require("fs");
const html = fs.readFileSync("admin/public/index.html", "utf8");
const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
fs.writeFileSync("/tmp/admin-check.mjs", scripts.join("\n"));
'
node --check /tmp/admin-check.mjs
```

### 新增持久化目录

同时改三处：`docker-compose.yml` 挂载、`entrypoint.sh` 建目录/权限、`init.sh` 在宿主机建目录。只改 compose 会在首次启动时由 Docker 以 root 创建，权限可能不对。路径必须使用 `CONFIG_DIR` / `WORKSPACE_DIR`，不要硬编码默认目录。

## 验证

当前开发环境通常没有 Docker，按以下顺序验证：

```bash
# 1. JS / shell / compose 语法
node --check admin/server.js
for f in admin/lib/*.js; do node --check "$f"; done
bash -n entrypoint.sh init.sh
# compose 语法：有 Docker 时 `docker compose config -q`；
# 没有 Docker 时用任意 YAML 解析器，例如 `npx --yes yaml@2 docker-compose.yml >/dev/null`

# 2. 后台依赖（改了 package.json 才需要）
cd admin && npm ci --omit=dev --no-fund --no-audit && cd ..

# 3. 用临时 HOME 测配置写入，避免污染真实配置
#    需要设置 HOME、CLAUDE_CONFIG_DIR、DATA_DIR、PATH，
#    并用假的 chrome-devtools-mcp 验证 write/remove 不覆盖其他 MCP。
#    参考 admin/lib/browser.js 的 applyBrowserConfig / configuredAgents。

# 4. 有真实 CDP 时，验证 MCP 握手
#    chrome-devtools-mcp --browser-url=http://127.0.0.1:16002
#    发 initialize + tools/list，应返回 30+ 个浏览器工具。

# 5. 后台 API 冒烟：用假的 t3/multica 二进制 + 临时 DATA_DIR/LOG_DIR
#    AUTOSTART_MULTICA=0 ADMIN_PORT=<free> ADMIN_TOKEN=<test> node admin/server.js
#    覆盖 GET/PUT /api/browser、POST /api/browser/test、401。

# 6. 自定义目录 / 端口：复制 init.sh 和 .env.example 到临时目录，
#    用临时 HOME 和自写的 .env（WORKSPACE_DIR/CONFIG_DIR/T3_PORT/ADMIN_PORT）
#    运行 bash init.sh，确认目录、权限、端口输出都指向自定义值。
#    另跑一次不带 .env 的默认场景，确认仍生成 ./workspace 和 ./config。

# 7. T3 监听参数：PATH 里放假 t3 记录参数，设置 T3_BIND=127.0.0.1 T3_PORT=4773，
#    启动 admin/server.js，确认子进程收到 --host 127.0.0.1 --port 4773。

# 8. CDP 默认值：CDP_URL=http://127.0.0.1:9222 node -e \
#    "import('./admin/lib/store.js').then(m => console.log(m.DEFAULT_CDP_URL))"
```

有 Docker 时再执行：

```bash
./init.sh
docker compose up -d --build
docker logs -f t3code
```

## 不要做的事

- 不要把 `node_modules`、默认的 `config/`、`workspace/`、`.env` 提交进仓库；自定义目录要自行加进 `.gitignore`。
- 不要删除 `T3CODE_SERVER_BROWSER_SANDBOX=0`、`shm_size: ${SHM_SIZE:-1g}` 的默认值、`/etc/gitconfig` 的 safe.directory。
- 不要在新增挂载或 `init.sh` 里硬编码 `./config`、`./workspace`；用 `.env` 的 `CONFIG_DIR` / `WORKSPACE_DIR`。
- 不要在 `network_mode: host` 下加 `ports:`，也不要把 `T3_PORT` / `ADMIN_PORT` 描述成端口映射。
- 不要把 T3 预览浏览器改成外部 CDP：上游没有这个能力，改了也不会生效。
- 不要把 `WORKSPACE_DIR/.agents/skills` 直接 bind mount 到 `/root/.claude/skills` 或 `/root/.zcode/skills`：会遮住各自专有技能目录，破坏共享/专有分层；两个 agent 的视图都靠 `entrypoint.sh` 的符号链接合并。
- 不要在未重启 T3 的情况下声称 Codex key 已切换。
- 不要在未确认 T3 provider 状态已刷新（或未重启 T3）的情况下声称 Claude 的额外模型已出现在选择器里。
- 不要改完代码只更新 README / AGENTS.md 中的一处；模型、端口、挂载、镜像依赖的改动要同时更新本文件、`README.md` 和 `CHANGELOG.md`。
- 不要在没有实际运行验证的情况下声称功能可用；先跑“验证”一节的命令。
