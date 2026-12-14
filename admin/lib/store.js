import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DATA_DIR = process.env.DATA_DIR || '/root/.agent-hub';
export const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
export const DEFAULT_CDP_URL = process.env.CDP_URL || 'http://127.0.0.1:16002';

const EMPTY_SETTINGS = {
  models: { profiles: [], assignments: {} },
  multica: {},
  browser: { enabled: true, cdpUrl: DEFAULT_CDP_URL },
  bili: { enabled: false, port: 8787, host: '127.0.0.1', contextWindow: 200000 },
};

export function ensureDir(dir, mode = 0o700) {
  fs.mkdirSync(dir, { recursive: true, mode });
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeFileAtomic(file, text, mode = 0o600) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, file);
}

export function writeJson(file, value, mode = 0o600) {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, mode);
}

export function loadSettings() {
  const raw = readJson(SETTINGS_FILE, null);
  if (!raw || typeof raw !== 'object') return structuredClone(EMPTY_SETTINGS);
  return {
    models: {
      profiles: Array.isArray(raw.models?.profiles) ? raw.models.profiles : [],
      assignments: raw.models?.assignments && typeof raw.models.assignments === 'object'
        ? raw.models.assignments
        : {},
    },
    multica: raw.multica && typeof raw.multica === 'object' ? raw.multica : {},
    browser: {
      enabled: raw.browser?.enabled !== false,
      cdpUrl: typeof raw.browser?.cdpUrl === 'string' ? raw.browser.cdpUrl : DEFAULT_CDP_URL,
    },
    bili: normalizeBiliSettings(raw.bili),
  };
}

// bili（billion-context）压缩代理设置：enabled 控制 supervisor 是否拉起 bili
// 以及是否把各 agent 的模型端点改写成 /bili/ 前缀 URL；port 是 bili 监听端口；
// host 默认绑回环（bili 面板无鉴权，host 网络下不能暴露到局域网）；
// contextWindow 是 modelContextLimit 兜底值（网关自定义模型 bili 可能查不到窗口）。
export function normalizeBiliSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const port = Number(source.port);
  const contextWindow = Number(source.contextWindow);
  const host = typeof source.host === 'string' && source.host.trim() ? source.host.trim() : '127.0.0.1';
  return {
    enabled: source.enabled === true,
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 8787,
    host,
    contextWindow: Number.isInteger(contextWindow) && contextWindow > 0 ? contextWindow : 200000,
  };
}

export function saveSettings(settings) {
  writeJson(SETTINGS_FILE, settings);
}

export function adminToken() {
  const fromEnv = String(process.env.ADMIN_TOKEN || '').trim();
  if (fromEnv) return fromEnv;

  const file = path.join(DATA_DIR, 'admin-token');
  try {
    const token = fs.readFileSync(file, 'utf8').trim();
    if (token) return token;
  } catch {
    // 首次启动，下面生成
  }

  const token = crypto.randomBytes(18).toString('base64url');
  writeFileAtomic(file, `${token}\n`);
  return token;
}

export function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}
