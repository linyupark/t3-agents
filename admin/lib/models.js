import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { ANTHROPIC_PROXY_URL, resolveAnthropicBase } from './anthropic-proxy.js';
import { ensureBiliConfig, stripBiliPrefix } from './bili.js';
import { readJson, writeFileAtomic, writeJson } from './store.js';

// dsh 的 cordis.patch.yml 里 agenthub 行按 id 寻址；写入前整体替换，保证幂等。
// 注意：pi-ai 插件在 acp profile 里已经由 dsh-base 加载（id = llm-pi-ai）。
// 再 insert 一个同名插件会让它的内置 provider（amazon-bedrock 等）重复注册，
// 启动时报 “configurable provider "amazon-bedrock" is already declared”，
// agenthub 的模型也不会出现。正确做法是 patch 已有的 llm-pi-ai 条目。
export const DSH_PATCH_FILE = '~/.dsh/profiles/acp/cordis.patch.yml';
const DSH_PI_AI_ID = 'llm-pi-ai';
// dsh 的 ACP app / agent 默认模型条目；分配网关时把默认模型指到 agenthub，
// 避免新会话默认用没有 key 的 deepseek-official。
const DSH_DEFAULT_MODEL_IDS = ['acp', 'agent-default-model'];
const DSH_AGENTHUB_PROVIDER = 'agenthub';
const DSH_AGENTHUB_KEY_ENV = 'AGENT_HUB_DSH_KEY';
// 旧版本（0.2.0 之前）写进补丁的 insert 行 id；升级时一并清掉。
// 只认这两个模型行，不能用 agenthub- 前缀：browser.js 的 MCP 行
// agenthub-cdp-mcp 也在同一个文件里，不能被模型配置误删。
const LEGACY_DSH_ROW_IDS = new Set(['agenthub-hub-models', 'agenthub-key-env']);

// dsh 的 pi-ai provider 协议名（docs/user/guide/providers.md 的取值）。
function dshProtocol(profile) {
  if (profile.protocol === 'anthropic') return 'anthropic-messages';
  return profile.openaiApi === 'chat' ? 'openai-completions' : 'openai-responses';
}

// 读 cordis.patch.yml 为条目数组；文件不存在或为空时返回 []。
function readDshPatch(file) {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, 'utf8').trim();
  if (!text) return [];
  const doc = parseYaml(text);
  return Array.isArray(doc) ? doc : [];
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// 旧版本把 agenthub 的模型写成 `insert` 一个新插件实例。这个写法会让
// pi-ai 的内置 provider 重复注册，必须在升级时清掉。
function isLegacyDshHubRow(entry) {
  return Boolean(
    entry &&
      typeof entry === 'object' &&
      Array.isArray(entry.insert) &&
      entry.insert.some(
        (row) =>
          row &&
          typeof row === 'object' &&
          LEGACY_DSH_ROW_IDS.has(String(row.id || '')),
      ),
  );
}

// 新版 agenthub 行：直接 patch 已有的 llm-pi-ai 条目。
function isDshHubRow(entry) {
  if (isLegacyDshHubRow(entry)) return true;
  if (!entry || typeof entry !== 'object' || entry.insert) return false;
  if (DSH_DEFAULT_MODEL_IDS.includes(entry.id)) {
    return isPlainObject(entry.config) && entry.config.provider === DSH_AGENTHUB_PROVIDER;
  }
  if (entry.id !== DSH_PI_AI_ID) return false;
  const providers = entry.config?.providers;
  return (
    isPlainObject(providers) &&
    isPlainObject(providers[DSH_AGENTHUB_PROVIDER]) &&
    providers[DSH_AGENTHUB_PROVIDER].apiKeyEnv === DSH_AGENTHUB_KEY_ENV
  );
}

// 找出 agenthub 管理的行（按我们的固定特征识别，不碰用户自己的行）。
function dshPatchAgentHubRows(doc) {
  return doc.filter(isDshHubRow);
}

function dshPatchHasAgentHub(file) {
  return dshPatchAgentHubRows(readDshPatch(file)).length > 0;
}

// 把 hub 分配的模型写进 dsh 的 acp profile 补丁：patch 已有的 llm-pi-ai
// 条目，在 providers 里加入 agenthub（baseUrl/协议/模型/思考等级）。
// 补丁的 config 是整体替换而不是深合并，所以要先把用户在同一文件里
// patch 过的 llm-pi-ai 普通对象配置合并进来，避免清掉用户的 provider。
// 用户手写的其它行保留。
function writeDshPatch(file, profile, warnings, bili) {
  const doc = readDshPatch(file).filter((entry) => !isDshHubRow(entry));

  const baseConfig = {};
  const userProviders = {};
  const userDefaultConfigs = new Map(DSH_DEFAULT_MODEL_IDS.map((id) => [id, {}]));
  const unmergeableDefaults = new Set();
  let unmergeableHub = false;
  for (const entry of doc) {
    if (!entry || typeof entry !== 'object' || entry.insert) continue;
    if (DSH_DEFAULT_MODEL_IDS.includes(entry.id)) {
      if (entry.config === undefined || entry.config === null) continue;
      if (!isPlainObject(entry.config)) {
        unmergeableDefaults.add(entry.id);
        continue;
      }
      Object.assign(userDefaultConfigs.get(entry.id), entry.config);
      continue;
    }
    if (entry.id !== DSH_PI_AI_ID) continue;
    if (entry.config === undefined || entry.config === null) continue;
    if (!isPlainObject(entry.config)) {
      // !!js 表达式或其它非普通对象无法安全合并。
      unmergeableHub = true;
      continue;
    }
    for (const [key, value] of Object.entries(entry.config)) {
      if (key === 'providers') {
        if (isPlainObject(value)) Object.assign(userProviders, value);
        else if (value !== undefined && value !== null) unmergeableHub = true;
      } else {
        baseConfig[key] = value;
      }
    }
  }

  if (unmergeableHub) {
    warnings.push(
      'DeepSeek (dsh)：cordis.patch.yml 里的 llm-pi-ai 配置包含表达式或非对象，无法安全合并；本次没有写入 agenthub provider。请把那部分改成普通 YAML 对象，或手动在 providers 里加入 agenthub。',
    );
    return false;
  }
  for (const id of unmergeableDefaults) {
    warnings.push(
      `DeepSeek (dsh)：cordis.patch.yml 里的 ${id} 配置包含表达式或非对象，无法安全合并；本次保留它的默认模型，没有改指 agenthub。`,
    );
  }

  const models = modelEntries(profile).map((model) => {
    const entry = {
      id: model.id,
      ...(model.name ? { displayName: model.name } : {}),
    };
    // pi-ai 的思考等级声明：reasoningEfforts 把 level 映射到发网关的 API 值。
    const efforts = filterEfforts(model, DSH_THINKING_LEVELS, 'DeepSeek (dsh)', warnings);
    if (efforts && efforts.length) {
      entry.reasoningEfforts = Object.fromEntries(efforts.map((effort) => [effort, effort]));
    }
    // pi-ai 自定义模型支持 maxTokens（packages/ai/src/types.ts），不写则用其默认值。
    if (Number(model.maxTokens) > 0) entry.maxTokens = model.maxTokens;
    return entry;
  });

  doc.push({
    id: DSH_PI_AI_ID,
    config: {
      ...baseConfig,
      providers: {
        ...userProviders,
        [DSH_AGENTHUB_PROVIDER]: {
          displayName: profile.name,
          apiKeyEnv: DSH_AGENTHUB_KEY_ENV,
          api: dshProtocol(profile),
          baseURL: profile.protocol === 'anthropic'
            ? bili.anthropicBase(profile)
            : bili.openaiBase(profile.baseUrl),
          models,
        },
      },
    },
  });

  // 把 ACP app 和 agent 的默认模型指到 agenthub，避免新会话默认使用
  // 没有 DEEPSEEK_API_KEY 的 deepseek-official。用户在同文件里写的其它字段保留。
  const defaultModel = profile.defaultModel;
  if (defaultModel) {
    for (const id of DSH_DEFAULT_MODEL_IDS) {
      if (unmergeableDefaults.has(id)) continue;
      doc.push({
        id,
        config: {
          ...userDefaultConfigs.get(id),
          provider: DSH_AGENTHUB_PROVIDER,
          model: defaultModel,
        },
      });
    }
  }

  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, `${stringifyYaml(doc, { aliasDuplicateObjects: false })}\n`, 0o600);
  return true;
}

