import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './store.js';

// billion-context（bili）压缩代理的配置与状态。
// 配置文件位置由 bili 自己决定（$XDG_CONFIG_HOME/billion-context/billion-context.json），
// 这里只写代理监听和窗口兜底；压缩等高级配置留给 bili 自己的 Web UI。

export function biliConfigFile(home = process.env.HOME || '') {
  const configHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(configHome, 'billion-context', 'billion-context.json');
}

// 把 /bili/ 前缀 URL 里的上游转回可直连的地址，供 applyModelConfig 在
// 关闭 bili 时恢复直连（OpenAI 网关一般以 /v1 结尾）。
export function stripBiliPrefix(url) {
  const match = /:\/\/127\.0\.0\.1:\d+\/bili\/(?:(?:anthropic|openai|responses|google)\/)?(.+)$/.exec(
    String(url || ''),
  );
  return match ? match[1] : String(url || '');
}

function run(cmd, args, timeout = 10000) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout, maxBuffer: 1024 * 1024, env: process.env },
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

export async function biliVersion() {
  const result = await run('bili', ['--version'], 10000);
  return (result.stdout || result.stderr).split('\n')[0].trim() || null;
}

export async function biliHealth(host, port, timeoutMs = 2500) {
  try {
    const res = await fetch(`http://${host}:${port}/__bili/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, version: null };
    const doc = await res.json().catch(() => null);
    return { ok: Boolean(doc?.ok), version: typeof doc?.version === 'string' ? doc.version : null };
  } catch {
    return { ok: false, version: null };
  }
}

export async function biliStatus(settings, procStatus) {
  const config = settings.bili;
  const health = config.enabled ? await biliHealth(config.host, config.port) : { ok: false, version: null };
  return {
    enabled: config.enabled,
    port: config.port,
    host: config.host,
    contextWindow: config.contextWindow,
    proc: procStatus,
    health,
    uiUrl: `http://${config.host}:${config.port}/`,
  };
}

// 只在内容变化时写配置，避免每次保存模型设置都触碰 bili 的配置文件。
// bili 启动时读一次配置，保存后由 server.js 重启 bili 进程生效。
export async function ensureBiliConfig(settings) {
  const config = settings.bili;
  if (!config.enabled) return { written: false, file: biliConfigFile() };
  const file = biliConfigFile();
  const wanted = {
    port: config.port,
    host: config.host,
    modelContextLimit: config.contextWindow,
  };
  let current = null;
  try {
    current = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    current = null;
  }
  const same = current && typeof current === 'object'
    && current.port === wanted.port
    && current.host === wanted.host
    && current.modelContextLimit === wanted.modelContextLimit;
  if (same) return { written: false, file };
  const merged = { ...(current && typeof current === 'object' ? current : {}), ...wanted };
  writeFileAtomic(file, `${JSON.stringify(merged, null, 2)}\n`, 0o600);
  return { written: true, file };
}
