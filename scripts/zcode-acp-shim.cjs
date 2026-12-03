#!/usr/bin/env node
'use strict';
// ZCode 的 ACP 适配层：
//
// 1. 原生自定义模型（默认）：zcode-agent 的引擎支持在 zai-api 规则上注册任意
//    模型（personalModelIds + providerModelRules），但 ACP 层写死只认三个 GLM
//    id。这个 shim 用 node --require scripts/zcode-model-patch.cjs 启动
//    zcode-agent-acp，在它的主进程里扩展模型白名单；T3 直接看到/调用后台
//    配置的真实模型 id，不需要映射。
// 2. 回退映射：如果 zcode-agent 升级后内部模块结构变化，patch 返回 false，
//    shim 会退回旧行为，把后台的 GLM 模型 id 映射成官方 id（只支持 GLM）。
// 3. 没有目录文件时完全透传 zcode-agent 自带的三个 GLM 模型。
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const REAL = process.env.AGENT_HUB_ZCODE_ACP_BIN || 'zcode-agent-acp';
const PATCH_FILE = path.join(__dirname, 'zcode-model-patch.cjs');
const MAP_FILE = path.join(
  process.env.ZAI_CODE_HOME || path.join(os.homedir(), '.zcode-agent'),
  'agenthub-models.json',
);

function readMap() {
  try {
    const doc = JSON.parse(fs.readFileSync(MAP_FILE, 'utf8'));
    const models = Array.isArray(doc?.models)
      ? doc.models.filter((model) => model && typeof model.id === 'string' && model.id)
      : [];
    return { ...doc, models };
  } catch {
    return null;
  }
}

const mapping = readMap();
const models = mapping?.models || [];

function spawnChild(command, args, stdio, env = process.env) {
  const child = spawn(command, args, { stdio, env });
  child.on('error', (err) => {
    process.stderr.write(`zcode-acp-shim: 无法启动 ${command}: ${err.message}\n`);
    process.exit(1);
  });
  // 用 close 而不是 exit：close 在 stdio 关闭后触发，避免截断最后几帧。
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
  return child;
}

function spawnReal(stdio, args = process.argv.slice(2)) {
  return spawnChild(REAL, args, stdio, process.env);
}

function resolveOnPath(name) {
  if (path.isAbsolute(name)) {
    try {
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
      return fs.realpathSync(candidate);
    } catch {
      // 继续找下一个 PATH 目录
    }
  }
  return null;
}

function runNative() {
  if (mapping?.native !== true) return false;
  if (process.env.ZCODE_NATIVE_MODELS === '0') return false;
  if (!models.length || !fs.existsSync(PATCH_FILE)) return false;

  const realScript = resolveOnPath(REAL);
  if (!realScript) return false;
  // 只对包内的 bin/zcode-agent-acp.js 生效；命令被换掉时退回映射/透传。
  const packageRoot = path.dirname(path.dirname(realScript));
  const modelsPath = path.join(packageRoot, 'lib', 'models.js');
  if (!fs.existsSync(modelsPath)) return false;

  let patched = false;
  try {
    const patch = require(PATCH_FILE);
    patched = patch.apply({ modelsPath, models }) === true;
  } catch (err) {
    process.stderr.write(`zcode-acp-shim: 模型白名单补丁不可用: ${err.message}\n`);
  }
  if (!patched) return false;

  const args = process.argv.slice(2);
  const hasModel = args.some((arg) => arg === '--model' || arg.startsWith('--model='));
  if (!hasModel) {
    const preferred =
      models.find((model) => model.id === mapping.defaultModel) || models[0];
    if (preferred) args.push('--model', preferred.id);
  }
  const env = {
    ...process.env,
    AGENT_HUB_ZCODE_MODELS_JS: modelsPath,
    AGENT_HUB_ZCODE_CATALOG: MAP_FILE,
    AGENT_HUB_ZCODE_PATCH_AUTO: '1',
  };
  spawnChild(process.execPath, ['--require', PATCH_FILE, realScript, ...args], 'inherit', env);
  return true;
}

if (!models.length) {
  spawnReal('inherit');
} else if (!runNative()) {
  if (models.some((model) => model.zcodeModel)) runProxy();
  else spawnReal('inherit');
}