export const AGENT_KEYS = ['claude', 'codex', 'opencode', 'pi', 'zcode', 'dsh'];

const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MODEL_RE = /^[A-Za-z0-9._:/@+-]{1,160}$/;
const EFFORT_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const MAX_EFFORTS = 12;
const MAX_EFFORT_LENGTH = 32;

// 各 agent 真正能表达的思考等级；配置里可以写任意值，但写入前按白名单过滤。
// OpenCode 的 variant id 不受这个限制（由 OpenCode 自己解释）。
// dsh 的 pi-ai 自定义模型可以声明任意等级映射（reasoningEfforts 的 key 就是
// 菜单项），这里只约束 key 的书写格式；api 值与 key 相同。
export const PI_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const CODEX_REASONING_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export const DSH_THINKING_LEVELS = ['off', 'low', 'medium', 'high', 'max'];

function fail(message) {
  throw new Error(message);
}

function normalizeEfforts(raw, profileId, modelId) {
  const values = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\s,，、;；]+/)
      : [];
  const efforts = [];
  for (const value of values) {
    const effort = String(value || '').trim().toLowerCase();
    if (!effort) continue;
    if (!EFFORT_RE.test(effort) || effort.length > MAX_EFFORT_LENGTH) {
      fail(`配置 ${profileId} 的模型 ${modelId} 思考等级不合法: ${effort}`);
    }
    if (!efforts.includes(effort)) efforts.push(effort);
  }
  if (efforts.length > MAX_EFFORTS) {
    fail(`配置 ${profileId} 的模型 ${modelId} 最多配置 ${MAX_EFFORTS} 个思考等级`);
  }
  return efforts;
}

function mergeEfforts(left, right) {
  const merged = Array.isArray(left) ? [...left] : [];
  for (const effort of Array.isArray(right) ? right : []) {
    if (!merged.includes(effort)) merged.push(effort);
  }
  return merged;
}

// 配置里的模型条目：id 是发给网关的真实模型 ID；name 只影响显示；
// vision 表示该模型接受图片输入；efforts 是该模型实际支持的思考等级；
// maxTokens 是可选的最大输出 token 上限，留空表示各 agent 用自己的默认值。
// reasoning 是旧字段，保留兼容：有 efforts 时自动视为支持推理。
function normalizeModelEntry(raw, profileId) {
  const id = String(raw?.id ?? raw ?? '').trim();
  if (!id) return null;
  if (!MODEL_RE.test(id)) fail(`配置 ${profileId} 的模型 ID 不合法: ${id}`);
  const efforts = normalizeEfforts(raw?.efforts, profileId, id);
  const maxTokensRaw = raw?.maxTokens;
  let maxTokens;
  if (maxTokensRaw !== undefined && maxTokensRaw !== null && String(maxTokensRaw).trim() !== '') {
    maxTokens = Math.floor(Number(maxTokensRaw));
    if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
      fail(`配置 ${profileId} 的模型 ${id} 输出上限不合法: ${maxTokensRaw}（应为正整数）`);
    }
  }
  return {
    id,
    name: String(raw?.name || '').trim(),
    vision: raw?.vision === true,
    reasoning: raw?.reasoning === true || efforts.length > 0,
    efforts,
    ...(maxTokens ? { maxTokens } : {}),
  };
}

// 某个 agent 不能表达的等级不写进它的配置，避免把上游不认识的参数发过去。
function filterEfforts(model, allowed, agentName, warnings) {
  if (!Array.isArray(model.efforts) || model.efforts.length === 0) return null;
  const supported = model.efforts.filter((effort) => allowed.includes(effort));
  const ignored = model.efforts.filter((effort) => !allowed.includes(effort));
  if (ignored.length) {
    warnings.push(`${agentName}：模型 ${model.id} 不支持思考等级 ${ignored.join(', ')}，已忽略。`);
  }
  return supported;
}

// Pi 的思考等级是固定枚举；thinkingLevelMap 里设为 null 的等级不会出现在 T3。
function piThinkingFields(model, warnings) {
  if (!Array.isArray(model.efforts) || model.efforts.length === 0) {
    return model.reasoning ? { reasoning: true } : {};
  }
  const efforts = filterEfforts(model, PI_THINKING_LEVELS, 'Pi', warnings);
  if (!efforts || efforts.length === 0) return {};
  return {
    reasoning: true,
    thinkingLevelMap: Object.fromEntries(
      PI_THINKING_LEVELS.map((level) => [level, efforts.includes(level) ? level : null]),
    ),
  };
}

