# Changelog

按时间倒序记录本项目的改动、部署方式和踩过的坑。改完代码请在这里追加一条，
并同步更新 `README.md` / `AGENTS.md`，避免后续 agent 从旧文档得出错误结论。

## 2026-12-19

### 新增 Antigravity CLI（agy）支持

- **背景**：T3 Code 0.1.16 内置 `antigravity` 驱动，但该驱动默认不启用，且 Antigravity CLI
  不是 npm 包（官方通过 release manifest 分发扁平二进制），原有四个模块化接入点
  （`agents.js` / `models.js` / `browser.js` / `t3-providers.js`）都没有覆盖它。
- **安装与更新**：
  - `Dockerfile` 新增 `ARG INSTALL_ANTIGRAVITY=true`（默认开启）和 `tar` 依赖，用官方
    `install.sh`（隔离到临时 `HOME`，不污染 `/root` 的 shell 配置）安装到
    `/usr/local/bin/agy`，避免被已有 `agent_npm` 卷遮住。
  - `admin/lib/agents.js` 在 `AGENTS` 表加入 `antigravity`，最新版本从官方 manifest
    （`linux_amd64` / `linux_arm64` / `*_musl`）读取，已安装版本取 `/root/.local/bin/agy`
    或 PATH 上的 `agy --version`（兼容 `v` / `agy_acp_server_` 前缀）。
  - 后台更新按钮下载 manifest 指定的 tarball，流式计算并校验 sha512，只解压
    `antigravity` 可执行文件，暂存到 `/root/.local/bin/.agy.*.tmp` 并校验 `--version`
    等于 manifest 版本后原子 rename 成 `/root/.local/bin/agy`（`agent_local` 持久卷，
    PATH 中优先于镜像版本）。
  - compose 增加 build arg 和 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，关闭 CLI 后台自更新；
    升级统一走后台“Agent / 工具”按钮。
- **T3 接入**：`admin/lib/t3-providers.js` 新增 `applyT3AntigravityProvider()`，在 PATH
  上存在可执行 `agy`/`antigravity` 且 T3 设置里没有任何 `driver: "antigravity"` 实例时，
  向 `providerInstances` 写入默认实例 `antigravity`（`enabled: true`、
  `config.authMethod: "oauth-personal"`）；已有实例（用户改过登录方式/`binaryPath`/状态）
  不覆盖，id 被其他 driver 占用时仅告警。`admin/server.js` 的 `applyModels()` 在启动和
  保存模型配置时调用。登录方式、API Key、模型列表都在 T3 的 Providers 设置里管理，
  **不走后台第三方模型分配**：T3 的驱动不支持自定义 baseUrl / `modelProvider: "gemini"` /
  `customModelsConfig`，启动 `agy acp` 时会剥离 `GEMINI_API_KEY` / `GOOGLE_*` 再按实例
  登录方式注入。
- **MCP / 技能 / 持久化**：
  - `admin/lib/browser.js` 写入 `~/.gemini/config/mcp_config.json` 的
    `mcpServers.agenthub-cdp`（保留其他服务器），关闭 CDP 时只删自己的键；T3 的
    antigravity 驱动会把该文件链接进每个 provider profile。
  - 新增 `admin/lib/antigravity.js`：把共享技能目录 `~/.agents/skills` 登记到
    `~/.gemini/config/skills.json` 的 `entries`（保留已有条目/`inherits`/其他字段，坏 JSON
    只告警不覆盖）；专有技能仍放 `~/.gemini/config/skills`。同样由 `applyModels()` 调用。
  - `init.sh` / `entrypoint.sh` 创建 `~/.gemini/config/skills` 与
    `~/.gemini/antigravity-cli/skills`；`CONFIG_DIR/gemini` 继续持久化整个 `~/.gemini`。
- **后台与文档**：Agent/工具提示、模型说明、浏览器 MCP 说明和 `browserSummary` 已补充
  Antigravity；README / AGENTS 更新了架构、模型约定、技能/挂载/缓存表和新增 agent 的清单。
