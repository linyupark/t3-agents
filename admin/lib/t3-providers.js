import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson } from './store.js';
import { t3SettingsFile } from './t3-models.js';

// T3 的本地 ACP provider：ZCode 和 DeepSeek Harness（dsh）都没有内置驱动，
// 只能通过 acpRegistry driver + source: "local" 接入。后台在保存模型分配后
// 直接把 providerInstances 写进 T3 设置，省掉手工 “Local ACP command” 步骤。
//
// 只管理 hub 自己创建的 instance id；如果用户已经手工加过命令名相同的本地
// ACP provider，就不再重复添加（避免出现两个 ZCode / dsh 卡片）。
const ACP_DRIVER = 'acpRegistry';

export const LOCAL_ACP_PROVIDERS = {
  zcode: {
    instanceId: 'agentHubZcode',
    displayName: 'ZCode (GLM)',
    // ACP 启动器：原生注册后台配置的模型；zcode-agent 升级后结构不兼容时
    // 自动回退到把 GLM id 映射成官方 id，并把默认模型固定到 defaultModel。
    // /opt/agent-hub/package.json 是 "type": "module"，CJS shim 必须用 .cjs。
    // 指向 entrypoint 在可写目录生成的 wrapper：scripts/ 只读挂载可能丢执行位，
    // 直接指向 /opt/agent-hub/bin/zcode-acp-shim.cjs 会被 T3 判为不可执行。
    commandPath: '/root/.local/bin/zcode-acp-shim.cjs',
    commandArgs: [],
    // 识别旧版 hub 创建的命令（zcode-agent-acp / 无扩展名 shim）和用户手工加的同类 provider。
    executables: ['zcode-acp-shim.cjs', 'zcode-acp-shim', 'zcode-agent-acp', 'zcode-agent'],
  },
  dsh: {
    instanceId: 'agentHubDsh',
    displayName: 'DeepSeek Harness (dsh)',
    // 用 entrypoint 生成的 wrapper（basename 仍是 dsh，T3 的 probe 历史隔离
    // 按 ^dsh 识别命令名）：透传 stdio 并把 ACP initialize 的写死版本 0.0.1
    // 改成已安装 @deepseek-ai/dsh 包的真实版本。
    commandPath: '/root/.local/bin/dsh',
    commandArgs: ['--profile', 'acp'],
    executables: ['dsh'],
  },
};

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function commandBasename(value) {
  const text = String(value || '').trim().replace(/\\/g, '/');
  const base = text.slice(text.lastIndexOf('/') + 1);
  return base.replace(/\.(?:cmd|bat|exe)$/iu, '');
}

function isLocalAcpInstance(instance, spec) {
  if (!isRecord(instance) || instance.driver !== ACP_DRIVER) return false;
  const config = instance.config;
  if (!isRecord(config) || config.source !== 'local') return false;
  return spec.executables.includes(commandBasename(config.commandPath));
}

function hasLocalAcpProvider(instances, spec) {
  return Object.values(instances).some((instance) => isLocalAcpInstance(instance, spec));
}