export function normalizeModels(input) {
  const rawProfiles = Array.isArray(input?.profiles) ? input.profiles : [];
  const profiles = [];
  const seen = new Set();

  for (const raw of rawProfiles) {
    const profile = {
      id: String(raw?.id || '').trim(),
      name: String(raw?.name || '').trim() || '未命名配置',
      protocol: raw?.protocol === 'anthropic' ? 'anthropic' : raw?.protocol === 'both' ? 'both' : 'openai',
      baseUrl: String(raw?.baseUrl || '').trim().replace(/\/+$/, ''),
      anthropicBaseUrl: String(raw?.anthropicBaseUrl || '').trim().replace(/\/+$/, ''),
      apiKey: String(raw?.apiKey || '').trim(),
      defaultModel: String(raw?.defaultModel || '').trim(),
      fastModel: String(raw?.fastModel || '').trim(),
      contextWindow: Number(raw?.contextWindow) > 0 ? Math.floor(Number(raw.contextWindow)) : 0,
      openaiApi: raw?.openaiApi === 'chat' ? 'chat' : 'responses',
      models: [],
    };

    if (!ID_RE.test(profile.id)) fail(`配置 ID 不合法: ${profile.id || '(空)'}（只允许小写字母、数字、-）`);
    if (seen.has(profile.id)) fail(`配置 ID 重复: ${profile.id}`);
    seen.add(profile.id);

    let parsed;
    try {
      parsed = new URL(profile.baseUrl);
    } catch {
      fail(`配置 ${profile.id} 的 baseUrl 不是合法 URL`);
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) fail(`配置 ${profile.id} 的 baseUrl 必须是 http/https`);
    if (profile.anthropicBaseUrl) {
      try {
        parsed = new URL(profile.anthropicBaseUrl);
      } catch {
        fail(`配置 ${profile.id} 的 anthropicBaseUrl 不是合法 URL`);
      }
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        fail(`配置 ${profile.id} 的 anthropicBaseUrl 必须是 http/https`);
      }
    }
    if (!MODEL_RE.test(profile.defaultModel)) fail(`配置 ${profile.id} 的默认模型 ID 不合法`);
    if (profile.fastModel && !MODEL_RE.test(profile.fastModel)) fail(`配置 ${profile.id} 的快速模型 ID 不合法`);

    // 默认模型和快速模型始终写进列表；额外模型按顺序追加，重复 ID 合并。
    const addModel = (entry) => {
      if (!entry) return;
      const existing = profile.models.find((model) => model.id === entry.id);
      if (!existing) {
        profile.models.push(entry);
        return;
      }
      existing.efforts = mergeEfforts(existing.efforts, entry.efforts);
      existing.vision = existing.vision || entry.vision;
      existing.reasoning = existing.reasoning || entry.reasoning || existing.efforts.length > 0;
      existing.name = existing.name || entry.name;
      existing.maxTokens = existing.maxTokens || entry.maxTokens;
    };
    addModel(normalizeModelEntry({ id: profile.defaultModel }, profile.id));
    addModel(normalizeModelEntry({ id: profile.fastModel }, profile.id));
    for (const rawModel of Array.isArray(raw?.models) ? raw.models : []) {
      addModel(normalizeModelEntry(rawModel, profile.id));
    }

    profiles.push(profile);
  }

  const ids = new Set(profiles.map((profile) => profile.id));
  const assignments = {};
  for (const key of AGENT_KEYS) {
    const value = input?.assignments?.[key];
    assignments[key] = value && ids.has(value) ? value : null;
  }

  return { profiles, assignments };
}

export function redactModels(models) {
  return {
    assignments: { ...(models?.assignments || {}) },
    profiles: (models?.profiles || []).map(({ apiKey, ...rest }) => ({
      ...rest,
      hasApiKey: Boolean(apiKey),
    })),
  };
}

function backupOnce(file) {
  if (fs.existsSync(file) && !fs.existsSync(`${file}.bak`)) {
    try {
      fs.copyFileSync(file, `${file}.bak`);
    } catch {
      // 备份失败不阻塞
    }
  }
}