- **验证**：
  - `node --check`（`admin/server.js`、`admin/lib/*.js`）、`bash -n entrypoint.sh init.sh`、
    `docker-compose.yml` YAML 校验、`index.html` 内联脚本语法校验通过。
  - 临时 `HOME` 单元测试通过：技能 manifest 首次写入/幂等/保留字段/坏 JSON 告警，
    T3 provider 自动创建/幂等/不覆盖已有 antigravity 实例/id 冲突告警/坏 JSON 告警，
    浏览器 MCP 写入与清理（保留其他条目）。
  - 本地 HTTP 模拟 release 服务测试通过：`listAgents()` 版本读取、更新成功替换并清理
    临时文件、sha512 不匹配拒绝且保留旧二进制、manifest 与二进制版本不一致拒绝、
    manifest 失败返回错误；同时用真实官方 manifest 验证了 `linux_amd64.json` 格式可解析。
  - 用本地 `agy 1.6.1` 验证 `agy mcp list` 能读出后台生成的 `agenthub-cdp` 配置。
  - 未在本次环境中重新构建 Docker 镜像或跑完整的 T3 登录/会话流程。

## 2026-12-16

### 修复 bili 子进程卡死后 supervisor 无法再拉起（以及 bili 开启后无法对话的排查）

- **背景**：容器内存上限被设为 3 GiB（swap=0），超大上下文请求下 cgroup 记录
  12 次 `oom_kill`：bili 被 SIGKILL 多次、T3 也退出过 137。之后 bili 进程
  （pid 191784，启动于 15:17:14）卡在内核不可中断等待（`wchan=__cv_broadcast`，
  ZFS 卷上的 `index.db` 读取），SIGKILL 无法立即生效。旧 `ManagedProcess.stop()`
  8 秒超时后仍保留 `this.child` 引用，`isRunning()` 恒为 true：`start()` 直接
  返回 false，`restart()` 也拉不起新进程；`PUT /api/bili` 在配置未变
  （`written=false`）时又跳过了启动分支。表现为后台反复开关 bili 都没用，
  8787 无监听，开启 bili 后所有请求失败，只能关掉 bili 走直连才能对话。
- **另外**：宿主机部署目录当时落后于仓库，运行中的管理后台还是旧版
  `anthropic-proxy.js`（缺 `8b8d84b` 的保留上游协议修复），所以即使 bili 跑起来，
  Claude 请求也会被转发到 `api.anthropic.com` 返回 404。改完要 `git pull` 并
  重启容器才能真正生效，管理进程不重启不会加载磁盘上的新代码。
- **修复**：`ManagedProcess` 在 `stop()` 超时后把仍存活的子进程记为
  `signal=SIGKILL` 的 `lastExit` 并解除 `this.child` 引用、关闭日志流；
  `isRunning()` 改为检查子进程真实存活（`exitCode`/`signalCode` 均为空），
  `start()` 清掉已退出但未处理的引用，`status()` 对非运行状态不再返回 pid/uptime。
  `PUT /api/bili` 改为：启用时只要不在运行就 `start()`，运行中且配置有变化或
  health 探测不通就 `restart()`；关闭时 `stop()`。D 状态进程只能靠重建/重启容器清除。
- **运维提示**：`.env` 的 `MEM_LIMIT` 应从 3g 调到 6g 并用
  `docker compose up -d` 重建容器（`restart` 不重新读取内存上限，也清不掉
  D 状态进程）；上下文窗口方面 bili 的 `modelContextLimit` 只是未知模型的兜底，
  已识别模型（如 `cn:deepseek-v4.1-flash`）仍按注册表 1M 计算，需要更早压缩应改
  bili Web UI 的 `compress.modelContextLimit` / `compress.maxContextLimit`。

### 修复 DeepSeek Harness (dsh) 在 T3 中显示版本 v0.0.1

- **背景**：dsh 的 ACP 层（`@deepseek-ai/dsh-acp` 的 `initialize`）把
  `agentInfo.version` 写死成 `0.0.1`，而实际安装的 `@deepseek-ai/dsh` 是
  `0.3.0-rc.1`；T3 直接展示 ACP 握手返回的版本，因此智能体页面显示 v0.0.1。
- **修复**：新增 `scripts/dsh-acp-shim.cjs` 作为 stdio 透传代理，只在
  `initialize` 响应里把 `deepseek-harness-acp` 的 version 替换成已安装包的
  `package.json` 版本（兜底跑 `dsh --version`）；`entrypoint.sh` 在
  `/root/.local/bin/dsh` 生成 755 wrapper 转调该 shim，`admin/lib/t3-providers.js`
  把 `agentHubDsh.config.commandPath` 指向 wrapper。wrapper basename 保持
  `dsh`，不影响 T3 对 dsh ACP probe 的历史隔离逻辑。
- **验证**：`initialize` 握手返回 `agentInfo.version: 0.3.0-rc.1`；修改 T3 设置后
  `~/.t3/caches/agentHubDsh.json` 的 `version` 更新为 `0.3.0-rc.1`，状态仍为
  `ready`。

