# T3 Code Agent Hub

T3 Code 控制面 + 多 agent CLI + Multica runtime，单容器部署，附带一个轻量管理后台。

## 快速开始

```bash
./init.sh
# 可选：编辑 .env 改 WORKSPACE_DIR / CONFIG_DIR / 端口，然后重跑一次
# ./init.sh
docker compose up -d --build
```

访问（默认端口，改 `.env` 后以 `.env` 为准）：

- T3 Code: `http://localhost:3773`
- 管理后台: `http://localhost:3774`（Basic Auth，用户名随意，密码是 `.env` 里的 `ADMIN_TOKEN`）

## 配置（.env）

`./init.sh` 会在 `.env` 不存在时从 `.env.example` 复制一份。Compose 用 `.env` 做 `${VAR}` 插值，所以改完要执行 `docker compose up -d` 重建容器；`docker compose restart` 不会应用新的挂载和端口。管理后台和脚本源码（`admin/`、`scripts/`、`entrypoint.sh`）以只读方式挂载进容器，`git pull` 后 `docker compose restart` 即可生效；只有改了 `Dockerfile`、`admin/package.json`（依赖）或基础镜像才需要 `--build` 重新构建。改过 `WORKSPACE_DIR` / `CONFIG_DIR` 后还要重跑一次 `./init.sh`，让新目录和权限先就位，避免 Docker 以 root 自动创建；只改端口不用重跑。