function readJsonObject(file) {
  const value = readJson(file, {});
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

// Claude Code / Anthropic SDK 会自己在 baseUrl 后追加 `/v1/messages`。
// 如果 baseUrl 写成 `.../v1`，请求会变成 `.../v1/v1/messages` 并 404。
export function anthropicBaseUrl(baseUrl) {
  return resolveAnthropicBase({ baseUrl });
}

// OpenCode / Pi / Codex 把模型暴露给 T3 的模型列表；默认、快速和额外模型
// 都要写进去，否则 T3 只能看到主模型。
function modelEntries(profile) {
  const source = Array.isArray(profile?.models) && profile.models.length
    ? profile.models
    : [profile?.defaultModel, profile?.fastModel].filter(Boolean).map((id) => ({ id }));
  const list = [];
  for (const entry of source) {
    const id = String(entry?.id || '').trim();
    if (!id || list.some((item) => item.id === id)) continue;
    list.push({
      id,
      name: String(entry?.name || '').trim(),
      vision: entry?.vision === true,
      reasoning: entry?.reasoning === true || (Array.isArray(entry?.efforts) && entry.efforts.length > 0),
      efforts: Array.isArray(entry?.efforts) ? [...entry.efforts] : [],
      ...(Number(entry?.maxTokens) > 0 ? { maxTokens: Math.floor(Number(entry.maxTokens)) } : {}),
    });
  }
  return list;
}

// ---------- ZCode (zcode-agent) 自定义供应商 ----------
// zcode-agent 的 ACP 层硬编码只认 GLM-5.4 / GLM-5.3 / GLM-5.3-Flash，但引擎
// 本身支持在 zai-api 规则上注册任意模型 id（personalModelIds +
// providerModelRules）。hub 把后台配置的模型写进
// ~/.zcode/v2/provider_config.json，再由 scripts/zcode-model-patch.cjs 在
// 运行时扩展 ACP 的模型白名单；T3 里显示和调用的都是后台配置的真实模型 id。
const ZCODE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const ZCODE_REASONING_MAP =
  '{\n  "thinking": {\n    "type": "enabled"\n  },\n  "output_config": {\n    "effort": reasoningLevel\n  }\n}';
const ZCODE_DEFAULT_CONTEXT = 1000000;
const ZCODE_MAX_OUTPUT_TOKENS = 128000;
const ZCODE_GLM_MODELS = [
  { id: 'GLM-5.4', pattern: /(?:^|[/:])glm[-_. ]?5[-_. ]?4$/i },
  { id: 'GLM-5.3-Flash', pattern: /(?:^|[/:])glm[-_. ]?5[-_. ]?3[-_. ]?flash$/i },
  { id: 'GLM-5.3', pattern: /(?:^|[/:])glm[-_. ]?5[-_. ]?3$/i },
];

// 仅用于 zcode-agent 内部模型白名单打不上补丁时的回退映射：把后台里的
// GLM 模型 id 归一成官方 id。原生模式下不再使用。
export function canonicalZcodeModel(value) {
  const raw = String(value || '').trim().replace(/^sn[-_]/i, '');
  if (!raw) return null;
  for (const model of ZCODE_GLM_MODELS) {
    if (model.pattern.test(raw)) return model.id;
  }
  return null;
}

export function zcodeModelCatalog(profile, warnings = []) {
  const models = [];
  for (const model of modelEntries(profile)) {
    const attempts = Array.isArray(model.efforts) ? model.efforts : [];
    const efforts = attempts.filter((effort) => ZCODE_EFFORT_LEVELS.includes(effort));
    const ignored = attempts.filter((effort) => !ZCODE_EFFORT_LEVELS.includes(effort));
    if (ignored.length) {
      warnings.push(`ZCode：模型 ${model.id} 不支持思考等级 ${ignored.join(', ')}，已忽略。`);
    }
    models.push({
      id: model.id,
      name: model.name || model.id,
      vision: model.vision === true,
      reasoning: model.reasoning === true,
      efforts,
      // 回退映射用；原生模式下 zcode-agent 直接使用 id。
      zcodeModel: canonicalZcodeModel(model.id) || undefined,
      contextWindow:
        Number(profile?.contextWindow) > 0
          ? Number(profile.contextWindow)
          : ZCODE_DEFAULT_CONTEXT,
      ...(Number(model.maxTokens) > 0 ? { maxTokens: model.maxTokens } : {}),
    });
  }
  const wanted = [profile?.defaultModel, profile?.fastModel]
    .map((id) => String(id || '').trim())
    .filter(Boolean);
  const defaultModel =
    wanted.map((id) => models.find((model) => model.id === id)?.id).find(Boolean) ||
    models[0]?.id ||
    '';
  return { models, defaultModel };
}

function zcodeProviderModelRule(model) {
  const efforts = Array.isArray(model.efforts) && model.efforts.length
    ? model.efforts
    : ['high'];
  return {
    providerId: 'zai-api',
    modelId: model.id,
    config: {
      enabled: true,
      properties: {
        contextWindow: model.contextWindow || ZCODE_DEFAULT_CONTEXT,
        inputFormat: { supportsImage: model.vision === true },
      },
      optionSpecs: {
        // 引擎要求每个模型至少有一个 reasoning level；后台没填时用 high。
        reasoningLevel: { values: efforts, map: ZCODE_REASONING_MAP },
        // 后台为模型配置了 maxTokens 时用它，否则维持 128000 的默认上限。
        maxOutputTokens: { max: Number(model.maxTokens) > 0 ? model.maxTokens : ZCODE_MAX_OUTPUT_TOKENS },
      },
    },
  };
}

function readZcodeCatalogIds(file) {
  const doc = readJson(file, null);
  if (!isPlainObject(doc) || !Array.isArray(doc.models)) return [];
  return doc.models.map((model) => String(model?.id || '')).filter(Boolean);
}

// 写 ~/.zcode/v2/provider_config.json：zai-api 规则指向后台配置的 Anthropic
// 端点，并把后台模型注册成 zai-api 的 personalModelIds + providerModelRules。
// 保留用户原有的其它 provider / 模型规则；第一次写入前备份原文件，取消分配
// 时还原（这个文件属于 ZCode 桌面端，不能永久改掉）。
function writeZcodeProviderConfig(file, baseUrl, warnings, stateDir, catalog, previousIds) {
  // 备份放在 ~/.zcode-agent，避免 zcode-agent 把备份文件也复制进会话 HOME。
  const metaFile = path.join(stateDir, 'zcode-provider-config.json');
  const backupFile = path.join(stateDir, 'zcode-provider-config.backup.json');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const existed = fs.existsSync(file);
  if (!fs.existsSync(metaFile)) {
    if (existed) {
      try {
        fs.copyFileSync(file, backupFile);
        fs.chmodSync(backupFile, 0o600);
      } catch (err) {
        warnings.push(`ZCode：备份 ${file} 失败: ${err.message}，本次不修改 provider 配置。`);
        return false;
      }
    }
    writeJson(metaFile, { existed }, 0o600);
  }

  let doc = readJson(file, null);
  if (doc !== null && !isPlainObject(doc)) {
    warnings.push(`ZCode：${file} 不是 JSON 对象，已重建；原文件已备份。`);
    doc = null;
  }
  if (!isPlainObject(doc)) doc = {};
  doc.schemaVersion = Number.isInteger(doc.schemaVersion) ? doc.schemaVersion : 1;
  doc.config = isPlainObject(doc.config) ? doc.config : {};
  doc.config.providerConfigRules = isPlainObject(doc.config.providerConfigRules)
    ? doc.config.providerConfigRules
    : {};
  const rules = Array.isArray(doc.config.providerConfigRules.providerRules)
    ? doc.config.providerConfigRules.providerRules
    : [];
  doc.config.providerConfigRules.providerRules = rules;

  let rule = rules.find((entry) => isPlainObject(entry) && entry.providerId === 'zai-api');
  if (!rule) {
    rule = { providerId: 'zai-api', templateId: 'zai-api', config: {} };
    rules.push(rule);
  }
  rule.templateId = rule.templateId || 'zai-api';
  rule.config = isPlainObject(rule.config) ? rule.config : {};
  rule.config.group = rule.config.group || 'standard-personal';
  rule.config.api = {
    ...(isPlainObject(rule.config.api) ? rule.config.api : {}),
    type: 'anthropic-messages',
    baseUrl,
  };

  const modelConfigRules = isPlainObject(doc.config.modelConfigRules)
    ? doc.config.modelConfigRules
    : {};
  doc.config.modelConfigRules = {
    ...modelConfigRules,
    providerModelRules: Array.isArray(modelConfigRules.providerModelRules)
      ? modelConfigRules.providerModelRules
      : [],
    manualProviderModelRules: Array.isArray(modelConfigRules.manualProviderModelRules)
      ? modelConfigRules.manualProviderModelRules
      : [],
  };

  // 移除上一次 hub 写入的模型，避免换配置后留下旧模型/重复规则。
  const oldIds = new Set(previousIds);
  if (Array.isArray(rule.config.personalModelIds)) {
    rule.config.personalModelIds = rule.config.personalModelIds.filter(
      (id) => !oldIds.has(String(id)),
    );
  }
  doc.config.modelConfigRules.providerModelRules = doc.config.modelConfigRules.providerModelRules.filter(
    (entry) => !(isPlainObject(entry) && entry.providerId === 'zai-api' && oldIds.has(String(entry.modelId))),
  );

  const ids = catalog.models.map((model) => model.id);
  if (ids.length) {
    rule.config.personalModelIds = [
      ...new Set([...(rule.config.personalModelIds || []), ...ids]),
    ];
    doc.config.modelConfigRules.providerModelRules.push(
      ...catalog.models.map(zcodeProviderModelRule),
    );
  }

  writeJson(file, doc, 0o600);
  return true;
}

function restoreZcodeProviderConfig(file, warnings, stateDir) {
  const metaFile = path.join(stateDir, 'zcode-provider-config.json');
  const backupFile = path.join(stateDir, 'zcode-provider-config.backup.json');
  if (!fs.existsSync(metaFile)) return false;
  const meta = readJson(metaFile, null);
  if (!isPlainObject(meta)) {
    warnings.push(`ZCode：${metaFile} 不是有效 JSON，无法判断原始 provider 配置，已保留当前文件。`);
    return false;
  }
  if (meta.existed === true) {
    if (!fs.existsSync(backupFile)) {
      warnings.push(`ZCode：找不到备份 ${backupFile}，已保留当前 provider 配置。`);
      return false;
    }
    try {
      fs.copyFileSync(backupFile, file);
      fs.chmodSync(file, 0o600);
    } catch (err) {
      warnings.push(`ZCode：还原 ${file} 失败: ${err.message}`);
      return false;
    }
  } else {
    fs.rmSync(file, { force: true });
  }
  fs.rmSync(metaFile, { force: true });
  fs.rmSync(backupFile, { force: true });
  return true;
}

// zcode-acp-shim / zcode-model-patch 读取的模型目录。没有模型时删除，
// 让 shim 原样透传 zcode-agent 自带的三个 GLM 模型。
function writeZcodeCatalog(file, profileId, catalog) {
  if (!catalog.models.length) {
    fs.rmSync(file, { force: true });
    return false;
  }
  writeJson(
    file,
    {
      version: 2,
      native: true,
      profile: profileId,
      defaultModel: catalog.defaultModel,
      models: catalog.models,
    },
    0o600,
  );
  return true;
}

function usesAgentHubModel(value) {
  if (typeof value === 'string') return value.startsWith('agenthub/');
  return Boolean(value && typeof value === 'object' && value.providerID === 'agenthub');
}

// Codex 的 model_catalog_json 要求每条模型都带完整的 instructions；直接手写很容易
// 缺字段导致整份目录被忽略。这里从 Codex 自带清单里取一条做模板，只替换模型相关字段。
let codexCatalogTemplateCache;
function codexCatalogTemplate() {
  if (codexCatalogTemplateCache !== undefined) return codexCatalogTemplateCache;
  try {
    const out = execFileSync(process.env.CODEX_BIN || 'codex', ['debug', 'models', '--bundled'], {
      encoding: 'utf8',
      timeout: 15000,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const doc = JSON.parse(out);
    const list = Array.isArray(doc?.models) ? doc.models : [];
    codexCatalogTemplateCache =
      list.find((item) => item?.visibility === 'list' && item?.base_instructions) ||
      list.find((item) => item?.base_instructions) ||
      null;
  } catch {
    codexCatalogTemplateCache = null;
  }
  return codexCatalogTemplateCache;
}

const CODEX_EFFORT_DESCRIPTIONS = {
  low: 'Fast responses with lighter reasoning',
  medium: 'Balances speed and reasoning depth for everyday tasks',
  high: 'Greater reasoning depth for complex problems',
  xhigh: 'Extra high reasoning depth for complex problems',
  max: 'Maximum reasoning depth for the hardest problems',
  ultra: 'Maximum reasoning with automatic task delegation',
};

function codexCatalog(profile, warnings) {
  const template = codexCatalogTemplate();
  if (!template) return null;
  return {
    models: modelEntries(profile).map((model, index) => {
      const contextWindow = profile.contextWindow || 200000;
      // 只有显式配置了等级才覆盖 Codex 模板；没填时沿用模板里的默认能力。
      const efforts = filterEfforts(model, CODEX_REASONING_LEVELS, 'Codex', warnings);
      const reasoningFields = efforts === null
        ? {}
        : {
            supported_reasoning_levels: efforts.map((effort) => ({
              effort,
              description: CODEX_EFFORT_DESCRIPTIONS[effort] || effort,
            })),
            default_reasoning_level: efforts.includes('medium')
              ? 'medium'
              : (efforts[0] || template.default_reasoning_level),
          };
      return {
        ...template,
        slug: model.id,
        display_name: model.name || model.id,
        description: `Agent Hub: ${profile.name}`,
        context_window: contextWindow,
        max_context_window: contextWindow,
        input_modalities: model.vision ? ['text', 'image'] : ['text'],
        supports_image_detail_original: model.vision,
        visibility: 'list',
        supported_in_api: true,
        priority: index + 1,
        service_tiers: [],
        additional_speed_tiers: [],
        default_service_tier: null,
        upgrade: null,
        availability_nux: null,
        model_specialty: null,
        ...reasoningFields,
      };
    }),
  };
}

export function applyModelConfig(models, bili = null) {
  const home = os.homedir();
  const warnings = [];
  const written = [];
  const env = {};
  const byId = new Map((models?.profiles || []).map((profile) => [profile.id, profile]));
  const assigned = (key) => byId.get(models?.assignments?.[key]) || null;

  // billion-context（bili）压缩代理：启用时各 agent 的模型请求统一改写为
  // http://127.0.0.1:<port>/bili/<上游> 走压缩。配置文件由 ensureBiliConfig
  // 写入，supervisor 启动 bili 时读取。
  const config = bili;
  const biliOn = Boolean(config?.enabled);
  const biliOrigin = biliOn ? `http://127.0.0.1:${config.port}` : '';
  const openaiBiliBase = (url) => (biliOn ? `${biliOrigin}/bili/${stripBiliPrefix(url)}` : url);
  const anthropicBiliBase = (profile) => (biliOn ? `${biliOrigin}/bili/anthropic/${resolveAnthropicBase(profile)}` : resolveAnthropicBase(profile));
  if (biliOn) {
    const result = ensureBiliConfig({ bili: config });
    if (result.written) warnings.push(`bili 配置已写入 ${result.file}，重启 bili 进程后生效。`);
  }

  // ---------- Claude Code ----------
  try {
    const file = path.join(home, '.claude', 'settings.json');
    const settings = readJsonObject(file);
    const managed = [
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_MODEL',
      'ANTHROPIC_SMALL_FAST_MODEL',
      'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
      'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
    ];
    settings.env = settings.env && typeof settings.env === 'object' ? settings.env : {};
    const profile = assigned('claude');
    const usable = profile && (profile.protocol === 'anthropic' || profile.protocol === 'both');

    if (profile && !usable) {
      warnings.push('Claude Code 只能使用 Anthropic 兼容端点；当前分配的是 OpenAI-only 配置，已跳过 claude。');
    }

    if (usable) {
      const upstream = resolveAnthropicBase(profile);
      if (upstream !== profile.baseUrl) {
        warnings.push(
          `Claude Code 会在 baseUrl 后追加 /v1/messages；Anthropic 端点使用 ${upstream}。`,
        );
      }
      const proxyEnabled = process.env.CLAUDE_PROXY !== '0';
      settings.env.ANTHROPIC_BASE_URL = proxyEnabled ? ANTHROPIC_PROXY_URL : upstream;
      if (proxyEnabled) {
        warnings.push(
          `Claude Code 请求会经本机代理 ${ANTHROPIC_PROXY_URL} 转发到 ${upstream}，自动去掉上游不接受的 x-anthropic-billing-header。`,
        );
      }
      settings.env.ANTHROPIC_MODEL = profile.defaultModel;
      if (profile.apiKey) settings.env.ANTHROPIC_AUTH_TOKEN = profile.apiKey;
      else delete settings.env.ANTHROPIC_AUTH_TOKEN;
      if (profile.fastModel) settings.env.ANTHROPIC_SMALL_FAST_MODEL = profile.fastModel;
      else delete settings.env.ANTHROPIC_SMALL_FAST_MODEL;
      // 自定义模型 ID 不在 Claude Code 的内置清单里；显式声明窗口，避免它按 1M 猜测。
      if (profile.contextWindow) settings.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(profile.contextWindow);
      else delete settings.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
      // Claude Code 对未知模型默认 32000 输出 token；默认模型配置了 maxTokens 就透传。
      const claudeDefault = profile.models.find((model) => model.id === profile.defaultModel);
      if (Number(claudeDefault?.maxTokens) > 0) settings.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(claudeDefault.maxTokens);
      else delete settings.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
      settings.__agentHub = { ...(settings.__agentHub || {}), claudeProfile: profile.id };
      writeJson(file, settings, 0o600);
      written.push('~/.claude/settings.json');
    } else if (settings.__agentHub?.claudeProfile) {
      for (const key of managed) delete settings.env[key];
      delete settings.__agentHub.claudeProfile;
      if (!Object.keys(settings.__agentHub).length) delete settings.__agentHub;
      writeJson(file, settings, 0o600);
      written.push('~/.claude/settings.json');
    }
  } catch (err) {
    warnings.push(`写入 Claude Code 配置失败: ${err.message}`);
  }

  // ---------- Codex ----------
  try {
    const file = path.join(home, '.codex', 'config.toml');
    const catalogFile = path.join(home, '.codex', 'agenthub-models.json');
    const catalogRef = '~/.codex/agenthub-models.json';
    const profile = assigned('codex');
    const usable = profile && profile.protocol !== 'anthropic' && profile.openaiApi === 'responses';
    let doc = {};
    let exists = false;

    if (fs.existsSync(file)) {
      exists = true;
      try {
        doc = parseToml(fs.readFileSync(file, 'utf8'));
      } catch {
        backupOnce(file);
        warnings.push('~/.codex/config.toml 解析失败，已备份为 config.toml.bak 并重新生成。');
        doc = {};
      }
    }

    if (profile && !usable) {
      warnings.push('Codex 当前只支持 OpenAI Responses 协议；请选择 OpenAI 协议 + Responses，已跳过 codex。');
    }

    if (usable) {
      // Codex 的模型选择器来自 app-server 的 model/list；只写 config.toml 的 model
      // 不会让自定义模型出现在列表里。model_catalog_json 可以补上自定义模型和名称。
      const catalog = codexCatalog(profile, warnings);
      if (catalog) {
        writeJson(catalogFile, catalog, 0o600);
        doc.model_catalog_json = catalogRef;
        written.push('~/.codex/agenthub-models.json');
      } else {
        delete doc.model_catalog_json;
        warnings.push('无法从 `codex debug models` 生成自定义模型目录，Codex 选择器里可能看不到配置的模型。');
      }
      doc.model = profile.defaultModel;
      doc.model_provider = 'agenthub';
      doc.model_providers = doc.model_providers && typeof doc.model_providers === 'object'
        ? doc.model_providers
        : {};
      doc.model_providers.agenthub = {
        name: profile.name,
        base_url: openaiBiliBase(profile.baseUrl),
        env_key: 'AGENT_HUB_CODEX_KEY',
        wire_api: 'responses',
      };
      backupOnce(file);
      writeFileAtomic(file, `${stringifyToml(doc)}\n`, 0o600);
      env.AGENT_HUB_CODEX_KEY = profile.apiKey;
      written.push('~/.codex/config.toml');
    } else if (exists && (doc.model_provider === 'agenthub' || doc.model_catalog_json === catalogRef)) {
      if (doc.model_provider === 'agenthub') {
        delete doc.model_provider;
        delete doc.model;
        if (doc.model_providers && typeof doc.model_providers === 'object') {
          delete doc.model_providers.agenthub;
          if (!Object.keys(doc.model_providers).length) delete doc.model_providers;
        }
      }
      if (doc.model_catalog_json === catalogRef) delete doc.model_catalog_json;
      writeFileAtomic(file, `${stringifyToml(doc)}\n`, 0o600);
      try {
        fs.rmSync(catalogFile, { force: true });
      } catch {
        // 删不掉不影响主流程
      }
      written.push('~/.codex/config.toml');
    }
  } catch (err) {
    warnings.push(`写入 Codex 配置失败: ${err.message}`);
  }

  // ---------- OpenCode ----------
  try {
    const file = path.join(home, '.config', 'opencode', 'opencode.json');
    const doc = readJsonObject(file);
    doc.$schema = doc.$schema || 'https://opencode.ai/config.json';
    doc.providers = doc.providers && typeof doc.providers === 'object' ? doc.providers : {};
    const profile = assigned('opencode');

    if (profile) {
      const pkg = profile.protocol === 'anthropic'
        ? '@opencode/ai/providers/anthropic-compatible'
        : profile.openaiApi === 'chat'
          ? '@opencode/ai/providers/openai-compatible'
          : '@opencode/ai/providers/openai-compatible/responses';

      const entries = modelEntries(profile);
      // OpenCode 给 OpenAI Responses 模型生成的默认 variant 会带上 summary/include；
      // 我们显式覆盖 variants 时补上同样的字段，避免丢掉推理摘要和加密推理内容。
      const variantSettings = (effort) => ({
        reasoningEffort: effort,
        ...(profile.protocol !== 'anthropic' && profile.openaiApi === 'responses'
          ? { reasoningSummary: 'auto', include: ['reasoning.encrypted_content'] }
          : {}),
      });
      const models = Object.fromEntries(entries.map((model) => {
        if (model.reasoning && model.efforts.length === 0) {
          warnings.push(
            `OpenCode：模型 ${model.id} 未填写思考等级，将使用 OpenCode 自动生成的默认 variant；请按网关 reasoning_efforts 填写，避免出现模型不支持的等级。`,
          );
        }
        return [
          model.id,
          {
            name: model.name || model.id,
            // OpenCode 模型条目支持 limit:{context,output}（config.json schema 的
            // Config.ModelEncoded）；只写后台明确配置的输出上限。
            ...(Number(model.maxTokens) > 0 ? { limit: { output: model.maxTokens } } : {}),
            // OpenCode 用 capabilities.input 判断模型能否接收图片；不写则按纯文本处理。
            ...(model.vision ? { capabilities: { input: ['text', 'image'] } } : {}),
            // OpenCode 的 variant 会作为 T3 的等级选项；settings.reasoningEffort
            // 是 OpenAI 兼容 provider 的标准字段，由 OpenCode 合并进请求。
            // 显式写 [] 可以关掉 OpenCode 自己生成的默认 low/medium/high。
            ...(model.efforts.length
              ? {
                  variants: model.efforts.map((effort) => ({
                    id: effort,
                    settings: variantSettings(effort),
                  })),
                }
              : model.reasoning
                ? {}
                : { variants: [] }),
          },
        ];
      }));
      doc.providers.agenthub = {
        name: profile.name,
        package: pkg,
        settings: {
          baseURL: profile.protocol === 'anthropic' ? anthropicBiliBase(profile) : openaiBiliBase(profile.baseUrl),
          ...(profile.apiKey ? { apiKey: profile.apiKey } : {}),
        },
        models,
      };
      doc.model = `agenthub/${profile.defaultModel}`;
      if (profile.fastModel && profile.fastModel !== profile.defaultModel) {
        doc.small_model = `agenthub/${profile.fastModel}`;
      } else if (usesAgentHubModel(doc.small_model)) {
        delete doc.small_model;
      }
      writeJson(file, doc, 0o600);
      written.push('~/.config/opencode/opencode.json');
    } else if (doc.providers.agenthub) {
      delete doc.providers.agenthub;
      if (usesAgentHubModel(doc.model)) delete doc.model;
      if (usesAgentHubModel(doc.small_model)) delete doc.small_model;
      writeJson(file, doc, 0o600);
      written.push('~/.config/opencode/opencode.json');
    }
  } catch (err) {
    warnings.push(`写入 OpenCode 配置失败: ${err.message}`);
  }

  // ---------- Pi ----------
  try {
    const dir = path.join(home, '.pi', 'agent');
    const modelsFile = path.join(dir, 'models.json');
    const settingsFile = path.join(dir, 'settings.json');
    const modelsDoc = readJsonObject(modelsFile);
    const settingsDoc = readJsonObject(settingsFile);
    modelsDoc.$schema = modelsDoc.$schema || 'https://pi.dev/schemas/models.schema.json';
    modelsDoc.providers = modelsDoc.providers && typeof modelsDoc.providers === 'object'
      ? modelsDoc.providers
      : {};
    const profile = assigned('pi');

    if (profile) {
      modelsDoc.providers.agenthub = {
        name: profile.name,
        baseUrl: profile.protocol === 'anthropic' ? anthropicBiliBase(profile) : openaiBiliBase(profile.baseUrl),
        api: profile.protocol === 'anthropic'
          ? 'anthropic-messages'
          : profile.openaiApi === 'chat'
            ? 'openai-completions'
            : 'openai-responses',
        ...(profile.apiKey ? { apiKey: profile.apiKey } : {}),
        models: modelEntries(profile).map((model) => ({
          id: model.id,
          name: model.name || model.id,
          // Pi 自定义模型默认 maxTokens=16384、contextWindow=128000（model-config.ts），
          // 显式写入后台配置的值，避免思考模式打满默认输出上限被截断。
          ...(Number(model.maxTokens) > 0 ? { maxTokens: model.maxTokens } : {}),
          ...(Number(profile.contextWindow) > 0 ? { contextWindow: profile.contextWindow } : {}),
          // Pi 的自定义模型默认按纯文本处理；显式写 image 才会把图片传给模型。
          ...(model.vision ? { input: ['text', 'image'] } : {}),
          // T3 的 Pi 驱动会读 reasoning 和 thinkingLevelMap；后者用来隐藏
          // 该模型实际不支持的等级（null 表示不支持）。
          ...piThinkingFields(model, warnings),
        })),
      };
      writeJson(modelsFile, modelsDoc, 0o600);
      settingsDoc.$schema = settingsDoc.$schema || 'https://pi.dev/schemas/settings.schema.json';
      settingsDoc.defaultProvider = 'agenthub';
      settingsDoc.defaultModel = profile.defaultModel;
      writeJson(settingsFile, settingsDoc, 0o600);
      written.push('~/.pi/agent/models.json', '~/.pi/agent/settings.json');
    } else if (modelsDoc.providers.agenthub) {
      delete modelsDoc.providers.agenthub;
      writeJson(modelsFile, modelsDoc, 0o600);
      if (settingsDoc.defaultProvider === 'agenthub') {
        delete settingsDoc.defaultProvider;
        delete settingsDoc.defaultModel;
        writeJson(settingsFile, settingsDoc, 0o600);
      }
      written.push('~/.pi/agent/models.json');
    }
  } catch (err) {
    warnings.push(`写入 Pi 配置失败: ${err.message}`);
  }

  // ---------- ZCode (zcode-agent) ----------
  // zcode-agent 的引擎支持把任意模型注册到 zai-api 规则上（personalModelIds +
  // providerModelRules），但它的 ACP 层硬编码只有三个 GLM id。hub 写入真实模型，
  // 由 scripts/zcode-model-patch.cjs 在运行时扩展 ACP 白名单；T3 不需要映射。
  try {
    const liveDir = process.env.ZAI_CODE_LIVE_DIR || path.join(home, '.zcode');
    const agentHome = process.env.ZAI_CODE_HOME || path.join(home, '.zcode-agent');
    const providerFile = path.join(liveDir, 'v2', 'provider_config.json');
    const catalogFile = path.join(agentHome, 'agenthub-models.json');
    const credentialsFile = path.join(agentHome, 'credentials.json');
    const doc = readJsonObject(credentialsFile);
    const profile = assigned('zcode');

    if (profile) {
      const baseUrl = anthropicBiliBase(profile);
      const catalog = zcodeModelCatalog(profile, warnings);
      const previousIds = readZcodeCatalogIds(catalogFile);
      if (profile.protocol === 'openai') {
        warnings.push(
          'ZCode 通过 Anthropic Messages 协议调用上游；当前分配的是 OpenAI-only 配置，只有网关同时提供 Anthropic 端点时才能用。',
        );
      }
      const endpointReady =
        Boolean(baseUrl) &&
        writeZcodeProviderConfig(providerFile, baseUrl, warnings, agentHome, catalog, previousIds);
      if (!baseUrl) {
        warnings.push('ZCode：当前配置没有 baseUrl，无法写入 zcode 的 provider 端点。');
      } else if (endpointReady) {
        written.push('~/.zcode/v2/provider_config.json');
      }
      if (endpointReady && writeZcodeCatalog(catalogFile, profile.id, catalog)) {
        warnings.push(
          `ZCode：已把 ${catalog.models.length} 个后台模型注册为自定义供应商模型（${catalog.models.map((model) => model.id).join('，')}），T3 里直接显示这些 id。模型必须支持工具调用（tool calls），否则 ZCode 会报 invalid_model_request。`,
        );
        written.push('~/.zcode-agent/agenthub-models.json');
      } else if (endpointReady) {
        warnings.push(
          `ZCode：当前配置没有模型，T3 会显示 zcode-agent 内置的三个 GLM 模型（同样走 ${baseUrl}）。`,
        );
      }
      if (!endpointReady) fs.rmSync(catalogFile, { force: true });
      if (profile.apiKey) doc.apiKey = profile.apiKey;
      else delete doc.apiKey;
      doc.__agentHub = { ...(doc.__agentHub || {}), zcodeProfile: profile.id };
      writeJson(credentialsFile, doc, 0o600);
      written.push('~/.zcode-agent/credentials.json');
    } else {
      if (restoreZcodeProviderConfig(providerFile, warnings, agentHome)) {
        written.push('~/.zcode/v2/provider_config.json');
      }
      if (fs.existsSync(catalogFile)) {
        fs.rmSync(catalogFile, { force: true });
        written.push('~/.zcode-agent/agenthub-models.json');
      }
      if (doc.__agentHub?.zcodeProfile) {
        delete doc.apiKey;
        delete doc.__agentHub.zcodeProfile;
        if (!Object.keys(doc.__agentHub).length) delete doc.__agentHub;
        writeJson(credentialsFile, doc, 0o600);
        written.push('~/.zcode-agent/credentials.json');
      }
    }
  } catch (err) {
    warnings.push(`写入 ZCode 配置失败: ${err.message}`);
  }

  // ---------- DeepSeek Harness (dsh) ----------
  // dsh 官方 API 的 key 走 DEEPSEEK_API_KEY 环境变量（api-key provider 默认读取）；
  // 第三方网关走 `llm-pi-ai` 的 provider route，写在 $DSH_HOME/profiles/acp/cordis.patch.yml。
  // 两种情况 key 都经 supervisor 的 process.env 注入（AGENT_HUB_DSH_KEY），不落盘。
  // 补丁文件由 writeDshPatch 生成（YAML），取消分配时移除 agenthub 行。
  try {
    const file = path.join(os.homedir(), '.dsh', 'profiles', 'acp', 'cordis.patch.yml');
    const profile = assigned('dsh');

    if (profile) {
      if (writeDshPatch(file, profile, warnings, { anthropicBase: anthropicBiliBase, openaiBase: openaiBiliBase })) {
        written.push('~/.dsh/profiles/acp/cordis.patch.yml');
        env.AGENT_HUB_DSH_KEY = profile.apiKey;
      }
    } else if (fs.existsSync(file) && dshPatchHasAgentHub(file)) {
      // 只清 agenthub 行，用户自己的行保留；清空后文件才删除。
      const remaining = readDshPatch(file).filter(
        (entry) => !dshPatchAgentHubRows([entry]).length,
      );
      if (remaining.length) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        writeFileAtomic(file, `${stringifyYaml(remaining, { aliasDuplicateObjects: false })}\n`, 0o600);
      } else {
        fs.rmSync(file, { force: true });
      }
      written.push('~/.dsh/profiles/acp/cordis.patch.yml');
    }
  } catch (err) {
    warnings.push(`写入 DeepSeek (dsh) 配置失败: ${err.message}`);
  }

  return { warnings, written, env };
}