### 修复 ZCode (GLM) 在 T3 里显示“未找到 / Local ACP executable is not available”

- **背景**：compose 把 `scripts/` 只读挂到 `/opt/agent-hub/bin`，如果宿主机文件丢了执行位
  （Windows 检出、拷贝/同步丢 mode 等），T3 的 Local ACP 对 `commandPath` 做 `X_OK` 校验会
  直接失败，状态显示“未找到 · Local ACP executable is not available on this environment's PATH”。
  本环境里 `/opt/agent-hub/bin/zcode-acp-shim.cjs` 就是 mode `000` 且挂载为只读，无法 chmod。
- **修复**：`entrypoint.sh` 在可写的 `/root/.local/bin/zcode-acp-shim.cjs` 生成一个 755 的
  wrapper（`exec node /opt/agent-hub/bin/zcode-acp-shim.cjs "$@"`，node 只需要读权限）；
  `admin/lib/t3-providers.js` 把 `agentHubZcode.config.commandPath` 指向该 wrapper，并把
  迁移判断从 basename 比较改为完整路径比较，已有旧路径会在启动时自动改过来。
- **验证**：用 wrapper 跑 ACP `initialize` 握手返回 `agentInfo: zcode-agent 1.4.0`；
  修改 T3 设置后约 20 秒内 `~/.t3/caches/agentHubZcode.json` 变为 `status: ready`、
  `installed: true`，并列出后台模型（`cn:deepseek-v4.1-flash`、`cn:glm-5.3-flash` 等）。

### 修复 Claude 经 bili 转发时上游协议被剥掉

- **背景**：`AnthropicProxy` 拼 bili 的 `/bili/anthropic/<上游>` 路径时去掉了
  `http://` / `https://`。bili 把没有协议的路径当成 Anthropic 官方站点的相对路径，
  转发到 `https://api.anthropic.com` 并返回 404，Claude 于是报模型不存在或不可访问。
- **修复**：构造 bili 目标 URL 时保留完整上游地址，让 bili 能按实际协议和主机转发。
- **验证**：用 Claude 当前配置的模型通过 `http://127.0.0.1:3774/anthropic-proxy`
  请求，确认 bili 将请求转发到配置的第三方网关并返回 200。

## 2026-12-15

### 模型配置新增每模型“输出上限”（maxTokens）

- **背景**：Pi 对自定义模型默认 `maxTokens=16384`（`packages/coding-agent/src/core/model-config.ts`），
  思考 token 和答案共享这个上限，最大思考模式下很容易打满，报
  "pi response was cut off at the model's output length limit"。后台之前只配置了
  上下文窗口，各 agent 的输出上限全部落在各自的默认值上。
- **后台**：模型条目新增可选 `maxTokens`（正整数，留空=不设置；`normalizeModelEntry`
  解析校验，重复 id 合并时取先出现的非空值），管理页“更多模型”行和默认/快速模型的
  能力行都加了“输出上限”输入框；`modelsSignature` 把 `maxTokens` 纳入变更检测，
  改动后会触发 T3 重启。
