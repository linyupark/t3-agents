import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { updateAgent } from './agents.js';
import { DEFAULT_CDP_URL, writeJson } from './store.js';

export const MCP_NAME = 'agenthub-cdp';

const NPM_PREFIX = process.env.NPM_CONFIG_PREFIX || '/opt/agents';
const PROBE_TIMEOUT_MS = 2500;
const T3_BROWSER_TTL_MS = 30000;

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

function displayPath(file) {
  const home = os.homedir();
  return file.startsWith(`${home}${path.sep}`) ? `~${file.slice(home.length)}` : file;
}

export function normalizeCdpUrl(value) {
  let text = String(value || '').trim();
  if (!text) return '';

  let parsed;
  try {
    if (/^wss?:\/\//i.test(text)) {
      const ws = new URL(text);
      text = `${ws.protocol === 'wss:' ? 'https:' : 'http:'}//${ws.host}`;
    }
    parsed = new URL(text);
  } catch {
    throw new Error('CDP 地址不是合法 URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('CDP 地址必须是 http/https（或 ws/wss）');
  }
  if (parsed.username || parsed.password) {
    throw new Error('CDP 地址不要包含用户名密码');
  }
  if (!parsed.hostname) throw new Error('CDP 地址缺少主机名');

  let pathname = parsed.pathname.replace(/\/+$/, '');
  if (pathname === '/json/version' || pathname === '/json/list' || pathname.startsWith('/devtools/')) {
    pathname = '';
  }
  return `${parsed.protocol}//${parsed.host}${pathname}`.replace(/\/+$/, '');
}

export function normalizeBrowserSettings(input, previous = {}) {
  const enabled = input?.enabled === undefined
    ? previous.enabled !== false
    : input.enabled === true;
  const rawUrl = input?.cdpUrl === undefined
    ? String(previous.cdpUrl ?? DEFAULT_CDP_URL)
    : String(input.cdpUrl || '');
  const cdpUrl = normalizeCdpUrl(rawUrl);
  if (enabled && !cdpUrl) throw new Error('启用 CDP 时必须填写地址');
  return { enabled, cdpUrl };
}

export async function probeCdp(cdpUrl, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  let base;
  try {
    base = normalizeCdpUrl(cdpUrl);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  if (!base) return { ok: false, error: '未配置 CDP 地址' };

  const url = `${base}/json/version`;
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: 'application/json' },
    });
    if (!res.ok) return { ok: false, url, error: `HTTP ${res.status}` };
    const data = await res.json();
    return {
      ok: true,
      url,
      browser: typeof data.Browser === 'string' ? data.Browser : '',
      protocolVersion: typeof data['Protocol-Version'] === 'string' ? data['Protocol-Version'] : '',
      userAgent: typeof data['User-Agent'] === 'string' ? data['User-Agent'] : '',
      webSocketDebuggerUrl: typeof data.webSocketDebuggerUrl === 'string' ? data.webSocketDebuggerUrl : '',
    };
  } catch (err) {
    return {
      ok: false,
      url,
      error: err?.name === 'TimeoutError' ? '连接超时' : err.message,
    };
  }
}

export function mcpBinary() {
  const override = String(process.env.CHROME_DEVTOOLS_MCP_BIN || '').trim();
  const candidates = [
    override,
    path.join(NPM_PREFIX, 'bin', 'chrome-devtools-mcp'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate)) continue;
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // 继续找
    }
  }

  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, 'chrome-devtools-mcp');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // 继续找
    }
  }
  return null;
}

export async function mcpInfo() {
  const bin = mcpBinary();
  if (!bin) return { installed: false, path: null, version: null };
  const result = await run(bin, ['--version'], { timeout: 5000 });
  return {
    installed: true,
    path: bin,
    version: result.code === 0 ? parseVersion(`${result.stdout}\n${result.stderr}`) : null,
  };
}

export async function installMcp() {
  const result = await updateAgent('cdp');
  return { ...result, mcp: await mcpInfo() };
}

function claudeStateFile() {
  if (process.env.CLAUDE_CONFIG_DIR) {
    return path.join(path.resolve(process.env.CLAUDE_CONFIG_DIR), '.claude.json');
  }
  return path.join(os.homedir(), '.claude.json');
}

