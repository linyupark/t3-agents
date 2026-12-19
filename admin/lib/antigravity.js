import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJson, writeJson } from './store.js';

// Antigravity CLI（agy）的用户技能目录是 ~/.gemini/config/skills（CLI 专有技能）
// 和 manifest 里列出的额外目录。共享技能在 ~/.agents/skills；T3 的 Antigravity
// 驱动只扫描 profile 里的 config/skills.json（链接自 ~/.gemini/config/skills.json），
// 不会自动包含 ~/.agents/skills，所以 hub 把共享目录登记进全局 manifest。
// 保留用户已有的 entries / inherits 等内容，只补缺失的共享目录条目。

export function antigravitySkillsConfigFile() {
  return path.join(os.homedir(), '.gemini', 'config', 'skills.json');
}

export function antigravitySharedSkillsPath() {
  return path.join(os.homedir(), '.agents', 'skills');
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function expandHome(value, home) {
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(home, value.slice(2));
  }
  return value;
}

function samePath(entry, target, home) {
  let raw = '';
  if (typeof entry === 'string') raw = entry;
  else if (isRecord(entry) && typeof entry.path === 'string') raw = entry.path;
  if (!raw) return false;
  const expanded = expandHome(raw, home);
  if (!path.isAbsolute(expanded)) return false;
  return path.resolve(expanded) === path.resolve(target);
}

export function applyAntigravitySkillsConfig() {
  const file = antigravitySkillsConfigFile();
  const shared = antigravitySharedSkillsPath();
  const home = os.homedir();
  const warnings = [];
  const fileExists = fs.existsSync(file);

  let doc = readJson(file, null);
  if (!isRecord(doc)) {
    if (fileExists) {
      warnings.push(`无法解析 Antigravity 技能配置 ${file}，共享技能条目未写入。`);
      return { written: false, file, warnings };
    }
    doc = {};
  }

  let entries = [];
  if (doc.entries !== undefined) {
    if (!Array.isArray(doc.entries)) {
      warnings.push(`Antigravity 技能配置 ${file} 的 entries 不是数组，共享技能条目未写入。`);
      return { written: false, file, warnings };
    }
    entries = doc.entries;
  }

  if (entries.some((entry) => samePath(entry, shared, home))) {
    return { written: false, file, warnings };
  }

  doc.entries = [...entries, { path: shared }];
  writeJson(file, doc, 0o600);
  return { written: true, file, warnings };
}