- **各 agent 写入**（`admin/lib/models.js`）：
  - Pi：models.json 条目写 `maxTokens`，并顺带把配置里的“上下文窗口”写成 `contextWindow`；
  - dsh：pi-ai provider 的模型条目写 `maxTokens`（`packages/ai/src/types.ts` 支持）；
  - OpenCode：模型条目写 `limit.output`（config.json schema 的 `Config.ModelEncoded`）；
  - ZCode：zai-api 规则的 `maxOutputTokens.max` 用模型 `maxTokens`，没填维持 128000；
  - Claude：按默认模型的 `maxTokens` 写 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`
    （Claude 对未知模型默认 32000），加入 env 管理列表，取消分配时一并清理；
  - Codex：模型目录没有输出上限字段，无法配置（README 已说明）。
- **踩坑**：OpenCode 的 `limit.context` 没有顺手写——只写后台明确配置的输出上限，
  上下文行为维持 OpenCode 原状；Pi 的 `contextWindow` 同理只透传已填的值（>0），
  不填让 Pi 用自己的默认 128000。

### 管理后台/脚本源码改为挂载，改代码不再需要重建镜像

- **背景**：compose 原本只挂配置和工作区，源码全部打进镜像（`/opt/agent-hub`），
  每次改 admin/ 脚本都要 `git pull` + 重新 build，而运行环境（agent CLI、依赖）
  几乎不变。
- **做法**：compose 新增只读挂载——`admin/server.js`、`admin/lib`、`admin/public`
  对应镜像内的同名路径；`scripts/` 整目录挂到 `/opt/agent-hub/bin`
  （zcode-acp-shim.cjs 用 `__dirname` 找同目录的 zcode-model-patch.cjs，
  整目录挂载保持两个文件同目录）；`scripts/harden_t3.sh` 和 `entrypoint.sh`
  单文件挂载。根目录用 `${HUB_SOURCE_DIR:-.}`，默认即 compose 文件所在的仓库检出。
- **升级流程**：`git pull` + `docker compose restart`（restart 会重跑 entrypoint，
  挂载内容即时生效）。仍需 build 的场景：改 `Dockerfile`、`admin/package.json`
  （依赖）、基础镜像。`docker compose restart` 不会重新解析 compose，改挂载/端口
  / .env 仍要 `down && up -d`。
- **注意**：镜像里的同名源码副本保留（挂载失效时兜底）；server.js 对 `APP_DIR`
  只有读操作（public/index.html），harden_t3.sh 的运行时输出写 /etc/t3code，
  都不在只读挂载范围内，无写入冲突。

## 2026-12-14

### billion-context（bili）上下文压缩代理接入

- **镜像**：Dockerfile 新增 `INSTALL_BILI` 构建参数（默认 true），npm 全局安装
  `billion-context` 到 /opt/agents；compose 同步加开关并传 `ACP_AUTO_UPDATE=0`，
  容器内关闭 bili 的自动更新，升级统一走后台“Agent / 工具”按钮。
- **进程托管**：supervisor 新增第三个常驻进程 `bili start`（bili.log），启动顺序
  变为 模型配置 → bili（启用时等 `/__bili/health` 就绪，最多 20s）→ t3 → Multica。
  bili 启动失败不阻塞 t3：ManagedProcess 持续重试，恢复后新会话自动走压缩。
  端口/地址改动通过 `ManagedProcess.updateCommand` 以 `--port/--host` 传给下次启动。
- **端点改写**（`admin/lib/models.js` + 新 `admin/lib/bili.js`）：bili 启用时
  Codex/OpenCode/Pi/dsh 的模型端点写成 `http://127.0.0.1:<port>/bili/<上游>`，
  ZCode 写成 `/bili/anthropic/<上游>`（Anthropic Messages 协议）；关闭时自动恢复
  直连。`stripBiliPrefix` 负责识别已带前缀的 URL，手工改过的配置也能正确回退。
- **Claude 链路**：保持 Claude → 后台 anthropic-proxy（billing-header 剥离）→
  `bili/anthropic/<上游>`；`AnthropicProxy.configure` 新增 bili 参数，关闭时回到直连。
- **配置面**：settings.json 新增 `bili` 节（enabled/port/host/contextWindow，
  store.js 的 `normalizeBiliSettings` 做归一化）；bili 自己的配置文件只写
  `port`/`host`/`modelContextLimit` 三个键，压缩参数留给 bili 的 Web UI。
  监听地址默认 `127.0.0.1`：bili 面板无鉴权，host 网络下不能默认暴露到局域网。
- **管理页**：新增“上下文压缩 (billion-context)”区块（开关、端口、地址、兜底窗口、
  重启、打开 bili 后台直链、health 状态）；日志下拉加 bili 来源；
  “Agent / 工具”加 bili 行可一键升级。`PUT /api/bili` 在开关变化时重跑
  `applyModels()` 并重启 T3，让各 agent 端点立即生效。
- **验证**：实测 bili 0.1.219 真包（start 前台、--port/--host 覆盖、health、
  Web UI、`/bili/anthropic/<上游>` 转发）；临时 HOME 冒烟覆盖六个 agent 端点的
  开/关改写；模拟 supervisor 启动确认进程拉起与 /api/status、/api/agents 正常。

## 2026-12-03

### ZCode 接入第三方 Anthropic 网关 + 自定义模型；恢复 T3 内置浏览器

- **ZCode 只写 key、不写端点的旧行为导致第三方网关不可用**：zcode-agent 每次
  运行会复制 `~/.zcode` 并把 provider 规则裁剪到只剩 `zai-api`，但复制时
  保留 `api.baseUrl`、只替换 access key。旧实现只写
  `~/.zcode-agent/credentials.json`，于是调用仍然打到
  `https://api.z.ai/api/anthropic`，用第三方网关 key 必然认证失败。
  现在 `admin/lib/models.js` 会把分配给 ZCode 的配置的 Anthropic 端点写进
  `~/.zcode/v2/provider_config.json` 的 `zai-api` 规则
  （`api.type=anthropic-messages`，首次写入时把原文件备份到
  `~/.zcode-agent/zcode-provider-config.backup.json`，取消分配时还原），
  key 仍写 credentials.json。
