#!/bin/bash
# 所有前台进程由 Node supervisor 管理；这里只做目录和权限准备。
set -u

echo "=== T3 Code Agent Hub 启动 ==="

mkdir -p \
  /root/.codex /root/.claude /root/.config/opencode /root/.pi/agent \
  /root/.zcode/cli /root/.zcode/v2 /root/.zcode-agent \
  /root/.gemini /root/.gemini/config/skills /root/.gemini/antigravity-cli/skills \
  /root/.t3 /root/.multica /root/.agent-hub \
  /root/.dsh /root/.local/bin /var/log/agent-hub \
  /root/.agents /workspace/.agents/skills \
  /workspace/.tmp /workspace/.tmp/var-tmp \
  /workspace/.multica-workspaces \
  "${DATA_DIR:-/root/.agent-hub}"

# ZCode 的 ACP 启动器：scripts/ 以只读方式挂到 /opt/agent-hub/bin，宿主机文件
# 可能丢失执行位（Windows 检出、跨文件系统拷贝等），T3 的 Local ACP 会因 X_OK
# 校验失败显示 “未找到 / Local ACP executable is not available”。这里在可写的
# PATH 目录放一个稳定可执行的 wrapper，用 node 读取并启动真正的 shim。
ZCODE_ACP_LAUNCHER=/root/.local/bin/zcode-acp-shim.cjs
cat > "$ZCODE_ACP_LAUNCHER" <<'EOF'
#!/bin/sh
exec node /opt/agent-hub/bin/zcode-acp-shim.cjs "$@"
EOF
chmod 755 "$ZCODE_ACP_LAUNCHER" 2>/dev/null || true

# DeepSeek Harness (dsh) 的 ACP 版本修正代理：dsh 的 ACP 层把 agentInfo.version
# 写死成 0.0.1，T3 会一直显示 v0.0.1。wrapper 名为 dsh，保持 T3 对 dsh 的
# probe 历史隔离逻辑（按 basename ^dsh 识别），shim 透传 stdio 并改写版本号。
DSH_ACP_LAUNCHER=/root/.local/bin/dsh
cat > "$DSH_ACP_LAUNCHER" <<'EOF'
#!/bin/sh
exec env AGENT_HUB_DSH_WRAPPER=/root/.local/bin/dsh node /opt/agent-hub/bin/dsh-acp-shim.cjs "$@"
EOF
chmod 755 "$DSH_ACP_LAUNCHER" 2>/dev/null || true

# /tmp 和 /var/tmp 挂在 workspace 下，保持临时目录语义
chmod 1777 /tmp /var/tmp 2>/dev/null || true

# git 全局配置挂的是目录，GIT_CONFIG_GLOBAL 指向其中的文件；
# 文件缺失时 git 仍可运行，但先补一个方便用户直接 git config --global
mkdir -p /root/.config/git
[ -f /root/.config/git/gitconfig ] || : > /root/.config/git/gitconfig 2>/dev/null || true
chmod 600 /root/.config/git/gitconfig 2>/dev/null || true

# CLAUDE_CONFIG_DIR=/root/.claude：全局状态在持久化目录内，避免文件级挂载导致原子写入失败
# 如果是从旧布局升级，容器里可能还残留 /root/.claude.json，复制过来
if [ -s /root/.claude.json ] && [ ! -s /root/.claude/.claude.json ]; then
  cp /root/.claude.json /root/.claude/.claude.json
fi
[ -s /root/.claude/.claude.json ] || printf '{}\n' > /root/.claude/.claude.json
chmod 600 /root/.claude/.claude.json 2>/dev/null || true

# Claude 的用户技能目录：compose 把 /root/.claude/skills 挂成 tmpfs（容器内视图），
# 这里把 Claude 专有技能（/root/.claude-local-skills）和全局共享技能
# （/root/.agents/skills）用符号链接合并进去。Claude 官方支持技能目录内的符号链接，
# 会读取目标目录的 SKILL.md。专有技能先处理，同名时 Claude 专有版本优先。
sync_claude_skills() {
  mkdir -p /root/.claude/skills
  local source entry name
  for source in /root/.claude-local-skills /root/.agents/skills; do
    [ -d "$source" ] || continue
    for entry in "$source"/*; do
      [ -d "$entry" ] || continue
      name=${entry##*/}
      [ -e "/root/.claude/skills/$name" ] && continue
      ln -s "$entry" "/root/.claude/skills/$name" 2>/dev/null || true
    done
  done
  # 源目录里已删除的技能：清掉悬空链接
  for entry in /root/.claude/skills/*; do
    [ -L "$entry" ] || continue
    [ -e "$entry" ] || rm -f "$entry"
  done
}
sync_claude_skills
# 运行期间新增/删除技能时，30 秒内同步到 Claude 的视图；新会话启动时会重新扫描。
( while sleep 30; do sync_claude_skills; done ) &

# ZCode（zcode-agent）：它的技能目录是 ~/.zcode/skills，隔离运行会跟随符号链接
# 复制技能内容。compose 把该路径挂成 tmpfs，这里把 ZCode 专有技能
# （/root/.zcode-local-skills）和共享技能（/root/.agents/skills）用符号链接合并；
# 专有技能先处理，同名时专有版本优先。
sync_zcode_skills() {
  mkdir -p /root/.zcode/skills
  local source entry name
  for source in /root/.zcode-local-skills /root/.agents/skills; do
    [ -d "$source" ] || continue
    for entry in "$source"/*; do
      [ -d "$entry" ] || continue
      name=${entry##*/}
      [ -e "/root/.zcode/skills/$name" ] && continue
      ln -s "$entry" "/root/.zcode/skills/$name" 2>/dev/null || true
    done
  done
  # 源目录里已删除的技能：清掉悬空链接
  for entry in /root/.zcode/skills/*; do
    [ -L "$entry" ] || continue
    [ -e "$entry" ] || rm -f "$entry"
  done
}
sync_zcode_skills
# 运行期间新增/删除技能时，30 秒内同步到 ZCode 的视图；新会话启动时会重新扫描。
( while sleep 30; do sync_zcode_skills; done ) &

# 已有配置目录的权限修正（.ssh 必须是 700）
if [ -d /root/.ssh ]; then
  chmod 700 /root/.ssh 2>/dev/null || true
  find /root/.ssh -maxdepth 1 -type f -exec chmod 600 {} \; 2>/dev/null || true
fi
chmod 700 /root/.agent-hub 2>/dev/null || true

# T3 的配对码、Multica 的登录态都依赖稳定的 HOME；这里固定为 root
export HOME=/root

# T3 启动前加固（关默认遥测、收窄 T3 注入给 agent 的上下文）。
# 脚本内部读 T3_HARDENING 等开关（compose 已传入），并 export
# DO_NOT_TRACK / T3CODE_TELEMETRY_ENABLED / T3CODE_OTEL_SDK_DISABLED，
# 它们会经 supervisor 的 process.env 传给 t3 服务进程。
if [ -f /opt/agent-hub/harden_t3.sh ]; then
  source /opt/agent-hub/harden_t3.sh
fi

exec node /opt/agent-hub/server.js