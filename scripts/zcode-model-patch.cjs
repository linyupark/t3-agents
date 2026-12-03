'use strict';
// 运行时扩展 zcode-agent 的模型白名单。
//
// zcode-agent 的引擎可以在 zai-api 规则上注册任意模型（personalModelIds +
// providerModelRules），但它的 ACP 层把模型选择器写死成三个 GLM id。这个
// --require 预加载模块读取 hub 写的 ~/.zcode-agent/agenthub-models.json，
// 在 zcode-agent 主进程里替换 normalizeModel / supportedEfforts /
// supportsImage / effortProblem，并把模型加进 OFFICIAL_IDS；引擎子进程不会
// 继承这个 --require（shim 用 node --require 启动 zcode-agent-acp，而不是
// NODE_OPTIONS），所以不会影响引擎本身。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function catalogPath() {
  return (
    process.env.AGENT_HUB_ZCODE_CATALOG ||
    path.join(
      process.env.ZAI_CODE_HOME || path.join(os.homedir(), '.zcode-agent'),
      'agenthub-models.json',
    )
  );
}

function readCatalog(file) {
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!doc || !Array.isArray(doc.models)) return null;
    return doc.models.filter(
      (model) => model && typeof model.id === 'string' && model.id.trim(),
    );
  } catch {
    return null;
  }
}

function apply(options = {}) {
  const modelsPath = options.modelsPath || process.env.AGENT_HUB_ZCODE_MODELS_JS;
  if (!modelsPath) return false;
  const models =
    options.models ||
    readCatalog(options.catalogPath || catalogPath());
  if (!Array.isArray(models) || models.length === 0) return false;

  let zmodels;
  try {
    zmodels = require(modelsPath);
  } catch {
    return false;
  }
  if (
    !zmodels ||
    !Array.isArray(zmodels.OFFICIAL_IDS) ||
    typeof zmodels.normalizeModel !== 'function' ||
    typeof zmodels.supportedEfforts !== 'function' ||
    typeof zmodels.supportsImage !== 'function' ||
    typeof zmodels.effortProblem !== 'function' ||
    !zmodels.CONTEXT_WINDOWS ||
    typeof zmodels.CONTEXT_WINDOWS !== 'object'
  ) {
    return false;
  }
  if (zmodels.__agentHubNativeApplied) return true;

  const byId = new Map();
  const ids = [];
  for (const model of models) {
    const id = String(model.id).trim();
    if (!id) continue;
    byId.set(id, model);
    ids.push(id);
    zmodels.CONTEXT_WINDOWS[id] = Number(model.contextWindow) || 1000000;
  }
  // 只展示后台配置的模型；GLM 内置 id 仍可被旧会话通过 normalizeModel 使用，
  // 但不再出现在 T3 的选择器里。
  zmodels.OFFICIAL_IDS.length = 0;
  zmodels.OFFICIAL_IDS.push(...ids);
  if (!byId.size) return false;

  const origNormalize = zmodels.normalizeModel;
  zmodels.normalizeModel = (value) => {
    const id = String(value ?? '').trim();
    return byId.has(id) ? id : origNormalize(value);
  };

  const origSupported = zmodels.supportedEfforts;
  zmodels.supportedEfforts = (model, opts) => {
    const entry = byId.get(String(model));
    if (!entry) return origSupported(model, opts);
    return Array.isArray(entry.efforts) && entry.efforts.length ? entry.efforts : ['high'];
  };

  const origVision = zmodels.supportsImage;
  zmodels.supportsImage = (model, opts) => {
    const entry = byId.get(String(model));
    return entry ? entry.vision === true : origVision(model, opts);
  };

  const origProblem = zmodels.effortProblem;
  zmodels.effortProblem = (model, effort, opts) =>
    byId.has(String(model)) ? null : origProblem(model, effort, opts);

  // acp-map 在模块加载时用 OFFICIAL_IDS 构建模型选择器；上面已经加过 id，
  // 这里再按模型的 reasoning 标记隐藏 effort 选项（引擎仍用 high 作为默认）。
  try {
    const acpMap = require(path.join(path.dirname(modelsPath), 'acp-map.js'));
    if (!acpMap.__agentHubNativePatched && typeof acpMap.configOptions === 'function') {
      const origConfigOptions = acpMap.configOptions;
      acpMap.configOptions = (state, opts) => {
        const result = origConfigOptions(state, opts);
        const entry = byId.get(String((state && state.model) || ''));
        if (entry && entry.reasoning === false && Array.isArray(result)) {
          return result.filter((option) => !(option && option.id === 'effort'));
        }
        return result;
      };
      acpMap.__agentHubNativePatched = true;
    }
  } catch {
    // acp-map 结构变化时只影响 effort 选项的隐藏，不影响模型列表。
  }

  zmodels.__agentHubNativeApplied = true;
  return true;
}

if (process.env.AGENT_HUB_ZCODE_PATCH_AUTO === '1') {
  try {
    apply();
  } catch (err) {
    process.stderr.write(
      `zcode-model-patch: 应用失败，zcode-agent 将只显示内置模型: ${err && err.message}\n`,
    );
  }
}

module.exports = { apply };