// 按当前分配同步 T3 设置里的本地 ACP provider：
// - 有分配且还没有同类 provider：创建 acpRegistry + local 条目；
// - 取消分配：只删 hub 自己创建的 instance（用户手工添加的保留）。
export function applyT3AcpProviders(models) {
  const file = t3SettingsFile();
  const assignments = models?.assignments || {};
  const warnings = [];
  const created = [];
  const fileExists = fs.existsSync(file);

  let doc = readJson(file, null);
  if (!isRecord(doc)) {
    if (fileExists) {
      warnings.push(
        `无法解析 T3 设置文件 ${file}，ZCode / DeepSeek Harness 的 provider 不会自动创建。`,
      );
      return { written: false, file, instances: created, warnings };
    }
    doc = {};
  }

  const instances = isRecord(doc.providerInstances) ? doc.providerInstances : {};
  let changed = false;

  for (const [agent, spec] of Object.entries(LOCAL_ACP_PROVIDERS)) {
    const assigned = Boolean(assignments[agent]);
    const existing = instances[spec.instanceId];

    if (assigned) {
      if (existing !== undefined && isLocalAcpInstance(existing, spec)) {
        // 旧版 hub 写的 provider 用的是 zcode-agent-acp，升级后改成 shim；
        // 保留 T3 可能加进来的 config.customModels 等字段。
        const config = isRecord(existing.config) ? existing.config : {};
        if (
          String(config.commandPath || '').trim() !== spec.commandPath ||
          JSON.stringify(config.commandArgs || []) !== JSON.stringify(spec.commandArgs)
        ) {
          instances[spec.instanceId] = {
            ...existing,
            config: {
              ...config,
              source: 'local',
              commandPath: spec.commandPath,
              commandArgs: spec.commandArgs,
            },
          };
          created.push(spec.instanceId);
          changed = true;
        }
        continue;
      }
      if (hasLocalAcpProvider(instances, spec)) continue;
      if (existing !== undefined) {
        // id 被别的 provider 占用（用户手工改过），不能覆盖。
        warnings.push(
          `T3 设置里的 provider id "${spec.instanceId}" 已被占用，无法为 ${agent} 自动创建本地 ACP provider；请在 T3 设置里手动添加 ${spec.commandPath}。`,
        );
        continue;
      }
      instances[spec.instanceId] = {
        driver: ACP_DRIVER,
        displayName: spec.displayName,
        enabled: true,
        config: {
          source: 'local',
          commandPath: spec.commandPath,
          commandArgs: spec.commandArgs,
        },
      };
      created.push(spec.instanceId);
      changed = true;
    } else if (existing !== undefined && isLocalAcpInstance(existing, spec)) {
      delete instances[spec.instanceId];
      changed = true;
    }
  }

  if (!changed) return { written: false, file, instances: created, warnings };

  doc.providerInstances = instances;
  writeJson(file, doc, 0o600);
  return { written: true, file, instances: created, warnings };
}

// T3 0.1.16 自带 Antigravity 内置驱动（driver: "antigravity"），但它默认是禁用
// 驱动，必须先有一个 enabled 的 providerInstance 才会出现在 Providers 里。
// 只要 PATH 上有可执行的 agy / antigravity，就在没有任何 antigravity 实例时
// 创建一个默认实例；已有的实例（用户登录方式、binaryPath、禁用状态、多账号）
// 一律不动，避免覆盖用户在 T3 里的配置。
const ANTIGRAVITY_DRIVER = 'antigravity';
const ANTIGRAVITY_INSTANCE_ID = 'antigravity';

function hasExecutableOnPath(names) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      try {
        fs.accessSync(path.join(dir, name), fs.constants.X_OK);
        return true;
      } catch {
        // 继续找
      }
    }
  }
  return false;
}

export function applyT3AntigravityProvider() {
  const file = t3SettingsFile();
  const warnings = [];
  const created = [];

  if (!hasExecutableOnPath(['agy', 'antigravity'])) {
    return { written: false, file, instances: created, warnings };
  }

  const fileExists = fs.existsSync(file);
  let doc = readJson(file, null);
  if (!isRecord(doc)) {
    if (fileExists) {
      warnings.push(`无法解析 T3 设置文件 ${file}，Antigravity provider 不会自动创建。`);
      return { written: false, file, instances: created, warnings };
    }
    doc = {};
  }

  const instances = isRecord(doc.providerInstances) ? doc.providerInstances : {};
  if (Object.values(instances).some((instance) => instance?.driver === ANTIGRAVITY_DRIVER)) {
    return { written: false, file, instances: created, warnings };
  }
  if (instances[ANTIGRAVITY_INSTANCE_ID] !== undefined) {
    warnings.push(
      `T3 设置里的 provider id "${ANTIGRAVITY_INSTANCE_ID}" 已被占用，无法自动启用 Antigravity 内置 provider；请在 T3 设置里手动添加。`,
    );
    return { written: false, file, instances: created, warnings };
  }

  instances[ANTIGRAVITY_INSTANCE_ID] = {
    driver: ANTIGRAVITY_DRIVER,
    displayName: 'Antigravity',
    enabled: true,
    config: {
      authMethod: 'oauth-personal',
    },
  };
  doc.providerInstances = instances;
  writeJson(file, doc, 0o600);
  created.push(ANTIGRAVITY_INSTANCE_ID);
  return { written: true, file, instances: created, warnings };
}