- **后台模型直接注册，不再做 id 映射**：引擎支持在 zai-api 规则上通过
  `personalModelIds` + `modelConfigRules.providerModelRules` 注册任意模型
  （zcode-agent 自己就是这样注册 GLM-5.4 的）。hub 现在把每个后台模型 id、
  上下文窗口、视觉开关、思考等级和 max output 写进 provider config；新增
  `scripts/zcode-model-patch.cjs` 作为 `node --require` 预加载模块，替换
  zcode-agent 主进程里写死的 `normalizeModel / supportedEfforts /
  supportsImage / effortProblem` 并扩展 `OFFICIAL_IDS`。
  `scripts/zcode-acp-shim.cjs` 用 `node --require ... zcode-agent-acp.js`
  启动它（不用 `NODE_OPTIONS`，避免 patch 引擎子进程）。T3 选择器里显示的
  就是 `cn:deepseek-v4.1-flash`、`cn:glm-5.3-flash` 等真实 id。
- **回退**：patch 会检查 zcode-agent `lib/models.js` 的导出结构；升级后结构
  变化时 `apply()` 返回 false，shim 自动退回按 `zcodeModel` 映射到
  GLM-5.4 / GLM-5.3 / GLM-5.3-Flash 的旧模式；`ZCODE_NATIVE_MODELS=0`
  可强制回退。目录文件仍是 `~/.zcode-agent/agenthub-models.json`。
- **Provider 自动迁移**：`admin/lib/t3-providers.js` 把 `agentHubZcode`
  的 commandPath 从 `zcode-agent-acp` 改为 shim；旧版 hub 写的实例会原地
  升级并保留 T3 加进来的 `customModels` 等字段，用户手工加的同类 provider
  仍然不重复创建。
- **修复 shim 被当成 ESM 加载**：`/opt/agent-hub/package.json` 是
  `"type": "module"`，最初把 shim 复制成无扩展名的 `zcode-acp-shim`，
  Node 会按 ESM 加载并报 `require is not defined`，T3 里表现为
  “The ACP agent could not create a test session.”。现在源文件和镜像内文件
  都使用 `.cjs`（`/opt/agent-hub/bin/zcode-acp-shim.cjs`），Dockerfile 显式
  `chmod 755`，patch 文件显式 `chmod 644`；旧 provider 实例会按 basename
  自动迁移到新路径。
- **浏览器被加固脚本误锁**：`scripts/harden_t3.sh` 之前把
  `enableAgentBrowserAccess` 锁死为 false，T3 内置预览浏览器因此不可用。
  现在默认不写这个 policy 键，由用户在 T3 设置里控制；需要强制关闭时设
  `T3_HARDENING_LOCK_AGENT_BROWSER=1`。遥测、更新、agent 反馈、设备指令
  仍然关闭/锁死。
- **注意**：ZCode 每次请求都会带工具 schema，模型必须支持 tool calls；
  `agnes-3.0-flash` 这类不支持工具的模型会报 `invalid_model_request`。
- **验证**：隔离 HOME 下跑 `applyModelConfig` 全生命周期（写入 →
  用户 provider 配置备份/保留 → 换模型清理旧规则 → 取消分配还原）；
  `applyT3AcpProviders` 创建/迁移/删除；用真实网关 key 经 shim 分别选择
  `cn:glm-5.3-flash`、`cn:deepseek-v4.1-flash`、`cn:mimo-v2.6-pro`
  完成 prompt，均返回 `stopReason=end_turn`；`ZCODE_NATIVE_MODELS=0`
  时回退映射也能跑通；admin 启动冒烟正常。`node --check` / `bash -n`
  / 前端脚本检查全绿。

### 修复 ZCode / dsh 在 T3 里看不到、dsh 模型不生效