function codexConfigFile() {
  return path.join(os.homedir(), '.codex', 'config.toml');
}

function openCodeConfigFile() {
  return path.join(os.homedir(), '.config', 'opencode', 'opencode.json');
}

function piMcpFile() {
  return path.join(os.homedir(), '.pi', 'agent', 'mcp.json');
}

// zcode 的运行配置；zcode-agent run/task 默认继承这里的 mcp.servers。
function zcodeConfigFile() {
  return path.join(os.homedir(), '.zcode', 'cli', 'config.json');
}

// dsh 的 ACP profile 补丁：MCP 用 `dsh-mcp-client` 的 insert 行表达
// （transport stdio + serverName/command/args），与 models.js 写的模型
// provider 行同文件共存（各自用固定 id，写入前只清自己的行）。
function dshPatchFile() {
  return path.join(os.homedir(), '.dsh', 'profiles', 'acp', 'cordis.patch.yml');
}

const DSH_MCP_ROW_ID = 'agenthub-cdp-mcp';

// Antigravity CLI 的全局 MCP 配置；T3 的 antigravity 驱动会把它链接进每个
// provider profile，所以写全局文件即可同时覆盖 CLI 和 T3 会话。
function antigravityMcpFile() {
  return path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');
}

function readJsonObject(file) {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, 'utf8').trim();
  if (!text) return {};
  const value = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${displayPath(file)} 顶层不是 JSON 对象`);
  }
  return value;
}

function mcpEntry(bin, cdpUrl) {
  return {
    command: bin,
    args: [`--browser-url=${cdpUrl}`],
  };
}

function writeClaude(cdpUrl, bin, written) {
  const file = claudeStateFile();
  const doc = readJsonObject(file);
  if (!doc.mcpServers || typeof doc.mcpServers !== 'object' || Array.isArray(doc.mcpServers)) {
    doc.mcpServers = {};
  }
  doc.mcpServers[MCP_NAME] = {
    type: 'stdio',
    ...mcpEntry(bin, cdpUrl),
    env: {},
  };
  writeJson(file, doc, 0o600);
  written.push(displayPath(file));
}

function removeClaude(removed) {
  const file = claudeStateFile();
  if (!fs.existsSync(file)) return;
  const doc = readJsonObject(file);
  if (!doc.mcpServers || typeof doc.mcpServers !== 'object' || !(MCP_NAME in doc.mcpServers)) return;
  delete doc.mcpServers[MCP_NAME];
  writeJson(file, doc, 0o600);
  removed.push(displayPath(file));
}

async function writeCodex(cdpUrl, bin, written) {
  await run('codex', ['mcp', 'remove', MCP_NAME], { timeout: 15000 });
  const result = await run(
    'codex',
    ['mcp', 'add', MCP_NAME, '--', bin, `--browser-url=${cdpUrl}`],
    { timeout: 30000 },
  );
  if (result.code !== 0) {
    throw new Error((result.stderr || result.stdout || result.error || 'codex mcp add 失败').trim());
  }
  written.push('~/.codex/config.toml');
}

async function removeCodex(removed) {
  const result = await run('codex', ['mcp', 'remove', MCP_NAME], { timeout: 15000 });
  if (result.code === 0) removed.push('~/.codex/config.toml');
}

function writeOpenCode(cdpUrl, bin, written) {
  const file = openCodeConfigFile();
  const doc = readJsonObject(file);
  doc.$schema = doc.$schema || 'https://opencode.ai/config.json';
  if (!doc.mcp || typeof doc.mcp !== 'object' || Array.isArray(doc.mcp)) doc.mcp = {};
  if (!doc.mcp.servers || typeof doc.mcp.servers !== 'object' || Array.isArray(doc.mcp.servers)) {
    doc.mcp.servers = {};
  }
  doc.mcp.servers[MCP_NAME] = {
    type: 'local',
    command: [bin, `--browser-url=${cdpUrl}`],
  };
  writeJson(file, doc, 0o600);
  written.push(displayPath(file));
}

function removeOpenCode(removed) {
  const file = openCodeConfigFile();
  if (!fs.existsSync(file)) return;
  const doc = readJsonObject(file);
  const servers = doc.mcp?.servers;
  if (!servers || typeof servers !== 'object' || !(MCP_NAME in servers)) return;
  delete servers[MCP_NAME];
  if (!Object.keys(servers).length) delete doc.mcp.servers;
  if (doc.mcp && typeof doc.mcp === 'object' && !Object.keys(doc.mcp).length) delete doc.mcp;
  writeJson(file, doc, 0o600);
  removed.push(displayPath(file));
}

function writePi(cdpUrl, bin, written) {
  const file = piMcpFile();
  const doc = readJsonObject(file);
  if (!doc.mcpServers || typeof doc.mcpServers !== 'object' || Array.isArray(doc.mcpServers)) {
    doc.mcpServers = {};
  }
  doc.mcpServers[MCP_NAME] = {
    ...mcpEntry(bin, cdpUrl),
    exposure: 'direct',
  };
  writeJson(file, doc, 0o600);
  written.push(displayPath(file));
}

function removePi(removed) {
  const file = piMcpFile();
  if (!fs.existsSync(file)) return;
  const doc = readJsonObject(file);
  if (!doc.mcpServers || typeof doc.mcpServers !== 'object' || !(MCP_NAME in doc.mcpServers)) return;
  delete doc.mcpServers[MCP_NAME];
  writeJson(file, doc, 0o600);
  removed.push(displayPath(file));
}

function writeZcode(cdpUrl, bin, written) {
  const file = zcodeConfigFile();
  const doc = readJsonObject(file);
  // mcp.servers 的每个 server 必须带 type；stdio 服务需要 enabled: true。
  if (!doc.mcp || typeof doc.mcp !== 'object' || Array.isArray(doc.mcp)) doc.mcp = {};
  if (!doc.mcp.servers || typeof doc.mcp.servers !== 'object' || Array.isArray(doc.mcp.servers)) {
    doc.mcp.servers = {};
  }
  doc.mcp.servers[MCP_NAME] = {
    type: 'stdio',
    ...mcpEntry(bin, cdpUrl),
    enabled: true,
  };
  writeJson(file, doc, 0o600);
  written.push(displayPath(file));
}

function removeZcode(removed) {
  const file = zcodeConfigFile();
  if (!fs.existsSync(file)) return;
  const doc = readJsonObject(file);
  const servers = doc.mcp?.servers;
  if (!servers || typeof servers !== 'object' || !(MCP_NAME in servers)) return;
  delete servers[MCP_NAME];
  if (!Object.keys(servers).length) delete doc.mcp.servers;
  if (doc.mcp && typeof doc.mcp === 'object' && !Object.keys(doc.mcp).length) delete doc.mcp;
  writeJson(file, doc, 0o600);
  removed.push(displayPath(file));
}

// dsh 的 cordis.patch.yml 是 YAML 条目数组；hub 的 MCP 行在固定 id
// （DSH_MCP_ROW_ID）的 insert 里，只清自己的行，models.js 写的模型行不受影响。
// 按 id 判断（不能按对象引用：parse 两次的对象不同）。
function readDshPatchEntries(file) {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, 'utf8').trim();
  if (!text) return [];
  const doc = parseYaml(text);
  return Array.isArray(doc) ? doc : [];
}

function hasAgentHubMcpRow(doc) {
  return doc.some(
    (entry) =>
      entry &&
      typeof entry === 'object' &&
      entry.insert &&
      Array.isArray(entry.insert) &&
      entry.insert.some((row) => row?.id === DSH_MCP_ROW_ID),
  );
}

function writeDsh(cdpUrl, bin, written) {
  const file = dshPatchFile();
  const doc = readDshPatchEntries(file).filter((entry) => !isAgentHubMcpEntry(entry));
  doc.push({
    insert: [
      {
        id: DSH_MCP_ROW_ID,
        name: '@deepseek-ai/dsh-mcp-client',
        config: {
          serverName: MCP_NAME,
          transport: 'stdio',
          command: bin,
          args: [`--browser-url=${cdpUrl}`],
          // dsh 的 stdio 桥会剔除 DSH_* 等敏感环境变量，这里无需传密钥。
          cwd: os.homedir(),
          // ACP 会话一次只起一个 dsh 进程；MCP 起不来不该拖死整个 agent。
          failOnStartupError: false,
        },
      },
    ],
  });
  writeFileAtomicYaml(file, doc);
  written.push(displayPath(file));
}

function isAgentHubMcpEntry(entry) {
  return Boolean(
    entry &&
      typeof entry === 'object' &&
      entry.insert &&
      Array.isArray(entry.insert) &&
      entry.insert.some((row) => row?.id === DSH_MCP_ROW_ID),
  );
}

function removeDsh(removed) {
  const file = dshPatchFile();
  if (!fs.existsSync(file)) return;
  const doc = readDshPatchEntries(file);
  if (!hasAgentHubMcpRow(doc)) return;
  const remaining = doc.filter((entry) => !isAgentHubMcpEntry(entry));
  if (remaining.length) writeFileAtomicYaml(file, remaining);
  else fs.rmSync(file, { force: true });
  removed.push(displayPath(file));
}

function writeAntigravity(cdpUrl, bin, written) {
  const file = antigravityMcpFile();
  const doc = readJsonObject(file);
  if (!doc.mcpServers || typeof doc.mcpServers !== 'object' || Array.isArray(doc.mcpServers)) {
    doc.mcpServers = {};
  }
  doc.mcpServers[MCP_NAME] = {
    ...mcpEntry(bin, cdpUrl),
    env: {},
  };
  writeJson(file, doc, 0o600);
  written.push(displayPath(file));
}

function removeAntigravity(removed) {
  const file = antigravityMcpFile();
  if (!fs.existsSync(file)) return;
  const doc = readJsonObject(file);
  if (!doc.mcpServers || typeof doc.mcpServers !== 'object' || !(MCP_NAME in doc.mcpServers)) return;
  delete doc.mcpServers[MCP_NAME];
  writeJson(file, doc, 0o600);
  removed.push(displayPath(file));
}

function writeFileAtomicYaml(file, doc) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, `${stringifyYaml(doc)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function configuredAgents() {
  const result = { claude: false, codex: false, opencode: false, pi: false, zcode: false, dsh: false, antigravity: false };

  try {
    result.claude = Boolean(readJsonObject(claudeStateFile()).mcpServers?.[MCP_NAME]);
  } catch {
    // 配置损坏时按未配置处理
  }

  try {
    const file = codexConfigFile();
    if (fs.existsSync(file)) {
      const doc = parseToml(fs.readFileSync(file, 'utf8'));
      result.codex = Boolean(doc.mcp_servers?.[MCP_NAME]);
    }
  } catch {
    // 配置损坏时按未配置处理
  }

  try {
    result.opencode = Boolean(readJsonObject(openCodeConfigFile()).mcp?.servers?.[MCP_NAME]);
  } catch {
    // 配置损坏时按未配置处理
  }

  try {
    result.pi = Boolean(readJsonObject(piMcpFile()).mcpServers?.[MCP_NAME]);
  } catch {
    // 配置损坏时按未配置处理
  }

  try {
    result.zcode = Boolean(readJsonObject(zcodeConfigFile()).mcp?.servers?.[MCP_NAME]);
  } catch {
    // 配置损坏时按未配置处理
  }

  try {
    result.dsh = hasAgentHubMcpRow(readDshPatchEntries(dshPatchFile()));
  } catch {
    // 配置损坏时按未配置处理
  }

  try {
    result.antigravity = Boolean(readJsonObject(antigravityMcpFile()).mcpServers?.[MCP_NAME]);
  } catch {
    // 配置损坏时按未配置处理
  }

  return result;
}

export async function applyBrowserConfig(browser) {
  const warnings = [];
  const written = [];
  const removed = [];
  const enabled = browser?.enabled !== false;

  let cdpUrl = '';
  try {
    cdpUrl = normalizeCdpUrl(browser?.cdpUrl);
  } catch (err) {
    warnings.push(err.message);
  }

  const bin = enabled && cdpUrl ? mcpBinary() : null;
  if (enabled && !cdpUrl) warnings.push('已启用 CDP，但地址为空。');
  if (enabled && cdpUrl && !bin) {
    warnings.push('chrome-devtools-mcp 未安装，已跳过 CDP 配置；请在后台点“安装/更新 MCP”。');
  }

  if (!enabled || !cdpUrl || !bin) {
    try {
      removeClaude(removed);
    } catch (err) {
      warnings.push(`清理 Claude MCP 配置失败: ${err.message}`);
    }
    try {
      await removeCodex(removed);
    } catch (err) {
      warnings.push(`清理 Codex MCP 配置失败: ${err.message}`);
    }
    try {
      removeOpenCode(removed);
    } catch (err) {
      warnings.push(`清理 OpenCode MCP 配置失败: ${err.message}`);
    }
    try {
      removePi(removed);
    } catch (err) {
      warnings.push(`清理 Pi MCP 配置失败: ${err.message}`);
    }
    try {
      removeZcode(removed);
    } catch (err) {
      warnings.push(`清理 ZCode MCP 配置失败: ${err.message}`);
    }
    try {
      removeDsh(removed);
    } catch (err) {
      warnings.push(`清理 DeepSeek (dsh) MCP 配置失败: ${err.message}`);
    }
    try {
      removeAntigravity(removed);
    } catch (err) {
      warnings.push(`清理 Antigravity MCP 配置失败: ${err.message}`);
    }
    return { enabled, cdpUrl, written, removed, warnings };
  }

  try {
    writeClaude(cdpUrl, bin, written);
  } catch (err) {
    warnings.push(`写入 Claude MCP 配置失败: ${err.message}`);
  }
  try {
    await writeCodex(cdpUrl, bin, written);
  } catch (err) {
    warnings.push(`写入 Codex MCP 配置失败: ${err.message}`);
  }
  try {
    writeOpenCode(cdpUrl, bin, written);
  } catch (err) {
    warnings.push(`写入 OpenCode MCP 配置失败: ${err.message}`);
  }
  try {
    writePi(cdpUrl, bin, written);
  } catch (err) {
    warnings.push(`写入 Pi MCP 配置失败: ${err.message}`);
  }
  try {
    writeZcode(cdpUrl, bin, written);
  } catch (err) {
    warnings.push(`写入 ZCode MCP 配置失败: ${err.message}`);
  }
  try {
    writeDsh(cdpUrl, bin, written);
  } catch (err) {
    warnings.push(`写入 DeepSeek (dsh) MCP 配置失败: ${err.message}`);
  }
  try {
    writeAntigravity(cdpUrl, bin, written);
  } catch (err) {
    warnings.push(`写入 Antigravity MCP 配置失败: ${err.message}`);
  }

  return { enabled, cdpUrl, written, removed, warnings };
}

function findT3Chrome() {
  const root = path.join(os.homedir(), '.t3', 'tools', 'chrome-headless-shell');
  if (!fs.existsSync(root)) return null;

  const queue = [{ dir: root, depth: 0 }];
  while (queue.length) {
    const { dir, depth } = queue.shift();
    if (depth > 5) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && (entry.name === 'chrome-headless-shell' || entry.name === 'chrome')) {
        return full;
      }
      if (entry.isDirectory()) queue.push({ dir: full, depth: depth + 1 });
    }
  }
  return null;
}

let t3BrowserCache = { at: 0, value: null };

export function t3BrowserState() {
  if (t3BrowserCache.value && Date.now() - t3BrowserCache.at < T3_BROWSER_TTL_MS) {
    return t3BrowserCache.value;
  }

  let fonts = false;
  try {
    const family = execFileSync('fc-match', ['-f', '%{family}'], {
      timeout: 2000,
      encoding: 'utf8',
    });
    fonts = Boolean(family.trim());
  } catch {
    fonts = false;
  }

  const chrome = findT3Chrome();
  const value = {
    sandboxDisabled: process.env.T3CODE_SERVER_BROWSER_SANDBOX === '0',
    fonts,
    chromeInstalled: Boolean(chrome),
    chromePath: chrome,
  };
  t3BrowserCache = { at: Date.now(), value };
  return value;
}

export async function browserSnapshot(browser) {
  const cdpUrl = String(browser?.cdpUrl || '');
  const [probe, mcp] = await Promise.all([probeCdp(cdpUrl), mcpInfo()]);
  return {
    enabled: browser?.enabled !== false,
    cdpUrl,
    probe,
    mcp,
    agents: configuredAgents(),
    t3Browser: t3BrowserState(),
  };
}
