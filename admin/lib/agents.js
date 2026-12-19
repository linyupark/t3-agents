import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const PREFIX = process.env.NPM_CONFIG_PREFIX || '/opt/agents';
const REGISTRY = process.env.NPM_REGISTRY || '';
const LATEST_TTL = 10 * 60 * 1000;
// Antigravity CLI（agy）不是 npm 包：官方通过 release manifest 分发扁平二进制，
// 安装器默认装到 ~/.local/bin/agy。hub 的更新按钮直接按 manifest 下载、校验
// sha512、解压并原子替换到 /root/.local/bin/agy（持久卷 agent_local，且在
// PATH 中优先于镜像里的 /usr/local/bin/agy）。
const ANTIGRAVITY_MANIFEST_BASE = (
  process.env.AGENT_HUB_ANTIGRAVITY_MANIFEST_BASE ||
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests'
).replace(/\/+$/, '');
const ANTIGRAVITY_BIN_DIR =
  process.env.AGENT_HUB_ANTIGRAVITY_BIN_DIR || path.join(os.homedir(), '.local', 'bin');
const ANTIGRAVITY_CACHE_KEY = 'antigravity:manifest';

export const AGENTS = [
  { key: 't3', name: 'T3 Code', pkg: 't3', bin: 't3', npm: true, restartAfterUpdate: true },
  { key: 'claude', name: 'Claude Code', pkg: '@anthropic-ai/claude-code', bin: 'claude', npm: true },
  { key: 'codex', name: 'Codex CLI', pkg: '@openai/codex', bin: 'codex', npm: true },
  { key: 'opencode', name: 'OpenCode', pkg: '@opencode/cli', bin: 'opencode', npm: true },
  {
    key: 'pi',
    name: 'Pi',
    pkg: '@earendil-works/pi-coding-agent',
    bin: 'pi',
    npm: true,
    npmArgs: ['--ignore-scripts'],
  },
  {
    // zcode-agent 内含从 zai-org/ZCode 源码构建的 headless 引擎，
    // 通过 `zcode-agent acp` 暴露标准 ACP 接口（T3 以 Local ACP command 接入）。
    // 模型固定为 Z.ai 的 GLM 系列，API Key 写 ~/.zcode-agent/credentials.json。
    key: 'zcode',
    name: 'ZCode (zcode-agent)',
    pkg: 'zcode-agent',
    bin: 'zcode-agent',
    npm: true,
  },
  {
    // DeepSeek Harness（dsh）：DeepSeek 官方的 agent harness，`dsh --profile acp`
    // 暴露标准 ACP 接口（T3 以 Local ACP command 接入，T3 官方文档即以 dsh 为例）。
    // 要求 Node >= 24.9。官方 API 用 DEEPSEEK_API_KEY；模型列表自动从 DeepSeek API 拉取。
    key: 'dsh',
    name: 'DeepSeek (dsh)',
    pkg: '@deepseek-ai/dsh',
    bin: 'dsh',
    npm: true,
  },
  {
    // Antigravity CLI（agy）：Google 的 agent CLI，T3 0.1.16 有内置 antigravity
    // 驱动。非 npm 包，镜像里从官方 release 安装，更新按钮按官方 manifest 升级。
    key: 'antigravity',
    name: 'Antigravity CLI',
    pkg: null,
    bin: 'agy',
    npm: false,
    release: 'antigravity',
  },
  {
    key: 'cdp',
    name: 'Chrome DevTools MCP',
    pkg: 'chrome-devtools-mcp',
    bin: 'chrome-devtools-mcp',
    npm: true,
  },
  {
    // billion-context（bili）上下文压缩代理；后台“Agent / 工具”里可一键升级。
    key: 'bili',
    name: 'billion-context (bili)',
    pkg: 'billion-context',
    bin: 'bili',
    npm: true,
  },
];

const latestCache = new Map();
let updateLock = Promise.resolve();

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        timeout: opts.timeout ?? 20000,
        maxBuffer: 10 * 1024 * 1024,
        env: { ...process.env, ...(opts.env || {}) },
      },
      (err, stdout, stderr) => {
        resolve({
          code: typeof err?.code === 'number' ? err.code : err ? 1 : 0,
          killed: Boolean(err?.killed),
          stdout: stdout || '',
          stderr: stderr || '',
          error: err ? err.message : '',
        });
      },
    );
  });
}

function parseVersion(text) {
  const match = String(text).match(/\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/);
  return match ? match[1] : null;
}