- **dsh 补丁写错插件实例**：旧实现 `insert` 一个新的 `@deepseek-ai/dsh-llm-pi-ai`，
  但 acp profile 已由 `dsh-base` 加载同一个插件，启动报
  `configurable provider "amazon-bedrock" is already declared`，agenthub route
  根本没注册，T3 里看不到配置的模型。改为 patch 已有的 `id: llm-pi-ai` 条目，
  写入 `providers.agenthub`；补丁的 config 是整体替换，所以先合并用户在同一文件里
  对 `llm-pi-ai` 写的普通对象配置，遇到 `!!js` 表达式跳过并警告。旧版
  `agenthub-hub-models` / `agenthub-key-env` insert 行会在升级时清掉。分配时还会把
  `acp` / `agent-default-model` 的默认 provider/model 指到 agenthub 的 `defaultModel`，
  否则新会话默认使用没有 `DEEPSEEK_API_KEY` 的 `deepseek-official`。
- **清理逻辑误删 MCP**：旧代码按 `agenthub-` 前缀删 dsh 补丁行，会把
  `agenthub-cdp-mcp` 一起删掉；现在只认两个旧模型 id，MCP 行保留。
- **T3 provider 自动注册**：新增 `admin/lib/t3-providers.js`，在 `applyModels()`
  里按分配写入 T3 `providerInstances`：`agentHubZcode`（`zcode-agent-acp`）和
  `agentHubDsh`（`dsh --profile acp`）。取消分配只删 hub 创建的 instance；
  用户手工加的同类本地 ACP provider 不重复创建。T3 会在下次 provider 状态刷新时
  读取（实测无需重启，缓存里约 20 秒出现）。
- **验证**：隔离 HOME 跑 applyModelConfig / applyT3AcpProviders 全生命周期
  （用户 provider 合并、旧 insert 清理、MCP 行保留、幂等、取消分配）；
  dsh ACP initialize/session-new 无警告，模型列表包含 agenthub 的 4 个模型；
  zcode ACP session 返回 GLM-5.4 / GLM-5.3 / GLM-5.3-Flash。
- **注意（已被本日上方“ZCode 接入第三方 Anthropic 网关”条目取代）**：当时 ZCode
  只能用 Z.ai 官方端点。现在 hub 会把配置的 Anthropic baseUrl 写进
  `~/.zcode/v2/provider_config.json`，并用 `zcode-acp-shim` 映射模型 id。

### 新增 DeepSeek Harness（dsh）支持

