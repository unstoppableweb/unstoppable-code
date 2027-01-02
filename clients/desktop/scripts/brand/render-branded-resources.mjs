#!/usr/bin/env node

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCliEntrypoint } from './is-cli-entrypoint.mjs';
import { loadBrand, repoRoot } from './load-brand.mjs';
import { renderBrandedPlugins } from './render-branded-plugins.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..', '..');

function toJsIdentifier(value) {
  return value
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part, index) =>
      index === 0 ? part : `${part.charAt(0).toUpperCase()}${part.slice(1)}`,
    )
    .join('');
}

export function replaceTokens(content, brand) {
  const primaryEnv = brand.environment.prefixes[0];
  const primaryConfigFile = brand.storage.configFileNames[0];
  const primaryProjectDir = brand.storage.projectConfigDirNames[0];
  const namespace = brand.tools.namespace;
  const expressionRoot = toJsIdentifier(brand.internalName);
  const reportActionId = 'pipeline-report';
  const outputVariableName = 'brandOutput';
  return content
    .replaceAll('{{BRAND_DISPLAY_NAME}}', brand.displayName)
    .replaceAll('{{BRAND_SERVER_DISPLAY_NAME}}', brand.serverDisplayName)
    .replaceAll('{{BRAND_CLI_NAME}}', brand.cliName)
    .replaceAll('{{BRAND_INTERNAL_NAME}}', brand.internalName)
    .replaceAll('{{BRAND_CONFIG_FILE}}', primaryConfigFile)
    .replaceAll('{{BRAND_PROJECT_CONFIG_DIR}}', primaryProjectDir)
    .replaceAll('{{BRAND_ENV_PREFIX}}', primaryEnv)
    .replaceAll(
      '{{BRAND_GET_SCRIPT_OUTPUT_CLAUDE_TOOL}}',
      `mcp__${namespace}__GetScriptOutput`,
    )
    .replaceAll(
      '{{BRAND_GET_SCRIPT_OUTPUT_CODEX_TOOL}}',
      `${namespace}_get_script_output`,
    )
    .replaceAll(
      '{{BRAND_WATCH_COMMAND_CLAUDE_TOOL}}',
      `mcp__${namespace}__WatchCommand`,
    )
    .replaceAll(
      '{{BRAND_WATCH_COMMAND_CODEX_TOOL}}',
      `${namespace}_watch_command`,
    )
    .replaceAll('{{BRAND_EXPRESSION_ROOT}}', expressionRoot)
    .replaceAll('{{BRAND_REPORT_ACTION_ID}}', reportActionId)
    .replaceAll('{{BRAND_OUTPUT_VARIABLE_NAME}}', outputVariableName);
}

function replacePathTokens(value, brand) {
  return replaceTokens(value, brand);
}

export function renderResourceFile(sourcePath, targetPath, brand) {
  const raw = readFileSync(sourcePath);
  const decoded = raw.toString('utf8');
  if (Buffer.compare(Buffer.from(decoded, 'utf8'), raw) === 0) {
    writeFileSync(targetPath, replaceTokens(decoded, brand), 'utf8');
    return;
  }
  writeFileSync(targetPath, raw);
}

function copyWithTokens(sourceDir, targetDir, brand) {
  mkdirSync(targetDir, { recursive: true });
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const sourcePath = join(sourceDir, entry.name);
    const targetPath = join(targetDir, replacePathTokens(entry.name, brand));
    if (entry.isDirectory()) {
      copyWithTokens(sourcePath, targetPath, brand);
      continue;
    }
    if (entry.isFile()) {
      renderResourceFile(sourcePath, targetPath, brand);
    }
  }
}

export function renderBrandedPipelines(brand, targetDir, options = {}) {
  const sourceResources =
    options.sourceResources ??
    join(repoRoot, 'packages', 'desktop-shared', 'resources');
  rmSync(targetDir, { recursive: true, force: true });
  copyWithTokens(join(sourceResources, 'pipelines'), targetDir, brand);
}

export function renderBrandedSkills(brand, targetDir, options = {}) {
  const sourceSkillTemplates =
    options.sourceSkillTemplates ?? join(repoRoot, 'brand-templates', 'skills');
  const sourceBrandSkills =
    options.sourceBrandSkills ?? join(repoRoot, 'brands', brand.id, 'skills');
  if (existsSync(sourceSkillTemplates)) {
    copyWithTokens(sourceSkillTemplates, targetDir, brand);
  }
  if (existsSync(sourceBrandSkills)) {
    copyWithTokens(sourceBrandSkills, targetDir, brand);
  }
}