// agy 的版本号有时带 `agy_acp_server_` 或 `v` 前缀（T3 也兼容这些格式），
// 现有 parseVersion 的 \b 在 `_1.6.1` 处不成立，所以单独解析。
function parseAntigravityVersion(text) {
  const match = String(text).match(/(?:^|[^\d.])(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/);
  return match ? match[1] : null;
}

function npmArgs(args) {
  const out = [...args];
  if (REGISTRY) out.push('--registry', REGISTRY);
  return out;
}

async function npmInstalledVersion(pkg) {
  const result = await run(
    'npm',
    npmArgs(['ls', '-g', '--prefix', PREFIX, '--json', pkg]),
    { timeout: 20000 },
  );
  try {
    const doc = JSON.parse(result.stdout || '{}');
    return doc.dependencies?.[pkg]?.version ?? null;
  } catch {
    return null;
  }
}

async function binaryVersion(bin, parser = parseVersion) {
  const result = await run(bin, ['--version'], { timeout: 10000 });
  return parser(`${result.stdout}\n${result.stderr}`);
}

function antigravityManifestTarget() {
  if (process.platform !== 'linux') return null;
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : null;
  if (!arch) return null;
  const musl =
    fs.existsSync('/lib/libc.musl-x86_64.so.1') || fs.existsSync('/lib/libc.musl-aarch64.so.1');
  return `linux_${arch}${musl ? '_musl' : ''}`;
}

function antigravityBinaryPath() {
  const local = path.join(ANTIGRAVITY_BIN_DIR, 'agy');
  try {
    fs.accessSync(local, fs.constants.X_OK);
    return local;
  } catch {
    return 'agy';
  }
}

async function fetchAntigravityManifest(fresh = false) {
  const cached = latestCache.get(ANTIGRAVITY_CACHE_KEY);
  if (!fresh && cached && Date.now() - cached.at < LATEST_TTL) return cached.manifest ?? null;

  try {
    const target = antigravityManifestTarget();
    if (!target) {
      throw new Error('当前平台不支持 Antigravity CLI 自动更新（仅支持 Linux x64/arm64）');
    }
    const url = `${ANTIGRAVITY_MANIFEST_BASE}/${target}.json`;
    let response;
    try {
      response = await fetch(url, {
        headers: { accept: 'application/json', 'user-agent': 't3-agents-agent-hub' },
        signal: AbortSignal.timeout(25000),
      });
    } catch (err) {
      const reason = err?.name === 'TimeoutError' ? '请求超时' : err?.message || String(err);
      throw new Error(`获取 Antigravity release manifest 失败（${url}）：${reason}`);
    }
    if (!response.ok) {
      throw new Error(`获取 Antigravity release manifest 失败（${url}）：HTTP ${response.status}`);
    }
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error('Antigravity release manifest 不是合法 JSON');
    }
    const version = parseAntigravityVersion(data?.version ?? '');
    let downloadUrl;
    try {
      downloadUrl = new URL(String(data?.url ?? ''));
    } catch {
      downloadUrl = null;
    }
    const sha512 = String(data?.sha512 ?? '').trim();
    if (
      !version ||
      !downloadUrl ||
      !['http:', 'https:'].includes(downloadUrl.protocol) ||
      !/^[0-9a-f]{128}$/i.test(sha512)
    ) {
      throw new Error('Antigravity release manifest 缺少有效的 version/url/sha512');
    }
    const manifest = {
      version,
      url: downloadUrl.toString(),
      sha512: sha512.toLowerCase(),
    };
    latestCache.set(ANTIGRAVITY_CACHE_KEY, { version, at: Date.now(), manifest });
    return manifest;
  } catch (err) {
    if (!fresh) {
      latestCache.set(ANTIGRAVITY_CACHE_KEY, { version: null, at: Date.now(), manifest: null });
      return null;
    }
    throw err;
  }
}

async function latestVersion(pkg) {
  if (!pkg) return null;
  const cached = latestCache.get(pkg);
  if (cached && Date.now() - cached.at < LATEST_TTL) return cached.version;

  const result = await run('npm', npmArgs(['view', pkg, 'version', '--json']), {
    timeout: 25000,
  });
  let version = null;
  try {
    version = JSON.parse(result.stdout.trim() || 'null');
  } catch {
    version = parseVersion(result.stdout);
  }
  if (typeof version !== 'string') version = null;
  latestCache.set(pkg, { version, at: Date.now() });
  return version;
}

async function installedAgentVersion(agent) {
  if (agent.npm) {
    return (await npmInstalledVersion(agent.pkg)) || (await binaryVersion(agent.bin));
  }
  if (agent.release === 'antigravity') {
    return binaryVersion(antigravityBinaryPath(), parseAntigravityVersion);
  }
  return binaryVersion(agent.bin);
}

export async function listAgents() {
  const rows = await Promise.all(
    AGENTS.map(async (agent) => {
      const [installed, latest] = await Promise.all([
        installedAgentVersion(agent),
        agent.release === 'antigravity'
          ? fetchAntigravityManifest().then((manifest) => manifest?.version ?? null)
          : latestVersion(agent.pkg),
      ]);
      return {
        key: agent.key,
        name: agent.name,
        package: agent.pkg || null,
        binary: agent.bin,
        installed: installed || null,
        latest,
        canUpdate: Boolean(agent.pkg || agent.release === 'antigravity'),
      };
    }),
  );
  return rows;
}