- **选型**：容器里的 DeepSeek 用官方 npm 包 [`@deepseek-ai/dsh`](https://www.npmjs.com/package/@deepseek-ai/dsh)
  （github deepseek-ai/deepseek-harness，2026-11 仍在 RC 阶段）。bin 为 `dsh`，要求
  Node ≥ 24.9（镜像 node:24 满足）。`dsh --profile acp` 暴露标准 ACP 接口；
  **T3 官方文档（docs/user/providers-acp.md）即以 `dsh --profile acp` 作为 Local ACP
  command 的示例**，且 T3 源码（provider-acp-registry probe）对 `dsh` 有专门的探测
  历史隔离（`isolateDeepSeekProbeHistory`：dsh 会把 session/new 持久化且不提供
  session/delete，T3 给 probe 注入临时 patch 隔离历史），是一等公民，不用绕路。
- **安装链路**：Dockerfile `ARG INSTALL_DSH`（默认 true）装进 `/opt/agents` 持久卷；
  agents.js AGENTS 表新增 `dsh`（`@deepseek-ai/dsh`，bin `dsh`）；后台 agent 列表
  可更新。`dsh --version` 只打印版本退出，探测安全。
- **模型配置（models.js）**：dsh 有两条模型路径——官方 DeepSeek API（`DEEPSEEK_API_KEY`，
  模型列表自动拉取）与第三方网关（`llm-pi-ai` provider route）。hub 分配时写
  `$DSH_HOME/profiles/acp/cordis.patch.yml`（挂载为 `CONFIG_DIR/dsh`）：一条 insert
  放 pi-ai route（`apiKeyEnv: AGENT_HUB_DSH_KEY` + 协议 `openai-completions` /
  `openai-responses` / `anthropic-messages` + 模型 + `reasoningEfforts` 等级映射）。
  **（此写法会重复注册 pi-ai 插件，已被上方 2026-12-03 的修复条目取代，不要照抄。）**
  **key 不落盘**，与 Codex 同模式经 supervisor 的 process.env 注入
  （`AGENT_HUB_DSH_KEY` 加入 MANAGED_ENV）；`server.js` 把 Codex key 变化逻辑推广为
  envKeysChanged（codex+dsh），换 key 触发 T3/Multica 重启。
- **MCP（browser.js）**：dsh 没有 JSON MCP 配置，用 cordis patch 的
  `dsh-mcp-client` insert 行（`transport: stdio` + `serverName` + `command/args`）。
  CDP 卡片写入 `serverName: agenthub-cdp` 的 stdio 行，`failOnStartupError: false`
  （MCP 起不来不拖死 agent）。admin/package.json 新增 `yaml` 依赖（`yaml@^2.9`）读写
  补丁文件，写入走 tmp+rename 原子替换（dsh 的 HMR watch 会热加载）。
- **关键坑位**：
  - cordis.patch.yml 是**整个文件由 hub 与用户共同管理**的 YAML：hub 只动固定 id 的行
    （`agenthub-hub-models` / `agenthub-cdp-mcp`），**必须按 id 值过滤、不能按 parse
    出的对象引用过滤**（parse 两次的对象引用不同，identity 过滤会漏删旧行导致重复追加；
    第一版测试就踩了这个坑）。取消分配时只清 agenthub 行，用户自己的行保留，清空才删文件。
  - dsh 原生读取 `~/.agents/skills`（user root）和项目 `.agents/skills`，共享技能
    自动生效，不需要 entrypoint 同步（与 Codex/OpenCode/Pi 同类）。
  - 遥测：dsh 的 OTel session 上传默认 `FEEDBACK_ONLY`（提交反馈时把会话上下文发往
    `dsh-otel-collector.deepseeksvc.com`），`harden_t3.sh` 新增
    `DSH_TELEMETRY_MODE=DISABLED` 关闭。官方 API 请求附带的 session-log
    （`dsh_session_log` 字段）是独立通道，不经该变量；第三方网关不受影响，
    官方 API 场景需在 patch 里 disable `session-log-deepseek`（文档已注明）。
  - pi-ai 对 OpenAI 兼容网关默认按 OpenAI 本体处理请求形状，网关普遍不接受
    developer 角色与 `max_completion_tokens`；报错时用户需在 route 的 `compat` 加
    `supportsDeveloperRole: false` / `maxTokensField: max_tokens`（hub 不代写）。
- **其他接线**：compose 挂载 `CONFIG_DIR/dsh:/root/.dsh` + `INSTALL_DSH`；
  init.sh 建 `CONFIG_DIR/dsh`；entrypoint.sh mkdir `/root/.dsh`；UI 分配网格 5→6 列、
  agent 名单加 DeepSeek；modelsSignature 不需要特判（apiKey 已在签名里）。
- **验证**（无 Docker，全部真实跑通）：隔离 HOME 下 `applyModelConfig` 分配→文件内容
  断言（route 结构/等级过滤 `ultra` 警告/env key）、用户行共存、取消分配清理、幂等；
  `applyBrowserConfig` 用假 chrome-devtools-mcp 二进制走完整生命周期（写入→幂等→换
  CDP 地址→禁用清理），models 行全程保留；假 t3/multica + 隔离 DATA_DIR 起
  admin server 冒烟，`/api/agents` 返回 dsh 行（latest 0.2.2-rc.5）、healthz 正常；
  init.sh 验证 `config/dsh` 创建；`node --check` / `bash -n` 全绿。

### T3 启动前加固：关默认遥测、收窄 agent 上下文注入

- **审查背景**：对 t3code 最新源码（pingdotgg/t3code @ e0661db，npm 包 `t3` 0.1.13 只是
  launcher，真身是 GitHub Release 的自包含二进制）做了两条线的静态审查：
  - **数据外传**：服务端默认开启 PostHog 风格遥测（`apps/server/src/telemetry/AnalyticsService.ts`，
    批量 POST `https://ingest.t3.codes/batch/`，key 内置 `phc_*`），事件含模型名/驱动/effort/
    token 计数/平台/WSL 发行版/客户端设备型号/项目与线程数量；安装 ID 存
    `~/.t3/userdata/anonymous-id`（随机 UUID 的 SHA-256）。另有 T3 Connect relay 的 OTLP
    链路追踪（发往构建内置的 Axiom 端点，错误名/耗时，无地址堆栈）。**未发现 prompt、代码
    内容、文件路径、git remote 外传**；唯一可携带用户文本的通道是默认关闭的 agent 反馈
    （`agentFeedback.mode`）。桌面端没有额外 SDK，移动端崩溃上报只在配置 relay 后存在。
  - **上下文注入**：T3 给每个会话注入自己的 `t3-code` MCP 服务器，并追加
    `<runtime_info>`（"你跑在 T3 Code 的 X harness"、绝对路径引用要求）+ PR 链接规则 +
    编排长文（`packages/provider-core/src/server/runtimeInstructions.ts` /
    `orchestrationInstructions.ts`）；ACP agent 的用户 prompt 还会被
    `<t3_code_instructions>`/`<user_request>` 包裹（provider-acp adapter）。没有
    "You are T3 Code" 式身份替换、没有品牌推广、没有把 T3 仓库的 AGENTS.md/skills 塞进
    prompt，agent 原有 system prompt 完整保留——代价主要是上下文变长（编排指令约 5KB，
    ACP 包装在交互模式/工具变化时重发）。浏览器/设备/反馈三块有设置开关，编排指令随
    T3 MCP 走，没有独立开关。
- **处置**（全部用 T3 官方机制，不改二进制）：新增 `scripts/harden_t3.sh`，由
  `entrypoint.sh` 在 `exec node server.js` 之前 source（compose 传入开关）：
  1. 写 `/etc/t3code/policy.json`（T3 managed policy，`ManagedPolicyDocument` 校验，
     `schemaVersion:1` + `organization` 必填）：`limits.telemetry=false`、
     `limits.updates.mode=off`；锁死 `agentFeedback.mode=off`、
     `enableAgentBrowserAccess=false`、`enableAgentDeviceAccess=false`（后两者同时
     去掉对应 prompt 注入）。policy 只能关闭能力、不能开启，且进程启动时强制读取。
  2. export `DO_NOT_TRACK=1`、`T3CODE_TELEMETRY_ENABLED=false`、
     `T3CODE_OTEL_SDK_DISABLED=1`（三层开关双保险 + 关 relay 追踪）。
  3. 删除 `~/.t3/userdata/anonymous-id`（T3 运行时会重新生成，断开历史关联）。
  4. 可选 `T3_HARDENING_BLOCK_INGEST=1`：`/etc/hosts` 黑洞 `ingest.t3.codes`。
- **验证**：用与 t3code 相同的 effect 4.2.0 Schema 复刻 `ManagedPolicyDocument`
  （含 `onExcessProperty:"error"`）验证生成的 policy 通过解码且六个字段保留；未知键/
  错误 schemaVersion/缺 organization 三个负面样例被正确拒绝（证明严格校验存在且我们
  的文件合规）。脚本行为验证：`T3_HARDENING=0` 跳过、`T3CODE_HOME` 指向临时目录时
  anonymous-id 被删、三个环境变量被 export、自定义组织名与 hosts 黑洞生效。
- **坑位备忘**：
  - T3 对 policy 是**未知键拒绝启动**的严格校验（`t3 policy check`）；升级 t3 后
    schema 可能变化，容器起不来时先 `T3_HARDENING=0` 再排查。
  - policy `settings` 的键必须是 T3 `ServerSettings` 顶层字段
    （`managedSettings.makeManagedSettings` 逐键校验）；`limits.updates.mode` 只认
    `auto|off`；`ManagedPolicySetting` 固定为 `{value, locked}` 结构。
  - 遥测开关的优先级：managed policy > `DO_NOT_TRACK` > `T3CODE_TELEMETRY_ENABLED` >
    CI 环境默认关。
  - 加固后 T3 界面显示 "Managed by Agent Hub local policy"，自动更新关闭
    （升级走后台"更新"按钮 = `npm install -g t3@latest`）。
- 文档同步：AGENTS.md 目录表 + 启动链路 + `.env` 表 + 新增第 9 节；README `.env`
  表 + 新增"隐私与遥测加固"小节。

## 2026-11-30

### 新增 ZCode（zcode-agent）支持

- 容器里的 ZCode 用 npm 包 `zcode-agent`（内含从 zai-org/ZCode Apache-2.0 源码构建的
  headless 引擎，`zcode-agent acp` 暴露标准 ACP 接口）。官方 ZCode CLI 没有公开 npm 包
  （`@zcode/cli` 在源码仓库里 `private: true`，GitHub Releases 只有桌面安装包），
  自构建发行包还需要自托管下载地址，所以选了维护中的第三方包（要求 Node ≥ 22.13）。
- 安装链路：`Dockerfile` 新增 `INSTALL_ZCODE`（默认 true），装进 `/opt/agents` 持久卷；
  后台 agent 列表可更新。`zcode-agent --version` 只打印版本即退出，版本探测安全。
- **模型配置的特殊性（历史；已被 2026-12-03 上方条目取代）**：zcode-agent 的引擎把模型硬锁在 Z.ai 官方端点 + GLM 系列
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
