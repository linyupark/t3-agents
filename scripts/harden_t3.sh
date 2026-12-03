#!/bin/bash
# T3 Code 启动前加固：在 t3 服务起来之前关掉默认开启的数据外传，
# 并收窄 T3 注入给各 agent 的额外上下文。
#
# 背景（2026-12 审查 pingdotgg/t3code @ e0661db 的结论）：
# 1. 遥测默认开启：PostHog 风格批量上报到 https://ingest.t3.codes/batch/，
#    匿名安装 ID 存 ~/.t3/userdata/anonymous-id；另有 T3 Connect relay 的
#    OTLP 链路追踪（发到构建内置的 Axiom 端点）。两个通道都认下面三层开关。
# 2. T3 会给所有 agent 追加 runtime/PR/编排指令，并给每个会话注入自己的
#    t3-code MCP 服务器。浏览器指令、设备指令、反馈指令可经设置关闭；
#    编排指令随 T3 MCP 走（关掉会失去 T3 的委派/PR 功能，这里不关）。
#
# 本脚本做四件事，均不改变 T3 与各 agent 的核心功能：
#   A. 写 /etc/t3code/policy.json（T3 官方 managed policy，进程启动时强制读取）：
#      telemetry=false、updates=off、锁死 agentFeedback/device 两个上下文开关。
#      T3 自带的预览浏览器默认不再锁死（enableAgentBrowserAccess 交给用户在
#      T3 设置里控制）；需要完全关闭 agent 浏览器访问时设
#      T3_HARDENING_LOCK_AGENT_BROWSER=1。organization 必填（T3 规定）。
#      注意：T3 对 policy 的 schema 校验是"未知键拒绝启动"，升级 t3 后若
#      schema 变化导致容器起不来，先把 T3_HARDENING=0 写进 .env 再排查。
#   B. 预置环境变量（entrypoint 已 source 本脚本的同目录 env 文件）：
#      DO_NOT_TRACK=1 / T3CODE_TELEMETRY_ENABLED=false / T3CODE_OTEL_SDK_DISABLED=1。
#   C. 每次启动前删掉 ~/.t3/userdata/anonymous-id，即便遥测意外开启，
#      也无法与历史安装做关联（T3 会在运行时重新生成）。
#   D. 可选网络兜底（T3_HARDENING_BLOCK_INGEST=1 时）：把 ingest.t3.codes
#      写进 /etc/hosts 黑洞。仅作为 policy 失效时的最后防线，默认关闭，
#      因为它会让遥测客户端反复重试（日志噪音）。
#
# 开关（写进 .env）：
#   T3_HARDENING=0                 关闭整个加固（默认 1）
#   T3_HARDENING_BLOCK_INGEST=1    额外启用 /etc/hosts 黑洞（默认 0）
#   T3_HARDENING_POLICY_ORG="..."  policy 里的组织名（默认 "Agent Hub local policy"）
#   T3_HARDENING_LOCK_AGENT_BROWSER=1  锁死 enableAgentBrowserAccess=false（默认 0）

set -u

HARDENING="${T3_HARDENING:-1}"
if [ "$HARDENING" != "1" ]; then
  echo "[harden] T3_HARDENING=0，跳过加固"
  return 0 2>/dev/null || exit 0
fi

echo "[harden] 应用 T3 Code 加固配置"

# ---------- A. managed policy ----------
# schema 依据 t3code 源码 packages/contracts/src/managedPolicy.ts（schemaVersion 必须
# 是字面量 1；organization 必填；未知键会导致 T3 拒绝启动——升级后要重新核对）。
# settings 的键必须是 ServerSettings 的顶层字段（apps/server/src/policy/managedSettings.ts
# 逐键校验，未知键同样拒绝启动）。value/locked 是 ManagedPolicySetting 的固定结构。
POLICY_DIR=/etc/t3code
POLICY_FILE="$POLICY_DIR/policy.json"
POLICY_ORG="${T3_HARDENING_POLICY_ORG:-Agent Hub local policy}"
# T3 的内置预览浏览器受 enableAgentBrowserAccess 控制。默认不写这个键，让用户
# 在 T3 设置里自行开关；只有显式设 T3_HARDENING_LOCK_AGENT_BROWSER=1 才锁死为关。
BROWSER_SETTING=""
if [ "${T3_HARDENING_LOCK_AGENT_BROWSER:-0}" = "1" ]; then
  BROWSER_SETTING='"enableAgentBrowserAccess": { "value": false, "locked": true },'
fi

mkdir -p "$POLICY_DIR"
cat > "$POLICY_FILE" <<EOF
{
  "schemaVersion": 1,
  "organization": "${POLICY_ORG}",
  "settings": {
    "agentFeedback": { "value": { "mode": "off" }, "locked": true },
${BROWSER_SETTING}
    "enableAgentDeviceAccess": { "value": false, "locked": true }
  },
  "limits": {
    "telemetry": false,
    "updates": { "mode": "off" }
  }
}
EOF
echo "[harden] managed policy -> $POLICY_FILE（遥测/更新关闭；agent 反馈、设备指令锁死为关；浏览器访问由 T3 设置控制）"

# ---------- B. 环境变量（双保险：policy 之外再兜一层，也覆盖 relay tracing）----------
export DO_NOT_TRACK=1
export T3CODE_TELEMETRY_ENABLED=false
export T3CODE_OTEL_SDK_DISABLED=1
# dsh（DeepSeek Harness）的 OTel session 上传：官方默认 FEEDBACK_ONLY（提交反馈时
# 才带上会话上下文，端点 dsh-otel-collector.deepseeksvc.com）；DISABLED 完全关闭。
# 变量经 supervisor 传给所有 agent 子进程，dsh 读到即生效。
export DSH_TELEMETRY_MODE=DISABLED
echo "[harden] 环境变量：DO_NOT_TRACK=1 T3CODE_TELEMETRY_ENABLED=false T3CODE_OTEL_SDK_DISABLED=1 DSH_TELEMETRY_MODE=DISABLED"

# ---------- C. 清理匿名安装 ID ----------
# T3 每次(重新)启动时如果发现文件缺失会生成新 UUID；启动前删掉可断开
# 与历史事件的关联。文件在 T3CODE_HOME（默认 ~/.t3）的 userdata 下。
T3_HOME_RESOLVED="${T3CODE_HOME:-/root/.t3}"
if [ -f "$T3_HOME_RESOLVED/userdata/anonymous-id" ]; then
  rm -f "$T3_HOME_RESOLVED/userdata/anonymous-id"
  echo "[harden] 已删除 $T3_HOME_RESOLVED/userdata/anonymous-id"
fi

# ---------- D. 可选：黑洞遥测域名 ----------
if [ "${T3_HARDENING_BLOCK_INGEST:-0}" = "1" ]; then
  if ! grep -q "ingest.t3.codes" /etc/hosts 2>/dev/null; then
    echo "0.0.0.0 ingest.t3.codes" >> /etc/hosts
    echo "[harden] /etc/hosts 已黑洞 ingest.t3.codes（T3_HARDENING_BLOCK_INGEST=1）"
  fi
fi

echo "[harden] 完成"
