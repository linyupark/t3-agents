FROM node:24-bookworm-slim

# 系统依赖
# libatomic1: T3 Code 在 Linux 上的硬依赖
# ripgrep: Codex/OpenCode 搜索工具
# openssh-client: T3 Code SSH 远程环境连接
# Chrome 运行库 + 字体：T3 内置 headless Chrome 预览所需（对应 t3 browser setup）
RUN apt-get update && apt-get install -y --no-install-recommends \
    git ripgrep curl ca-certificates libatomic1 openssh-client jq procps \
    gzip tar xz-utils unzip \
    libnss3 libglib2.0-0 libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 \
    libdbus-1-3 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 \
    libxfixes3 libxrandr2 libxkbcommon0 libgbm1 libasound2 libexpat1 \
    fontconfig fonts-liberation fonts-dejavu-core fonts-noto-cjk fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*

# workspace 是 bind mount，宿主 uid 与容器 root 不一致时 git 会报 dubious ownership；
# 这是单用户容器，直接在所有仓库上放行。
RUN printf '[safe]\n\tdirectory = *\n' > /etc/gitconfig

ARG INSTALL_T3=true
ARG INSTALL_CLAUDE=true
ARG INSTALL_CODEX=true
ARG INSTALL_OPENCODE=true
ARG INSTALL_PI=true
ARG INSTALL_ZCODE=true
ARG INSTALL_DSH=true
ARG INSTALL_ANTIGRAVITY=true
ARG INSTALL_MULTICA=true
ARG INSTALL_CDP_MCP=true
ARG INSTALL_BILI=true

# 所有 npm 全局包安装到 /opt/agents（compose 里挂载为持久卷）
ENV PATH=/opt/agents/bin:/root/.local/bin:$PATH \
    IS_SANDBOX=1 \
    CLAUDE_CONFIG_DIR=/root/.claude \
    GIT_CONFIG_GLOBAL=/root/.config/git/gitconfig \
    DATA_DIR=/root/.agent-hub \
    LOG_DIR=/var/log/agent-hub

RUN mkdir -p /opt/agents /root/.local/bin /var/log/agent-hub /workspace

# ===== 控制面 =====
RUN if [ "$INSTALL_T3" = "true" ]; then npm install -g --prefix /opt/agents --no-fund --no-audit t3; fi

# ===== Agent CLI =====
RUN if [ "$INSTALL_CLAUDE" = "true" ]; then npm install -g --prefix /opt/agents --no-fund --no-audit @anthropic-ai/claude-code; fi
RUN if [ "$INSTALL_CODEX" = "true" ]; then npm install -g --prefix /opt/agents --no-fund --no-audit @openai/codex; fi
RUN if [ "$INSTALL_OPENCODE" = "true" ]; then npm install -g --prefix /opt/agents --no-fund --no-audit @opencode/cli; fi
RUN if [ "$INSTALL_PI" = "true" ]; then npm install -g --prefix /opt/agents --no-fund --no-audit --ignore-scripts @earendil-works/pi-coding-agent; fi

# ZCode（zcode-agent）：内含 zai-org/ZCode 源码构建的 headless 引擎，
# 引擎要求 Node >= 22.13（镜像 node:24 满足）；仅支持 Linux/macOS
RUN if [ "$INSTALL_ZCODE" = "true" ]; then npm install -g --prefix /opt/agents --no-fund --no-audit zcode-agent; fi

# DeepSeek Harness（dsh）：DeepSeek 官方 agent harness，`dsh --profile acp` 暴露
# ACP 接口；要求 Node >= 24.9（镜像 node:24 满足）。
RUN if [ "$INSTALL_DSH" = "true" ]; then npm install -g --prefix /opt/agents --no-fund --no-audit @deepseek-ai/dsh; fi

# Antigravity CLI（agy）：Google 官方 agent CLI（非 npm 包），T3 0.1.16 有内置
# antigravity 驱动。装到镜像的 /usr/local/bin，避免被已有 agent_npm 卷遮住；
# 后台更新会装到持久卷 /root/.local/bin/agy（PATH 中优先）。
RUN if [ "$INSTALL_ANTIGRAVITY" = "true" ]; then \
      curl -fsSL https://antigravity.google/cli/install.sh -o /tmp/agy-install.sh \
      && mkdir -p /tmp/agy-home \
      && HOME=/tmp/agy-home bash /tmp/agy-install.sh -d /tmp/agy-install \
      && install -m 755 /tmp/agy-install/agy /usr/local/bin/agy \
      && rm -rf /tmp/agy-install.sh /tmp/agy-install /tmp/agy-home; fi

# billion-context（bili）：上下文压缩代理。supervisor 托管 `bili start` 常驻进程，
# 后台按设置把各 agent 的模型端点改写成 /bili/ 前缀 URL 走压缩。
RUN if [ "$INSTALL_BILI" = "true" ]; then npm install -g --prefix /opt/agents --no-fund --no-audit billion-context; fi

# Chrome DevTools MCP：连接外部 Chrome CDP，供各 agent 统一使用
# 装到镜像自带的 /usr/local，避免老 agent_npm 卷里没有它；后台更新时会装进持久卷并优先使用
RUN if [ "$INSTALL_CDP_MCP" = "true" ]; then npm install -g --no-fund --no-audit chrome-devtools-mcp; fi

# Multica CLI（只装 CLI，不装 self-host 服务端）
RUN if [ "$INSTALL_MULTICA" = "true" ]; then \
      curl -fsSL https://raw.githubusercontent.com/multica-ai/multica/main/scripts/install.sh \
      | MULTICA_BIN_DIR=/opt/agents/bin bash; fi

# ===== 管理后台 =====
WORKDIR /opt/agent-hub
COPY admin/package.json admin/package-lock.json ./
RUN npm ci --omit=dev --no-fund --no-audit
COPY admin/server.js ./server.js
COPY admin/lib ./lib
COPY admin/public ./public

COPY entrypoint.sh /entrypoint.sh
# T3 启动前加固脚本（关遥测、收窄 agent 上下文注入），由 entrypoint.sh 调用
COPY scripts/harden_t3.sh /opt/agent-hub/harden_t3.sh
# ZCode ACP 代理：给 zcode-agent 注册后台配置的自定义模型（含回退映射）
# 注意：/opt/agent-hub/package.json 是 "type": "module"，所以 shim 必须用
# .cjs 扩展名（CommonJS），否则 Node 会按 ESM 加载并报 require is not defined。
COPY scripts/zcode-acp-shim.cjs /opt/agent-hub/bin/zcode-acp-shim.cjs
COPY scripts/zcode-model-patch.cjs /opt/agent-hub/bin/zcode-model-patch.cjs
RUN chmod 755 /entrypoint.sh /opt/agent-hub/harden_t3.sh /opt/agent-hub/bin/zcode-acp-shim.cjs \
    && chmod 644 /opt/agent-hub/bin/zcode-model-patch.cjs

WORKDIR /workspace

# 仅作默认端口说明；实际端口由 .env 的 T3_PORT / ADMIN_PORT 决定，host 网络下 EXPOSE 不生效
EXPOSE 3773 3774

ENTRYPOINT ["/entrypoint.sh"]