function snapshotBuiltActionOutputs(targetResources) {
  const actionsDir = join(targetResources, 'actions');
  const snapshots = new Map();
  if (!existsSync(actionsDir)) {
    return snapshots;
  }

  for (const entry of readdirSync(actionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const actionDir = join(actionsDir, entry.name);
    const files = new Map();
    for (const fileName of ['index.js', 'index.js.map']) {
      const filePath = join(actionDir, fileName);
      if (existsSync(filePath)) {
        files.set(fileName, readFileSync(filePath));
      }
    }
    if (files.size > 0) {
      snapshots.set(entry.name, files);
    }
  }

  return snapshots;
}

function restoreBuiltActionOutputs(targetResources, snapshots) {
  const actionsDir = join(targetResources, 'actions');
  for (const [actionName, files] of snapshots) {
    const actionDir = join(actionsDir, actionName);
    if (!existsSync(join(actionDir, 'action.yml'))) {
      continue;
    }
    for (const [fileName, content] of files) {
      const targetPath = join(actionDir, fileName);
      if (!existsSync(targetPath)) {
        writeFileSync(targetPath, content);
      }
    }
  }
}

export function renderBrandedResources(brand, options = {}) {
  const sourceResources =
    options.sourceResources ??
    join(repoRoot, 'packages', 'desktop-shared', 'resources');
  const sourceSkillTemplates =
    options.sourceSkillTemplates ?? join(repoRoot, 'brand-templates', 'skills');
  const sourceBrandSkills =
    options.sourceBrandSkills ?? join(repoRoot, 'brands', brand.id, 'skills');
  const sourcePluginTemplates =
    options.sourcePluginTemplates ??
    join(repoRoot, 'brand-templates', 'plugins');
  const sourceBrandPlugins =
    options.sourceBrandPlugins ?? join(repoRoot, 'brands', brand.id, 'plugins');
  const sourcePreparedPluginTemplates =
    options.sourcePreparedPluginTemplates ??
    join(repoRoot, 'brand-templates', 'prepared-plugins');
  const sourceBrandPreparedPlugins =
    options.sourceBrandPreparedPlugins ??
    join(repoRoot, 'brands', brand.id, 'prepared-plugins');
  const targetResources =
    options.targetResources ??
    join(repoRoot, '.cache', 'brand', brand.id, 'resources');
  if (
    !existsSync(sourceResources) ||
    !statSync(sourceResources).isDirectory()
  ) {
    throw new Error(`Resource source directory not found: ${sourceResources}`);
  }
  const builtActionOutputs = snapshotBuiltActionOutputs(targetResources);
  mkdirSync(dirname(targetResources), { recursive: true });
  const stagingResources = mkdtempSync(`${targetResources}.staging-`);
  try {
    for (const entry of readdirSync(sourceResources, { withFileTypes: true })) {
      if (entry.name === 'skills') {
        throw new Error(
          'Bundled skills must live under brand-templates/skills or brands/<id>/skills',
        );
      }
      const sourcePath = join(sourceResources, entry.name);
      const targetPath = join(stagingResources, entry.name);
      if (entry.isDirectory()) {
        copyWithTokens(sourcePath, targetPath, brand);
      } else if (entry.isFile()) {
        renderResourceFile(sourcePath, targetPath, brand);
      }
    }
    renderBrandedSkills(brand, join(stagingResources, 'skills'), {
      sourceSkillTemplates,
      sourceBrandSkills,
    });
    renderBrandedPlugins(brand, {
      targetResources: stagingResources,
      replaceTokens,
      sourcePluginTemplates,
      sourceBrandPlugins,
      sourcePreparedPluginTemplates,
      sourceBrandPreparedPlugins,
    });
    restoreBuiltActionOutputs(stagingResources, builtActionOutputs);
    replaceTree(stagingResources, targetResources);
  } finally {
    rmSync(stagingResources, { recursive: true, force: true });
  }
  return targetResources;
}

function replaceTree(sourceDir, targetDir) {
  const existing = lstatSync(targetDir, { throwIfNoEntry: false });
  if (!existing?.isDirectory()) {
    if (existing) {
      rmSync(targetDir, { recursive: true, force: true });
    }
    try {
      renameSync(sourceDir, targetDir);
      return;
    } catch (error) {
      if (error?.code !== 'ENOTEMPTY' && error?.code !== 'EEXIST') {
        throw error;
      }
    }
  }
  const entries = readdirSync(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    const sourcePath = join(sourceDir, entry.name);
    const targetPath = join(targetDir, entry.name);
    if (entry.isDirectory()) {
      replaceTree(sourcePath, targetPath);
      continue;
    }
    if (lstatSync(targetPath, { throwIfNoEntry: false })?.isDirectory()) {
      rmSync(targetPath, { recursive: true, force: true });
    }
    renameSync(sourcePath, targetPath);
  }
  const kept = new Set(entries.map((entry) => entry.name));
  for (const name of readdirSync(targetDir)) {
    if (!kept.has(name)) {
      rmSync(join(targetDir, name), { recursive: true, force: true });
    }
  }
}

if (isCliEntrypoint(import.meta.url)) {
  const brandArgIndex = process.argv.indexOf('--brand');
  const brandId =
    brandArgIndex >= 0
      ? process.argv[brandArgIndex + 1]
      : (process.env.CANOPY_BRAND ?? 'canopy');
  const brand = loadBrand(brandId, { repoRoot: root });
  const output = renderBrandedResources(brand);
  process.stdout.write(`Rendered ${brand.id} resources at ${output}\n`);
}