function runProxy() {
  const mapped = models.filter((model) => model.zcodeModel);
  const byHub = new Map();
  const byOfficial = new Map();
  for (const model of mapped) {
    const entry = { id: model.id, zcodeModel: model.zcodeModel, name: model.name || model.id };
    if (!byHub.has(entry.id)) byHub.set(entry.id, entry);
    const key = entry.zcodeModel.toLowerCase();
    if (!byOfficial.has(key)) byOfficial.set(key, entry);
  }

  const fallback =
    (mapped.find((model) => model.id === mapping.defaultModel) || mapped[0]).zcodeModel;

  function toOfficial(value) {
    const text = String(value ?? '');
    if (text) {
      const exact = byHub.get(text);
      if (exact) return exact.zcodeModel;
      const official = byOfficial.get(text.toLowerCase());
      if (official) return official.zcodeModel;
    }
    // T3 里可能还留着切换 provider 前的旧模型 id；zcode-agent 只认白名单 id，
    // 这里回退到映射表的默认模型，避免整个会话以 "unknown model" 启动失败。
    if (text) process.stderr.write(`zcode-acp-shim: 未映射的模型 "${text}"，使用 ${fallback}\n`);
    return fallback;
  }

  function toHub(value) {
    const text = String(value ?? '');
    if (!text) return null;
    const hub = byHub.get(text);
    if (hub) return hub.id;
    const official = byOfficial.get(text.toLowerCase());
    return official ? official.id : null;
  }

  function rewriteOptions(options) {
    if (!Array.isArray(options)) return options;
    return options.map((option) => {
      if (!option || typeof option !== 'object') return option;
      if (option.id !== 'model' && option.category !== 'model') return option;
      if (option.type !== 'select' || !Array.isArray(option.options)) return option;
      const choices = [];
      for (const choice of option.options) {
        const hubId = toHub(choice && choice.value);
        if (!hubId) continue;
        const entry = byHub.get(hubId);
        choices.push({ ...choice, value: entry.id, name: entry.name || entry.id });
      }
      if (!choices.length) return option;
      return {
        ...option,
        currentValue: toHub(option.currentValue) || choices[0].value,
        options: choices,
      };
    });
  }

  function rewriteResult(result) {
    if (!result || typeof result !== 'object' || !Array.isArray(result.configOptions)) return result;
    return { ...result, configOptions: rewriteOptions(result.configOptions) };
  }

  function rewriteServerMessage(message) {
    if (!message || typeof message !== 'object') return message;
    if (message.method === 'session/update' && message.params && message.params.update) {
      const update = message.params.update;
      if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
        return {
          ...message,
          params: {
            ...message.params,
            update: { ...update, configOptions: rewriteOptions(update.configOptions) },
          },
        };
      }
      return message;
    }
    if (message.result && typeof message.result === 'object') {
      const result = rewriteResult(message.result);
      return result === message.result ? message : { ...message, result };
    }
    return message;
  }

  function rewriteClientMessage(message) {
    if (!message || typeof message !== 'object' || !message.params) return message;
    if (message.method === 'session/set_model') {
      const modelId = toOfficial(message.params.modelId);
      if (modelId && modelId !== message.params.modelId) {
        return { ...message, params: { ...message.params, modelId } };
      }
    }
    if (message.method === 'session/set_config_option') {
      const { configId, value } = message.params;
      if (configId === 'model' && typeof value === 'string') {
        const modelId = toOfficial(value);
        if (modelId && modelId !== value) {
          return { ...message, params: { ...message.params, value: modelId } };
        }
      }
    }
    return message;
  }

  const args = process.argv.slice(2);
  const hasModel = args.some((arg) => arg === '--model' || arg.startsWith('--model='));
  if (!hasModel) {
    const preferred =
      mapped.find((model) => model.id === mapping.defaultModel) || mapped[0];
    if (preferred) args.push('--model', preferred.zcodeModel);
  }

  const child = spawnReal(['pipe', 'pipe', 'pipe'], args);
  child.stderr.pipe(process.stderr);

  const fromChild = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  fromChild.on('line', (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      process.stdout.write(`${line}\n`);
      return;
    }
    process.stdout.write(`${JSON.stringify(rewriteServerMessage(message))}\n`);
  });

  const fromClient = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  fromClient.on('line', (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      child.stdin.write(`${line}\n`);
      return;
    }
    child.stdin.write(`${JSON.stringify(rewriteClientMessage(message))}\n`);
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
}
