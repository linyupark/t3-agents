#!/usr/bin/env node
'use strict';
// DeepSeek Harness (dsh) 的 ACP 版本修正代理：
//
// dsh 的 ACP 层（@deepseek-ai/dsh-acp/lib/index.js）把 initialize 响应里的
// agentInfo.version 写死成 "0.0.1"，与 @deepseek-ai/dsh 包的真实版本不一致，
// T3 的「智能体」页面就会一直显示 v0.0.1。这里在 stdio 之间透传所有 JSON-RPC，
// 只在 initialize 响应里把 deepseek-harness-acp 的 version 改成已安装包的版本。
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const WRAPPER = process.env.AGENT_HUB_DSH_WRAPPER || '/root/.local/bin/dsh';

function resolveOnPath(name) {
  if (path.isAbsolute(name)) {
    try {
      fs.accessSync(name, fs.constants.X_OK);
      return fs.realpathSync(name);
    } catch {
      return null;
    }
  }
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const real = fs.realpathSync(candidate);
      if (real === WRAPPER) continue;
      const wrapperReal = (() => {
        try {
          return fs.realpathSync(WRAPPER);
        } catch {
          return WRAPPER;
        }
      })();
      if (real === wrapperReal) continue;
      return real;
    } catch {
      // 继续找下一个 PATH 目录
    }
  }
  return null;
}

function readInstalledVersion(realBin) {
  let dir = path.dirname(realBin);
  for (let i = 0; i < 6; i += 1) {
    const pkgPath = path.join(dir, 'package.json');
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg && pkg.name === '@deepseek-ai/dsh' && typeof pkg.version === 'string' && pkg.version) {
        return pkg.version;
      }
    } catch {
      // 继续向上找
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // 兜底：dsh --version 输出真实版本
  try {
    const out = spawnSync(realBin, ['--version'], { encoding: 'utf8', timeout: 5000 });
    const line = String(out.stdout || '').trim().split(/\r?\n/).pop() || '';
    if (/^\d+\.\d+\.\d+/.test(line)) return line;
  } catch {
    // 忽略，透传原始版本
  }
  return null;
}

const realBin = process.env.AGENT_HUB_DSH_ACP_BIN || resolveOnPath('dsh');
if (!realBin) {
  process.stderr.write('dsh-acp-shim: 找不到 dsh 可执行文件\n');
  process.exit(1);
}
const version = readInstalledVersion(realBin);

function rewriteServerLine(line) {
  if (
    !version ||
    !line.includes('"agentInfo"') ||
    !line.includes('"deepseek-harness-acp"')
  ) {
    return line;
  }
  try {
    const message = JSON.parse(line);
    const info = message && message.result && message.result.agentInfo;
    if (info && info.name === 'deepseek-harness-acp' && info.version !== version) {
      info.version = version;
      return JSON.stringify(message);
    }
  } catch {
    // 非 JSON 或结构不符，原样透传
  }
  return line;
}

const child = spawn(realBin, process.argv.slice(2), {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: process.env,
});

child.on('error', (err) => {
  process.stderr.write(`dsh-acp-shim: 无法启动 ${realBin}: ${err.message}\n`);
  process.exit(1);
});
child.on('close', (code, signal) => {
  process.exitCode = code ?? (signal ? 0 : 1);
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    try {
      child.kill(signal);
    } catch {
      // 子进程已经退出
    }
  });
}
process.on('exit', () => {
  try {
    child.kill('SIGKILL');
  } catch {
    // 子进程已经退出
  }
});

child.stderr.pipe(process.stderr);

const fromChild = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
fromChild.on('line', (line) => {
  process.stdout.write(`${rewriteServerLine(line)}\n`);
});

const fromClient = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
fromClient.on('line', (line) => {
  child.stdin.write(`${line}\n`);
});
fromClient.on('close', () => {
  try {
    child.stdin.end();
  } catch {
    // 子进程已经退出
  }
});
child.on('close', () => {
  fromClient.close();
  try {
    process.stdin.destroy();
  } catch {
    // stdin 已经关闭
  }
});