| 变量 | 默认值 | 说明 |
|---|---|---|
| `WORKSPACE_DIR` | `./workspace` | 宿主机工作区路径，挂到容器内 `/workspace`。建议用绝对路径并放在项目目录外，避免进入 Docker build context |
| `CONFIG_DIR` | `./config` | 宿主机配置/缓存/日志根目录，容器内路径不变 |
| `T3_PORT` | `3773` | T3 在宿主机上的监听端口 |
| `T3_BIND` | `0.0.0.0` | T3 监听地址；只允许本机访问可改 `127.0.0.1` |
| `ADMIN_PORT` | `3774` | 管理后台监听端口 |
| `ADMIN_BIND` | `0.0.0.0` | 管理后台监听地址；只在本机反代可改 `127.0.0.1` |
| `CDP_URL` | `http://127.0.0.1:16002` | 首次启动写入各 agent 的默认 CDP 地址；后台保存过设置后以 `settings.json` 为准 |
| `SHM_SIZE` | `1g` | 容器 `/dev/shm` 大小；Chrome 渲染大页面崩溃时调大 |
| `MEM_LIMIT` | `6g` | 容器内存上限（同时作用于 `mem_limit` 和 `memswap_limit`） |
| `ADMIN_TOKEN` | 空 | 管理后台 Basic Auth 密码；留空时 `init.sh` 自动生成 |
| `AUTOSTART_MULTICA` | `1` | 容器启动时是否自动恢复 Multica 并拉起 daemon |
| `T3_HARDENING` | `1` | T3 启动前加固（见下文[隐私与遥测加固](#隐私与遥测加固)）；`0` 关闭 |
| `T3_HARDENING_BLOCK_INGEST` | `0` | `1` 时额外用 `/etc/hosts` 黑洞 T3 遥测域名（policy 失效的最后防线） |
| `T3_HARDENING_POLICY_ORG` | `Agent Hub local policy` | managed policy 里的组织名 |
| `ZCODE_NATIVE_MODELS` | `1` | `1` 时给 zcode-agent 打运行时补丁，原生显示后台模型；`0` 回退到 GLM 官方 id 映射 |
| `T3_HARDENING_LOCK_AGENT_BROWSER` | `0` | `1` 时用 policy 锁死 `enableAgentBrowserAccess=false`。默认不锁，T3 内置预览浏览器由用户在 T3 设置里控制 |

关于端口：容器使用 `network_mode: host`，Compose 里没有 `ports:` 映射。`T3_PORT`、`ADMIN_PORT` 写多少，宿主机就监听多少；如果和宿主机已有服务冲突，容器会启动失败，换一个空闲端口即可。`CDP_URL` 里的 `16002` 也是宿主机端口，不是映射出来的。

关于目录：`WORKSPACE_DIR`、`CONFIG_DIR` 只影响宿主机侧挂载，容器内仍然是 `/workspace`、`/root/.codex` 等固定路径。换目录不会自动搬迁旧数据，需要先把原来的 `workspace/`、`config/` 内容拷到新位置；建议先 `docker compose down` 再操作。自定义目录如果放在项目内，记得同时加入 `.gitignore` 和 `.dockerignore`，避免被提交或进入 Docker build context。

### Docker 命名

| 对象 | 名称 |
|---|---|
| 镜像 | `agent-hub/t3-agents` |
| Compose 服务 / 容器 | `t3code` |
| 命名卷 | `agent_npm` / `agent_local`（Compose 会自动加项目前缀） |

`agent-hub/t3code-only` 是旧项目遗留的镜像名，已统一为仓库名 `agent-hub/t3-agents`；下次 `docker compose up -d --build` 会构建新名字。旧的本地镜像不会自动删除，确认不用后可以执行 `docker image rm agent-hub/t3code-only`。

命名卷故意保留原名：Docker 只在卷首次创建时从镜像初始化，改名会让容器挂到一个全新的空卷，已安装的 agent 和工具需要重装。

## 历史改动（完整记录见 [CHANGELOG.md](CHANGELOG.md)）

本节记录早期升级要点；之后的模型、技能、字体等改动都在 `CHANGELOG.md`。

### 1. 容器重建不再重装 agent

原来的 `entrypoint.sh` 每次启动都会执行更新循环，但版本检查有 bug：

```bash
local_name="${pkg##*@}"   # @anthropic-ai/claude-code -> claude-code
npm ls -g "claude-code"   # 永远查不到，于是每次都重装
```

同时 `npm install -g` 写进的是容器可写层，`docker compose down` 后必然丢失。

现在：

- 所有 agent CLI 包装进 `/opt/agents`，compose 用命名卷 `agent_npm` 持久化；`chrome-devtools-mcp` 和 Antigravity CLI 基础版本装在镜像里（`/usr/local`），后台更新后写入持久卷 `/opt/agents` 或 `/root/.local/bin`（见下文 Antigravity 说明）；
- `/root/.local` 保留为命名卷 `agent_local`，供 pipx/uv 等 user-level 工具使用，也存放后台更新后的 Antigravity CLI（`/root/.local/bin/agy`）；
- Claude Code 设置 `CLAUDE_CONFIG_DIR=/root/.claude`，全局状态文件落在 `CONFIG_DIR/claude/.claude.json`（默认 `config/claude/.claude.json`）。旧布局的 `config/claude.json` 会在 `init.sh` 里自动迁移；这样也避免了文件级 bind mount 与 Claude 的原子写入冲突。**已有部署升级后请先重跑一次 `./init.sh` 再重建**；
- Git 全局配置改为挂载目录 `${CONFIG_DIR:-./config}/git:/root/.config/git`（默认 `./config/git`），`GIT_CONFIG_GLOBAL` 指向其中的 `gitconfig`，不再直接挂载单个文件，Docker 不会再把源建成目录；镜像里的 `/etc/gitconfig` 设置了 `safe.directory = *`，避免 workspace 宿主 uid 与容器 root 不一致导致 git 拒绝操作。老部署如果默认的 `config/git/gitconfig` 已被建成空目录，`init.sh` 会尝试恢复，修复后需要重启容器；
- 删除了启动时的自动更新循环。升级在管理后台点按钮，写入的是持久卷。

首次 `docker compose up --build` 会从镜像初始化这两个卷；之后 `down` / `up` 不会重装。

> 需要 Docker Compose ≥ 2.24（`env_file` 的 `required: false` 语法）。如果改了安装开关、想从镜像重新灌一次包，执行 `docker compose down -v` 再 `up --build`；`-v` 只删这两个命名卷，`CONFIG_DIR`、`WORKSPACE_DIR` 是 bind mount，不受影响。

### 2. root 下 Claude Code 报 bypassPermissions

容器本身已经是隔离边界，按官方提示设置：

```yaml
environment:
  - IS_SANDBOX=1
```

如果以后想改成非 root 运行，需要同时改 `HOME`、所有 `/root/...` 挂载点和卷权限，不能只加 `USER`。

### 3. 管理后台（Hono，无构建步骤）

没有用 Next.js：这个后台只有表单、命令执行和日志轮询，Next 的构建链和运行时会明显增加镜像体积与启动时间。现在用的是 `hono` + `@hono/node-server` + 原生 HTML/JS，单进程、无打包。

功能：

- **T3 配对码**：按钮执行 `t3 pair`，解析配对链接并生成二维码；如果 T3 刚重启导致命令失败，会自动回退到 `t3.log` 里最后一次 `Pairing URL:`；另有“重启 T3”按钮；
- **Agent 版本**：列出已安装/最新版本，逐个更新；
- **浏览器 / CDP**：给所有 agent 统一配置外部 Chrome CDP，测试连接，安装/更新 `chrome-devtools-mcp`；
- **第三方模型**：一份配置分配给多个 agent，支持任意多个模型，以及每个模型的“视觉”、“思考等级”和“输出上限”标记（不同模型可以配置不同等级）；自动生成各自配置文件；
- **Multica**：保存 server_url/app_url/token，登录、启停 daemon、看日志；
- **日志**：T3 / Multica / 管理后台三个来源。

后台和 T3 在同一个容器里：`entrypoint.sh` 先准备目录、合并 Claude 的技能视图，然后把进程交给 `node server.js` 作为 supervisor，由它拉起 `t3 serve` 和 `multica daemon start --foreground`。

### 4. 第三方模型配置

管理后台里的“模型配置”会写入：

| Agent | 文件 | 说明 |
|---|---|---|
| Claude Code | `~/.claude/settings.json` + `~/.t3/userdata/settings.json` | `ANTHROPIC_BASE_URL`（指向本机代理）/ `ANTHROPIC_AUTH_TOKEN` / 模型；额外模型写 T3 的 `providerInstances.claudeAgent.config.customModels` |
| Codex | `~/.codex/config.toml` + `~/.codex/agenthub-models.json` | 自定义 provider，`wire_api = "responses"`，`model_catalog_json` 提供选择器里的自定义模型 |
| OpenCode | `~/.config/opencode/opencode.json` | `providers.agenthub`（含 `models[].variants`）+ `model` / `small_model` |
| Pi | `~/.pi/agent/models.json` + `settings.json` | `agenthub` provider + 默认模型 |
| ZCode | `~/.zcode/v2/provider_config.json` + `~/.zcode-agent/credentials.json` + `~/.zcode-agent/agenthub-models.json` | zai-api 的 Anthropic 端点、API Key，以及 `personalModelIds` / `providerModelRules` 形式的后台模型注册（见下方 ZCode 说明） |
| DeepSeek (dsh) | `~/.dsh/profiles/acp/cordis.patch.yml` + `AGENT_HUB_DSH_KEY` 环境变量 | pi-ai provider route（baseUrl/协议/模型/等级），key 不落盘（见下方 dsh 说明） |
| Antigravity CLI | 不由后台“第三方模型”管理 | 通过 T3 内置 Antigravity provider 设置登录方式（Google 账号 / Gemini API Key / Vertex AI），模型来自账号或端点（见下方 Antigravity 说明） |

注意：

- **Claude Code 只能接 Anthropic 兼容端点**；它的 SDK 会自己在 baseUrl 后追加 `/v1/messages`，所以 `ANTHROPIC_BASE_URL` 不要再带末尾的 `/v1`（后台会自动去掉并打警告）；
- 协议可以选 **“同一配置同时支持两者”**：同一个配置里 OpenAI 用 `baseUrl`，Claude 用 `anthropicBaseUrl`（留空则自动去掉 `baseUrl` 末尾的 `/v1`），不需要为同一个网关建两份配置；
- Claude Code 的请求里有一个第三方网关可能拒绝的 `x-anthropic-billing-header:` 块（`llms.zj-qq.cn` 会返回 400 `Illegal API invocation from an unapproved channel`）。后端在管理后台同一个端口上挂了 `/anthropic-proxy` 转发路径（`ANTHROPIC_BASE_URL` 形如 `http://127.0.0.1:${ADMIN_PORT}/anthropic-proxy`，默认 3774），去掉该块后再发给上游；不需要额外端口，`CLAUDE_PROXY=0` 可关闭；
- 自定义模型 ID 不在 Claude Code 内置清单里时，用配置里的“上下文窗口”写入 `CLAUDE_CODE_MAX_CONTEXT_TOKENS`，避免 Claude 按 1M 猜测；默认模型配置了“输出上限”时同步写入 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`（Claude 对未知模型默认 32000，会被网关截断）；
- **Codex 目前只支持 OpenAI Responses**（`wire_api = "responses"`），Chat Completions-only 的网关无法给 Codex 用；
- Codex 的 key 通过环境变量 `AGENT_HUB_CODEX_KEY` 注入，所以新增、换 key 或**取消** Codex 分配时，后台都会重启 T3（以及正在运行的 Multica daemon），避免残留旧 key；
- 给 Claude/Codex 分配了协议不兼容的配置时，会打警告并清掉后台之前写入的配置，不会继续沿用旧端点；
- **默认模型、快速模型和“更多模型”都会写入各 agent 的模型列表**：OpenCode 用 `providers.agenthub.models` + `model` / `small_model`，Pi 用 `models[]`，Codex 用 `model_catalog_json`，Claude 用 T3 设置（见下条）。只写 `defaultModel` 会让快速模型和额外模型在 T3 里根本不出现；
- 每个模型可以勾选 **“视觉”**：OpenCode 写 `capabilities.input = ["text","image"]`，Pi 写 `input = ["text","image"]`，Codex 写 `input_modalities = ["text","image"]`。不勾选时按纯文本处理；Claude Code 没有对应开关，能否识图取决于模型和网关本身；
- 每个模型可以勾选 **“推理”** 并填写 **“思考等级”**（逗号分隔，留空表示不指定）：
  - OpenCode 写进 `providers.agenthub.models[id].variants`（数组，每项 `settings.reasoningEffort`），T3 的 OpenCode 模型选择器据此显示等级；未勾选“推理”时写 `variants: []`，关掉 OpenCode 默认生成的等级；
  - Pi 写 `reasoning: true` 和 `thinkingLevelMap`，只显示模型实际支持的等级；
  - Claude 在 T3 设置的 `customModels` 里生成 `effort` 选项，显式等级优先，没填时取网关 `/v1/models` 的 `reasoning_efforts`；
  - Codex 写 `model_catalog_json` 里的 `supported_reasoning_levels`，没填时沿用 Codex 模板能力；
  - 各 agent 只接受自己支持的等级（Claude：`low/medium/high/xhigh/max`；Pi：`off/minimal/low/medium/high/xhigh/max`；Codex：`low/medium/high/xhigh/max/ultra`），其它值会被忽略并在保存结果里提示；OpenCode 按填写值原样生成 variant。
- 每个模型可以填写 **“输出上限”**（最大输出 token 数，留空用各 agent 默认值）：Pi 写 models.json 条目的 `maxTokens`（Pi 默认 16384，思考 token 和答案共享这个上限，高思考等级容易被截断）、`contextWindow` 取配置里的“上下文窗口”；dsh 的 pi-ai 模型写 `maxTokens`；OpenCode 写 `limit.output`；ZCode 写 zai-api 规则的 `maxOutputTokens.max`（默认 128000）；Claude 按默认模型写 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`。Codex 的模型目录没有输出上限字段，无法配置。
- **Claude 的额外模型写进 T3 自己的设置**：`$T3CODE_HOME/userdata/settings.json` 的 `providerInstances.claudeAgent.config.customModels`（默认 `~/.t3/userdata/settings.json`）。T3 的 Claude 选择器只认这里，`ANTHROPIC_MODEL` 只决定主模型；该字段由后台整体管理；T3 会在下次 provider 状态刷新时读取，保存模型配置时后台也会重启 T3；
- **Codex 的自定义模型会出现在 T3 选择器里**：后台写入 `~/.codex/agenthub-models.json` 并设置 `model_catalog_json`，条目由 `codex debug models --bundled` 生成（目录需要完整的 instructions，手写容易缺字段）；
- **DeepSeek (dsh) 的 key 走环境变量**：`AGENT_HUB_DSH_KEY` 经 supervisor 注入 dsh 进程（pi-ai route 的 `apiKeyEnv` 指向它），不落盘；新增、换 key 或取消 dsh 分配时后台会重启 T3（和 Codex key 同逻辑）；
- **Antigravity CLI (agy) 不参与后台第三方模型分配**：T3 0.1.16 内置的 `antigravity` 驱动只支持它自己的登录方式（Google 账号 / Gemini API Key / Vertex AI），不支持自定义 baseUrl 或 `customModelsConfig`；请在 T3 的 Settings → Providers → Antigravity 中配置，模型与思考等级来自对应账号/端点。独立 CLI 的 `~/.gemini/antigravity-cli/settings.json` 由 `CONFIG_DIR/gemini` 持久化，但 T3 会话使用自己的 profile，不会复制该文件；
- 删除某个 agent 的分配后，后台会移除自己写入的 provider 配置。

#### ZCode（zcode-agent）的特殊性

容器里的 ZCode 不是官方 ZCode 桌面版，而是 npm 包 [`zcode-agent`](https://www.npmjs.com/package/zcode-agent)：它内含从 [zai-org/ZCode](https://github.com/zai-org/ZCode)（Apache-2.0）源码构建的 headless 引擎，`zcode-agent acp` 暴露标准 ACP 接口。要点：

- **可以接任意 Anthropic Messages 兼容网关，并把后台模型注册成 ZCode 自己的模型**：zcode-agent 每次运行会把 `~/.zcode` 复制进隔离 HOME，并把 provider 规则裁剪到只剩 `zai-api`，但会保留该规则的 `api.baseUrl`。后台分配 ZCode 时写入 `~/.zcode/v2/provider_config.json`（`api.type=anthropic-messages` + 配置的 baseUrl）和 `~/.zcode-agent/credentials.json`；如果网关只支持 OpenAI 协议会打警告。
- **后台模型 id 原样出现在 T3 里，不做映射**：后台把每个模型的 id 写进 zai-api 规则的 `personalModelIds`，并生成对应的 `modelConfigRules.providerModelRules`（上下文窗口、视觉、思考等级、max output）。`scripts/zcode-model-patch.cjs` 在 zcode-agent 主进程启动时扩展它写死的 ACP 模型白名单，`scripts/zcode-acp-shim.cjs` 用 `node --require` 启动 `zcode-agent-acp`；DeepSeek / MiMo / GLM 等模型都可以直接选。**模型必须支持工具调用（tool calls）**，否则 ZCode 会报 `invalid_model_request`（例如 `agnes-3.0-flash`）。
- **回退**：如果 zcode-agent 升级后内部模块结构变化，补丁会返回 false，shim 自动退回旧映射模式，只显示能映射到 GLM-5.4 / GLM-5.3 / GLM-5.3-Flash 的模型；也可以设 `ZCODE_NATIVE_MODELS=0` 强制回退。
- **在 T3 里接入**：后台在分配 ZCode 时会自动把 Local ACP provider 写进 `~/.t3/userdata/settings.json`（instance id `agentHubZcode`，可执行文件 `/root/.local/bin/zcode-acp-shim.cjs`（`entrypoint.sh` 生成的 wrapper，转调 `/opt/agent-hub/bin/zcode-acp-shim.cjs`））。旧版 hub 写的 `zcode-agent-acp` provider 会自动原地升级；用户手工添加的同类 provider 不重复创建。T3 内置驱动不含 ZCode，ACP 是唯一接入路径；T3 的 ACP Registry 里也没有 ZCode 条目。
- 运行配置 / MCP / 技能与官方 ZCode 同构：MCP 在 `~/.zcode/cli/config.json` 的 `mcp.servers`（后台的 CDP 卡片会写入）；`zcode-agent run/task` 默认继承这里的 MCP。ACP 会话的 MCP 由 T3 通过协议传入。
- 技能目录是 `~/.zcode/skills`（ZCode 专有）加共享技能的符号链接（entrypoint 启动时链接，快照会跟随链接复制目标内容）。
- 引擎要求 Node ≥ 22.13（镜像 node:24 满足），不支持 Windows；容器是 Linux，没有影响。
- `zcode-agent` 未经 Z.ai 官方维护；升级通过后台 agent 列表的更新按钮（npm 装进 `/opt/agents` 持久卷）。

#### DeepSeek (dsh) 的特殊性

容器里的 DeepSeek 是官方的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（npm 包 [`@deepseek-ai/dsh`](https://www.npmjs.com/package/@deepseek-ai/dsh)），`dsh --profile acp` 暴露标准 ACP 接口。要点：

- **两条模型路径**：官方 DeepSeek API 是默认 provider，key 放 `DEEPSEEK_API_KEY` 环境变量（api-key provider 默认读取），模型列表自动从 DeepSeek API 拉取；第三方网关走 `llm-pi-ai` provider route，后台分配配置时写入 `~/.dsh/profiles/acp/cordis.patch.yml`（baseUrl / 协议 / 模型 / 思考等级），key 经 `AGENT_HUB_DSH_KEY` 环境变量注入（不落盘）。补丁必须 **patch 已存在的 `id: llm-pi-ai` 条目**，不能 insert 第二个 `@deepseek-ai/dsh-llm-pi-ai` 插件实例（会报 provider 重复注册，agenthub 模型不生效）；后台还会把 `acp` 和 `agent-default-model` 的默认模型指到 agenthub 的 `defaultModel`，避免新会话默认使用没有 key 的官方 API。后台会合并用户在同一个文件里写的普通对象 provider 配置，遇到 `!!js` 表达式则跳过并提示。
- **在 T3 里接入**：后台在分配 dsh 时会自动把 Local ACP provider 写进 `~/.t3/userdata/settings.json`（instance id `agentHubDsh`，命令 `/root/.local/bin/dsh`，参数 `--profile acp`；该 wrapper 由 `entrypoint.sh` 生成，转调 `scripts/dsh-acp-shim.cjs` 把 dsh ACP initialize 写死的版本 `0.0.1` 改成已安装包的真实版本，如 `0.3.0-rc.1`），保存后 T3 刷新即可看到 “DeepSeek Harness (dsh)”，模型列表里同时包含官方 endpoint 和 `agenthub` 网关的模型。也可以手动在 Settings → Providers → Show more → **Local ACP command** 添加；后台检测到同命令的本地 ACP provider 时不会重复创建。T3 的官方文档即以 dsh 为例；T3 源码对 `dsh` 的 ACP 探测有专门的历史隔离处理。
- **MCP**：dsh 没有 JSON 形式的 MCP 配置，用的是 cordis patch（YAML）里 `dsh-mcp-client` 的 insert 行。后台 CDP 卡片写入 `serverName: agenthub-cdp` 的 stdio 行；该文件由后台和用户共同管理，后台只动自己固定 id 的行。
- **技能**：dsh 原生读取 `~/.agents/skills`（共享技能目录）和项目里的 `.agents/skills`，无需同步；专有技能可放 `$DSH_HOME` 下的自定义 root（需要改 patch 配置，一般用共享目录即可）。
- **遥测**：dsh 的 OTel session 上传默认 `FEEDBACK_ONLY`（提交反馈时把会话上下文发给 DeepSeek 的收集器），加固脚本已设 `DSH_TELEMETRY_MODE=DISABLED` 关闭；官方 API 请求附带的 session-log 是独立通道（不影响第三方网关），如需关闭在 patch 里 disable `session-log-deepseek`。
- 引擎要求 Node ≥ 24.9（镜像 node:24 满足）；当前 npm 版本为 0.2.x RC，升级走后台 agent 列表的更新按钮。

#### Antigravity CLI（agy）的特殊性

容器里的 Antigravity 是 Google 官方 [Antigravity CLI](https://antigravity.google/product/antigravity-cli/)（命令 `agy`，非 npm 包）。T3 Code 0.1.16 内置 `antigravity` 驱动，不需要 Local ACP wrapper：

- **安装与更新**：镜像构建时（`ARG INSTALL_ANTIGRAVITY`，默认开启）通过官方 `install.sh` 把 `agy` 装到 `/usr/local/bin/agy`，避免被已有 `agent_npm` 卷遮住。后台“Agent / 工具”的更新按钮从官方 release manifest（`linux_amd64` / `linux_arm64`，musl 自动识别）下载最新 tarball，校验 sha512、解压并校验版本后原子替换 `/root/.local/bin/agy`（`agent_local` 卷，PATH 中优先于镜像版本）；之后重建容器仍保留更新。compose 设置 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 关闭后台自更新，升级统一走后台按钮（T3 对 PATH 上的独立 `agy` 只做探测，不会替换它；需要更新时用后台按钮或官方安装器）。
- **在 T3 里接入**：`agy` 在 PATH 上时，后台启动或保存模型配置会自动检查 `~/.t3/userdata/settings.json` 的 `providerInstances`：没有任何 `driver: "antigravity"` 实例时创建默认实例 `antigravity`（`enabled: true`、`config.authMethod: "oauth-personal"`）；已有实例（用户在 T3 改过的登录方式、binaryPath、多账号等）一律不动，`antigravity` 这个 id 被其他 provider 占用时只告警。随后在 T3 Settings → Providers → Antigravity 选择登录方式：Google 账号（`oauth-personal` / `oauth-business`）、Gemini API Key（`gemini-api-key`）或 Google Cloud Agent Platform / Vertex AI（`agent-platform`）。账号登录或 API Key 由 T3 自己管理，不写进后台配置；T3 每次启动 `agy acp --gemini-dir <profile> --app-data-dir antigravity-acp` 并把全局的 MCP、规则、技能链接进自己的 profile。T3 要求 Antigravity CLI ≥ 1.5.1。
- **模型**：模型列表和思考等级来自 Antigravity 账号/登录方式，由 `agy acp` 的 `session/new` 返回，不在后台“第三方模型”里配置。T3 的 `antigravity` 驱动不支持自定义 baseUrl / `modelProvider: "gemini"` / `customModelsConfig`，并会剥离环境里的 `GEMINI_API_KEY` / `GOOGLE_*` 后只注入实例配置的 key；需要这些独立 CLI 能力时直接使用 `agy`（配置在 `~/.gemini/antigravity-cli/settings.json`，随 `CONFIG_DIR/gemini` 持久化，ACP 目前也不会在 `session/new` 里暴露 `customModelsConfig` 的自定义模型）。
- **MCP**：全局配置 `~/.gemini/config/mcp_config.json` 的 `mcpServers`，后台 CDP 卡片写入/清理 `agenthub-cdp`（只动自己的条目）；T3 会话启动时会把它链接进 profile。
- **技能**：专有技能放 `CONFIG_DIR/gemini/config/skills`（容器内 `~/.gemini/config/skills`）；共享技能 `/root/.agents/skills` 由后台在启动/保存模型配置时登记到 `~/.gemini/config/skills.json` 的 `entries`（绝对路径，保留用户已有 `entries` / `inherits`），T3 的 antigravity 驱动会链接该 manifest。修改后需新开会话生效。项目内 `.agents/skills`、`.gemini/skills` 由 agy 原生读取。

### 5. Multica

镜像构建时安装 CLI 到 `/opt/agents/bin`。管理后台把配置保存在 `CONFIG_DIR/admin/settings.json`（0600，默认 `./config/admin/settings.json`），登录态在 `CONFIG_DIR/multica`。

容器启动时如果存在 `server_url`，会自动执行：

```bash
multica config set server_url ...
multica config set app_url ...
multica auth status   # 已登录则跳过
multica login --token=...
multica daemon start --foreground
```

工作目录通过 `MULTICA_WORKSPACES_ROOT=/workspace/.multica-workspaces` 放在持久化的 workspace 目录里。`MULTICA_DAEMON_AUTO_UPDATE=0` 避免 daemon 自行升级造成行为漂移。

### 6. 临时文件、缓存与 Skills

容易撑大容器可写层的目录都落到了宿主机（下表按默认 `WORKSPACE_DIR=./workspace`、`CONFIG_DIR=./config`；改过变量后前缀相应替换）：

| 容器路径 | 宿主机路径 | 用途 |
|---|---|---|
| `/tmp` | `WORKSPACE_DIR/.tmp` | agent 临时文件 |
| `/var/tmp` | `WORKSPACE_DIR/.tmp/var-tmp` | 长周期临时文件 |
| `/root/.cache` | `CONFIG_DIR/cache` | pip / uv / playwright / go-build 等缓存 |
| `/root/.npm` | `CONFIG_DIR/npm` | npm 缓存 |
| `/root/.local` | 命名卷 `agent_local` | pipx / uv 等 user-level 安装；后台更新后的 Antigravity CLI（`/root/.local/bin/agy`） |

`/tmp` 映射后不会随容器重建自动清空，需要定期处理（只删普通文件，不碰目录和 socket）：

```bash
sudo find "${WORKSPACE_DIR:-./workspace}/.tmp" -type f -mtime +7 -delete
```

技能分两层：**共享技能**所有 agent 都能用，**专有技能**只给某一个 agent。

| 用途 | 宿主机路径（默认） | 容器内位置 | 谁读取 |
|---|---|---|---|
| 共享 | `WORKSPACE_DIR/.agents/skills/<name>/SKILL.md` | `/root/.agents/skills` | 全部 agent |
| Claude 专有 | `CONFIG_DIR/claude/skills/<name>/SKILL.md` | `/root/.claude-local-skills` → 符号链接进 `/root/.claude/skills` | Claude |
| Codex 专有 | `CONFIG_DIR/codex/skills/<name>/SKILL.md` | `/root/.codex/skills` | Codex |
| OpenCode 专有 | `CONFIG_DIR/opencode/skills/<name>/SKILL.md` | `/root/.config/opencode/skills` | OpenCode |
| Pi 专有 | `CONFIG_DIR/pi/agent/skills/<name>/SKILL.md` | `/root/.pi/agent/skills` | Pi |
| ZCode 专有 | `CONFIG_DIR/zcode/skills/<name>/SKILL.md` | `/root/.zcode-local-skills` → 符号链接进 `/root/.zcode/skills` | ZCode |
| Antigravity 专有 | `CONFIG_DIR/gemini/config/skills/<name>/SKILL.md` | `/root/.gemini/config/skills` | Antigravity |

- Codex / OpenCode / Pi 原生同时读取 `~/.agents/skills` 和自己的用户技能目录，所以共享 + 专有直接生效；
- DeepSeek (dsh) 原生读取 `~/.agents/skills`（共享目录）和项目里的 `.agents/skills`，共享技能自动生效；
- Claude 只读 `~/.claude/skills`，`entrypoint.sh` 会把 `CONFIG_DIR/claude/skills` 和共享目录用**符号链接**合并到 `/root/.claude/skills`（tmpfs 视图，Claude 官方支持技能目录内的符号链接）。同名时 Claude 专有版本优先；
- ZCode（zcode-agent）的技能目录是 `~/.zcode/skills`（tmpfs 视图），`entrypoint.sh` 把专有技能和共享技能用符号链接合并（同名时专有优先）；它的隔离运行会跟随链接复制技能内容；
- Antigravity 原生读取 `~/.gemini/config/skills`（专有）和 `~/.gemini/config/skills.json` 中登记的目录；后台启动/保存模型配置时会把共享目录 `/root/.agents/skills` 以绝对路径补进 `entries`（不动用户已有条目），T3 的 antigravity 驱动会把这个 manifest 链接进每个 provider profile；
- 新增/删除技能后，符号链接会在 30 秒内同步，但 agent 要**新开会话**才会重新扫描技能；Antigravity 的 manifest 由后台启动/保存模型配置时同步，改完技能同样需要新开会话（如刚改 manifest 后未生效可重启 T3）；
- 不要把专有技能放进共享目录，也不要把共享技能复制进专有目录。

技能使用通用的 Agent Skills 格式：

```markdown
---
name: pdf-tools
description: Extract text and tables from PDF files. Use when reading, converting, or inspecting PDFs.
---

具体操作步骤……
```

同名技能的处理：Claude 专有优先于共享；OpenCode 按优先级覆盖；Pi 保留先发现的。建议目录名和 frontmatter 的 `name` 保持一致。如果 `WORKSPACE_DIR` 本身是 git 仓库，建议把 `.agents/`、`.tmp/` 加进它的 `.gitignore`。

### 7. 浏览器 / CDP

管理后台新增“浏览器 / CDP”卡片：把同一个 Chrome CDP 地址（默认取 `.env` 的 `CDP_URL`，未设置时为 `http://127.0.0.1:16002`）写入所有 agent 的 MCP 配置，使用的是 `chrome-devtools-mcp`。容器是 `network_mode: host`，容器里的 `127.0.0.1:16002` 就是宿主机（或其他 host-network 容器）的 CDP 端口。`CDP_URL` 只作为首次启动的默认值；在后台保存过设置后，以 `CONFIG_DIR/admin/settings.json` 里的 `browser.cdpUrl` 为准。

| Agent | 写入位置 | 形式 |
|---|---|---|
| Claude Code | `~/.claude/.claude.json` | 顶层 `mcpServers.agenthub-cdp` |
| Codex | `~/.codex/config.toml` | `[mcp_servers.agenthub-cdp]` |
| OpenCode | `~/.config/opencode/opencode.json` | `mcp.servers.agenthub-cdp` |
| Pi | `~/.pi/agent/mcp.json` | `mcpServers.agenthub-cdp` |
| ZCode | `~/.zcode/cli/config.json` | `mcp.servers.agenthub-cdp` |
| DeepSeek (dsh) | `~/.dsh/profiles/acp/cordis.patch.yml` | `dsh-mcp-client` insert 行（stdio，`serverName: agenthub-cdp`） |
| Antigravity | `~/.gemini/config/mcp_config.json` | `mcpServers.agenthub-cdp` |

统一使用的命令等价于：

```bash
chrome-devtools-mcp --browser-url=http://127.0.0.1:16002
```

注意：

- 首次打开后台时默认启用；不需要就把“启用并写入所有 agent”取消再保存，后台会移除自己写入的 `agenthub-cdp` 条目，不会动其他 MCP。
- `chrome-devtools-mcp` 随镜像装在 `/usr/local`，老 `agent_npm` 卷里没有它也能直接用；在后台点“安装/更新 MCP”会装进持久卷 `/opt/agents`，之后优先使用卷里的版本（`down -v` 后回落到镜像版本）。
- 保存后对**新会话**生效。T3 里已经打开的线程可能缓存了 MCP 列表，必要时重启 T3 或开新线程。
- 多个 agent 同时操作同一个浏览器会互相抢 tab；并发跑浏览器任务时建议让它们开独立 tab，或错开执行。
- CDP 端口等同于浏览器控制权（包括已登录站点），只监听 `127.0.0.1`，不要暴露到公网。后台本身也不要直接暴露到公网。

T3 自己的预览浏览器：

- T3 的预览浏览器固定使用它自己下载到 `~/.t3/tools/chrome-headless-shell` 的 headless Chrome，通过 `--remote-debugging-pipe` 控制，**不支持改接外部 CDP**（源码里没有这个选项）。所以这里的两件事要分开看：外部 CDP 是给 agent 用的额外工具；T3 预览用的是它自己的浏览器。
- 在 root 容器里，Chrome sandbox 无法启动，compose 已设置 `T3CODE_SERVER_BROWSER_SANDBOX=0`（T3 官方支持的方式），并加了 `shm_size`（默认 `1g`，可用 `.env` 的 `SHM_SIZE` 调大）。
- 镜像已预装 T3 `browser setup` 对应的 Chrome 运行库和字体（`libnss3`、`libgbm1`、`fontconfig`、`fonts-liberation`、`fonts-noto-cjk`、`fonts-noto-color-emoji`）。缺中文字体时中文网页会显示成方块，这是容器字体问题，不是 T3/CDP 配置问题。如果 T3 预览仍报缺库，先看 `CONFIG_DIR/logs/t3.log` 的具体报错；容器内 `t3 browser setup` 只会再检查和安装系统包，不会解决 root sandbox 限制。
- T3 内的 agent 还可以使用 T3 注入的 `preview_*` MCP 工具操作内置浏览器；外部 CDP MCP 是另一套工具，二者可以同时存在。



## 目录

```
.
├── Dockerfile
├── docker-compose.yml
├── .env.example           # 配置模板；init.sh 会复制为 .env
├── .dockerignore
├── .gitignore
├── README.md
├── AGENTS.md              # 接手开发的 agent 必读
├── CLAUDE.md              # 指向 AGENTS.md
├── CHANGELOG.md           # 按时间记录改动和踩坑
├── entrypoint.sh          # 目录准备 + 技能视图 -> exec node server.js
├── init.sh                # 宿主机初始化
├── scripts/
│   ├── harden_t3.sh       # T3 启动前加固
│   ├── zcode-acp-shim.cjs # ZCode ACP 启动器（原生自定义模型 / 回退映射）
│   └── zcode-model-patch.cjs # 运行时扩展 zcode-agent 的模型白名单
├── admin/
│   ├── server.js          # Hono 后台 + 进程 supervisor
│   ├── package.json
│   ├── package-lock.json
│   ├── lib/
│   │   ├── agents.js      # 版本查询 / npm 更新 / Antigravity release 更新
│   │   ├── anthropic-proxy.js # Anthropic 转发（去掉 billing header）
│   │   ├── antigravity.js # Antigravity 共享技能 manifest 同步
│   │   ├── bili.js            # billion-context 压缩代理配置/health/URL 前缀
│   │   ├── browser.js     # CDP 探测 / MCP 配置写入
│   │   ├── models.js      # 各 agent 配置文件生成
│   │   ├── t3-models.js   # Claude 额外模型写入 T3 设置
│   │   ├── t3-providers.js # ZCode / dsh 的 Local ACP provider 与 Antigravity provider 写入 T3 设置
│   │   ├── multica.js     # Multica CLI 封装
│   │   ├── procs.js       # 子进程 + 环形日志
│   │   ├── store.js       # 设置持久化 / token
│   │   └── t3.js          # t3 pair
│   └── public/index.html  # 单页 UI（无构建）
├── config/                # CONFIG_DIR 默认值，运行时生成，已 gitignore
│   ├── claude/
│   │   ├── .claude.json   # Claude 全局状态（CLAUDE_CONFIG_DIR）
│   │   └── skills/        # Claude 专有技能
│   ├── codex/skills/      # Codex 专有技能
│   ├── opencode/skills/   # OpenCode 专有技能
│   ├── pi/agent/skills/   # Pi 专有技能
│   ├── zcode/             # ZCode 运行配置 + 专有技能
│   ├── zcode-agent/       # zcode-agent 凭据 / 会话 / 缓存
│   ├── dsh/               # DeepSeek Harness 的 $DSH_HOME（acp profile / 补丁）
│   ├── gemini/            # Antigravity CLI / ACP 配置 + config/skills 专有技能
│   ├── git/
│   │   └── gitconfig      # git 全局配置（GIT_CONFIG_GLOBAL）
│   ├── cache/             # ~/.cache
│   ├── npm/               # ~/.npm
│   └── ...
└── workspace/             # WORKSPACE_DIR 默认值，agent 工作区
    ├── .agents/skills/    # 全局共享技能
    └── .tmp/              # /tmp、/var/tmp 映射
```

## 安全提示

- 管理后台能执行固定命令、改 agent 配置，等于高权限入口。`ADMIN_TOKEN` 用长随机串，不要直接暴露到公网；建议放在 Tailscale / 反代 + HTTPS 后面。
- `network_mode: host` 下默认 `T3_BIND=0.0.0.0`、`ADMIN_BIND=0.0.0.0`，会监听所有网卡。只想本机访问就把这两个改成 `127.0.0.1`；需要手机局域网配 T3 时，`T3_BIND` 保持 `0.0.0.0`。
- `T3_PORT`、`ADMIN_PORT` 是宿主机实际监听端口，不是容器映射；注意不要和宿主机已有服务冲突。
- CDP 端口（默认 `16002`，由 `CDP_URL` 指定）等于浏览器控制权，能看到/操作已登录的站点。只让它监听 `127.0.0.1`，不要暴露到局域网或公网。
- 镜像内 `/etc/gitconfig` 设置了 `safe.directory = *`，让容器内 root 能操作 bind mount 的宿主仓库。这是单用户容器的便利设置，不要把不受信任的仓库挂进来。
- 后台不使用宿主机的 `docker.sock`，避免把 Docker 控制权交给 agent。
- 容器内是 root + `IS_SANDBOX=1`，隔离边界来自容器本身；不要把不可信代码和宿主机敏感目录一起挂进来。

### 隐私与遥测加固

2026-12 对 T3 Code 源码（pingdotgg/t3code）的审查结论与处置（细节见 AGENTS.md 第 9 节）：

- T3 服务端**默认发送产品遥测**（PostHog 风格，发往 `ingest.t3.codes`）与 relay 链路追踪。事件只含聚合维度（模型名、token 计数、平台、项目/线程数量等），**不含 prompt、代码内容、文件路径或 git remote**；安装 ID 是随机 UUID 的哈希。
- T3 会给每个 agent 会话注入 `t3-code` MCP 服务器和一段运行环境/编排指令（ACP agent 的 prompt 还会被 `<t3_code_instructions>` 包裹）。没有身份替换或品牌推广，主要代价是上下文变长；其中浏览器指令、设备指令、反馈指令可通过设置关闭。
- 本仓库默认启用 `scripts/harden_t3.sh`（`entrypoint.sh` 在启动 T3 前执行）：
  1. 写 `/etc/t3code/policy.json`（T3 官方 managed policy）：关闭遥测与自动更新，锁死 agent 反馈（`t3_feedback`）和设备指令；浏览器访问默认不锁，保留 T3 内置预览浏览器的正常使用（需要强制关闭时设 `T3_HARDENING_LOCK_AGENT_BROWSER=1`）；
  2. 设 `DO_NOT_TRACK=1`、`T3CODE_TELEMETRY_ENABLED=false`、`T3CODE_OTEL_SDK_DISABLED=1`（覆盖 relay 追踪）；
  3. 每次启动删除 T3 匿名安装 ID；
  4. 可选 `T3_HARDENING_BLOCK_INGEST=1` 把遥测域名写进 `/etc/hosts` 黑洞。
- 不影响任何 agent 的正常使用；唯一的行为差别是 T3 界面顶部会显示 "Managed by Agent Hub local policy"，且 T3 自动更新关闭（升级仍走 `npm install -g t3@latest`，即后台"更新"按钮）。
- **升级 t3 版本后**如果容器起不来且日志提到 policy，先在 `.env` 设 `T3_HARDENING=0` 启动排查——T3 对 policy 文件是未知键拒绝启动的严格校验，schema 可能随版本变化。


## 常用命令

```bash
# 重建镜像（改了 Dockerfile / admin/package.json 依赖 / 基础镜像时）
docker compose up -d --build

# 改 admin/ scripts/ entrypoint.sh 代码：先 git pull，再重启即可生效
docker compose restart

# 应用新的挂载、端口或 .env 改动（restart 不会重新解析 compose）
docker compose down && docker compose up -d

# 查看日志（路径按默认 CONFIG_DIR=./config）
docker logs -f t3code
tail -f config/logs/t3.log config/logs/multica.log config/logs/admin.log
```