function findAgent(key) {
  return AGENTS.find((agent) => agent.key === key) || null;
}

function outputOf(result) {
  return [result.stdout, result.stderr, result.error].filter(Boolean).join('\n').trim();
}

async function updateAntigravity() {
  let workDir = '';
  let staged = '';
  try {
    const manifest = await fetchAntigravityManifest(true);
    const binDir = ANTIGRAVITY_BIN_DIR;
    const target = path.join(binDir, 'agy');
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-antigravity-'));
    const archive = path.join(workDir, 'antigravity.tar.gz');

    let response;
    try {
      response = await fetch(manifest.url, {
        headers: { 'user-agent': 't3-agents-agent-hub' },
        redirect: 'follow',
        signal: AbortSignal.timeout(600000),
      });
    } catch (err) {
      const reason = err?.name === 'TimeoutError' ? '下载超时' : err?.message || String(err);
      throw new Error(`下载 Antigravity CLI 失败：${reason}`);
    }
    if (!response.ok) throw new Error(`下载 Antigravity CLI 失败：HTTP ${response.status}`);
    if (!response.body) throw new Error('下载 Antigravity CLI 失败：响应没有内容');

    const hash = crypto.createHash('sha512');
    const hasher = new Transform({
      transform(chunk, _encoding, callback) {
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body), hasher, fs.createWriteStream(archive));
    const actualSha512 = hash.digest('hex');
    if (actualSha512 !== manifest.sha512) {
      throw new Error('Antigravity CLI 下载文件 sha512 校验失败');
    }

    const extractDir = path.join(workDir, 'extract');
    fs.mkdirSync(extractDir, { recursive: true });
    const extract = await run('tar', ['-xzf', archive, '-C', extractDir, 'antigravity'], {
      timeout: 120000,
    });
    if (extract.code !== 0) {
      throw new Error(`解压 Antigravity CLI 失败：${outputOf(extract) || `tar 退出码 ${extract.code}`}`);
    }
    const extracted = path.join(extractDir, 'antigravity');
    let extractedStat;
    try {
      extractedStat = fs.statSync(extracted);
    } catch {
      extractedStat = null;
    }
    if (!extractedStat?.isFile()) {
      throw new Error('Antigravity CLI 压缩包里没有 antigravity 可执行文件');
    }

    fs.mkdirSync(binDir, { recursive: true });
    staged = path.join(binDir, `.agy.${process.pid}.${Date.now()}.tmp`);
    fs.copyFileSync(extracted, staged);
    fs.chmodSync(staged, 0o755);

    const check = await run(staged, ['--version'], { timeout: 15000 });
    const stagedVersion = parseAntigravityVersion(`${check.stdout}\n${check.stderr}`);
    if (check.code !== 0 || !stagedVersion) {
      throw new Error(`Antigravity CLI 新版本校验失败：${outputOf(check) || `退出码 ${check.code}`}`);
    }
    if (stagedVersion !== manifest.version) {
      throw new Error(
        `Antigravity CLI 版本号不匹配：manifest 为 ${manifest.version}，二进制为 ${stagedVersion}`,
      );
    }

    fs.renameSync(staged, target);
    staged = '';
    latestCache.set(ANTIGRAVITY_CACHE_KEY, { version: manifest.version, at: Date.now(), manifest });
    return { ok: true, output: `Antigravity CLI 已更新到 ${manifest.version}（${target}）` };
  } catch (err) {
    return { ok: false, output: err?.message || String(err) };
  } finally {
    if (staged) {
      try {
        fs.rmSync(staged, { force: true });
      } catch {
        // 忽略清理失败
      }
    }
    if (workDir) {
      try {
        fs.rmSync(workDir, { recursive: true, force: true });
      } catch {
        // 忽略清理失败
      }
    }
  }
}

async function doUpdate(agent) {
  if (agent.release === 'antigravity') return updateAntigravity();

  if (agent.npm) {
    const args = [
      'install',
      '-g',
      '--prefix',
      PREFIX,
      '--no-fund',
      '--no-audit',
      `${agent.pkg}@latest`,
      ...(agent.npmArgs || []),
    ];
    const result = await run('npm', npmArgs(args), { timeout: 300000 });
    latestCache.delete(agent.pkg);
    return {
      ok: result.code === 0,
      output: outputOf(result),
    };
  }

  return { ok: false, output: `不支持更新 ${agent.key}` };
}

export function updateAgent(key) {
  const agent = findAgent(key);
  if (!agent) return Promise.resolve({ ok: false, output: '未知 agent' });

  const task = updateLock.then(() => doUpdate(agent), () => doUpdate(agent));
  updateLock = task.catch(() => {});
  return task;
}
