import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { BRAND } from '@canopy/brand/current';
import {
  CANOPY_COMPATIBILITY_VERSION,
  claudeModCodexWarning,
  comparePluginPaths,
  createGeneratedSkillName,
  normalizePluginCategory,
  parseFrontmatterAndBody,
  projectClaudePluginForCodex,
  projectClaudePluginMcpEnvironment,
  projectStandaloneMcpServersForCodex,
  type PluginFileContent,
  type ProjectClaudePluginForCodexInput,
} from '@canopy/plugin-interop';
import type {
  PluginDetails,
  PluginManifest,
} from '@canopy/execution-engine/types/plugins';
import { isPathInside } from '../lib/path-safety';
import { scanPluginDetails, scanPluginMods } from './plugin-scanner';
import {
  discoverPluginMarkdownMembers,
  discoverPluginSkills,
  normalizePaths,
  type ClaudeSkillSource,
  type ParsedFrontmatter,
} from './plugin-members';

export type { ClaudeSkillSource, ParsedFrontmatter } from './plugin-members';

export { CANOPY_COMPATIBILITY_VERSION, createGeneratedSkillName };
export const BUILTIN_APP_PLUGIN_NAME = 'builtin-app-plugin';

export interface ClaudeCommandSource {
  name: string;
  description: string;
  filePath: string;
}

export interface ClaudeAgentSource {
  name: string;
  description: string;
  filePath: string;
}

interface CompatibilitySidecar {
  canopyCompatibilityVersion: number;
  sourcePluginName: string;
  sourceVersion: string;
  sourceLastUpdatedAt: string;
}

export interface CodexCompatibilityFreshness {
  sourceVersion: string;
  sourceLastUpdatedAt: string;
  compatibilityVersion: number;
}

export interface CodexCompatibilityPluginResult {
  cacheDir: string;
  pluginName: string;
  category: string;
  warnings: string[];
  freshness: CodexCompatibilityFreshness;
}

export interface ClaudePluginCompatibilitySource {
  pluginName: string;
  pluginPath: string;
  marketplaceId: string;
  category: string;
  manifest: PluginManifest | null;
  rawManifest: Record<string, unknown>;
  skills: ClaudeSkillSource[];
  commands: ClaudeCommandSource[];
  agents: ClaudeAgentSource[];
  sourceVersion: string;
  sourceLastUpdatedAt: string;
  warnings: string[];
}

export interface AggregateSkillSource {
  name: string;
  description: string;
  sourceDir: string;
  skillMdPath: string;
}

export interface PluginProjectionPlan {
  generatedCommandNames: Map<string, string>;
  generatedAgentNames: Map<string, string>;
}

function safeReadText(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
}

function safeReadJson<T>(filePath: string): T | null {
  const raw = safeReadText(filePath);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function readFrontmatterValue<T>(content: string): T | null {
  const source = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1];
  if (source === undefined) return null;
  try {
    return yaml.load(source) as T;
  } catch {
    return null;
  }
}

function ensureDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true });
}

function setAside(target: string, destination: string): void {
  try {
    fs.renameSync(target, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error;
  }
}

function writeJsonFile(filePath: string, value: unknown): void {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
}

function writeProjectedFiles(
  root: string,
  files: ReadonlyMap<string, PluginFileContent>,
): void {
  for (const [relativePath, content] of Array.from(files.entries()).sort(
    ([left], [right]) => comparePluginPaths(left, right),
  )) {
    const destination = path.join(root, ...relativePath.split('/'));
    ensureDir(path.dirname(destination));
    fs.writeFileSync(destination, content);
  }
}

function readPluginFileMap(pluginPath: string): Map<string, PluginFileContent> {
  const files = new Map<string, PluginFileContent>();
  const walk = (directory: string): void => {
    for (const entry of fs
      .readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => comparePluginPaths(left.name, right.name))) {
      const entryPath = path.join(directory, entry.name);
      const stat = fs.lstatSync(entryPath);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        walk(entryPath);
      } else if (stat.isFile()) {
        const relativePath = path
          .relative(pluginPath, entryPath)
          .split(path.sep)
          .join('/');
        files.set(relativePath, new Uint8Array(fs.readFileSync(entryPath)));
      }
    }
  };
  const rootStat = fs.lstatSync(pluginPath);
  if (rootStat.isSymbolicLink()) {
    throw new Error(
      'Refusing Claude plugin compatibility projection through a symlinked source path.',
    );
  }
  walk(pluginPath);
  return files;
}

function collectRecursiveFiles(targetPath: string, files: string[]): void {
  if (!fs.existsSync(targetPath)) return;
  const stat = fs.lstatSync(targetPath);
  if (stat.isFile()) {
    files.push(targetPath);
    return;
  }
  if (!stat.isDirectory()) return;
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    collectRecursiveFiles(path.join(targetPath, entry.name), files);
  }
}

function collectFreshnessCandidatePaths(
  pluginPath: string,
  manifest: PluginManifest | null,
): string[] {
  const results = new Set<string>([
    path.join(pluginPath, '.claude-plugin', 'plugin.json'),
    path.join(pluginPath, 'skills'),
    path.join(pluginPath, 'commands'),
    path.join(pluginPath, 'agents'),
    path.join(pluginPath, 'references'),
    path.join(pluginPath, 'assets'),
    path.join(pluginPath, 'hooks'),
    path.join(pluginPath, '.mcp.json'),
    path.join(pluginPath, '.app.json'),
    path.join(pluginPath, 'index.md'),
    path.join(pluginPath, 'README.md'),
  ]);
  const manifestPaths = [
    ...normalizePaths(manifest?.skills),
    ...normalizePaths(manifest?.commands),
    ...normalizePaths(manifest?.agents),
    ...normalizePaths(
      typeof manifest?.hooks === 'string' || Array.isArray(manifest?.hooks)
        ? manifest.hooks
        : undefined,
    ),
    ...normalizePaths(
      typeof manifest?.mcpServers === 'string' ||
        Array.isArray(manifest?.mcpServers)
        ? manifest.mcpServers
        : undefined,
    ),
  ];
  for (const relativePath of manifestPaths) {
    const resolved = path.resolve(pluginPath, relativePath);
    const relative = path.relative(pluginPath, resolved);
    if (
      relative.length === 0 ||
      (!relative.startsWith('..') && !path.isAbsolute(relative))
    ) {
      results.add(resolved);
    }
  }
  return Array.from(results);
}

function computePathMtimeMs(targetPath: string): number {
  if (!fs.existsSync(targetPath)) return 0;
  const files: string[] = [];
  collectRecursiveFiles(targetPath, files);
  if (files.length === 0) return fs.lstatSync(targetPath).mtimeMs;
  let latest = 0;
  for (const filePath of files) {
    latest = Math.max(latest, fs.statSync(filePath).mtimeMs);
  }
  return latest;
}

function computePluginSourceLastUpdatedAt(
  pluginPath: string,
  manifest: PluginManifest | null,
): string {
  let latest = 0;
  for (const candidate of collectFreshnessCandidatePaths(
    pluginPath,
    manifest,
  )) {
    latest = Math.max(latest, computePathMtimeMs(candidate));
  }
  return new Date(latest > 0 ? latest : 0).toISOString();
}

function sidecarFilePath(cacheDir: string): string {
  return path.join(path.dirname(cacheDir), 'canopy-compatibility.json');
}

function cacheFreshnessMatches(
  cacheDir: string,
  freshness: CodexCompatibilityFreshness,
): boolean {
  if (!fs.existsSync(cacheDir)) return false;
  const sidecar = safeReadJson<CompatibilitySidecar>(sidecarFilePath(cacheDir));
  return (
    sidecar?.canopyCompatibilityVersion === freshness.compatibilityVersion &&
    sidecar.sourceVersion === freshness.sourceVersion &&
    sidecar.sourceLastUpdatedAt === freshness.sourceLastUpdatedAt
  );
}

function writeFreshnessSidecar(
  cacheDir: string,
  pluginName: string,
  freshness: CodexCompatibilityFreshness,
): void {
  writeJsonFile(sidecarFilePath(cacheDir), {
    canopyCompatibilityVersion: freshness.compatibilityVersion,
    sourcePluginName: pluginName,
    sourceVersion: freshness.sourceVersion,
    sourceLastUpdatedAt: freshness.sourceLastUpdatedAt,
  } satisfies CompatibilitySidecar);
}

function sanitizeKebab(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function pluginCacheParentDir(
  cacheRoot: string,
  marketplaceId: string,
  pluginName: string,
): string {
  return path.join(
    cacheRoot,
    sanitizeKebab(marketplaceId) || 'marketplace',
    sanitizeKebab(pluginName) || 'plugin',
  );
}

function freshnessKey(freshness: CodexCompatibilityFreshness): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        freshness.compatibilityVersion,
        freshness.sourceVersion,
        freshness.sourceLastUpdatedAt,
      ]),
    )
    .digest('hex')
    .slice(0, 16);
}

function touchKeyDir(keyDir: string): void {
  const now = new Date();
  try {
    fs.utimesSync(keyDir, now, now);
  } catch {}
}

const PUBLISH_RETRY_DELAYS_MS = [50, 100, 150, 200, 250] as const;
const PUBLISH_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

function publishBuild(
  tempDir: string,
  keyDir: string,
  freshness: CodexCompatibilityFreshness,
): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(tempDir, keyDir);
      return;
    } catch (error) {
      if (cacheFreshnessMatches(path.join(keyDir, 'local'), freshness)) return;
      const code = (error as NodeJS.ErrnoException | null)?.code;
      const delay = PUBLISH_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !PUBLISH_RETRY_CODES.has(String(code))) {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    }
  }
}

function aggregatePluginCacheDir(
  cacheRoot: string,
  selectionDigest: string,
): string {
  return path.join(cacheRoot, '_aggregate', selectionDigest, 'local');
}

function titleCaseKebab(value: string): string {
  return value
    .split(/[-_\s]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function missingOrReachedThroughLink(
  pluginPath: string,
  target: string,
): boolean {
  const segments = path.relative(pluginPath, target).split(path.sep);
  let current = pluginPath;
  for (const segment of segments) {
    current = path.join(current, segment);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function mcpConfigFileMap(
  source: ClaudePluginCompatibilitySource,
): Map<string, PluginFileContent> {
  const configured = source.manifest?.mcpServers;
  const relativePaths =
    typeof configured === 'string'
      ? [configured]
      : Array.isArray(configured)
        ? configured
        : configured
          ? []
          : ['.mcp.json'];
  const files = new Map<string, PluginFileContent>();
  for (const relativePath of relativePaths) {
    const resolved = path.resolve(source.pluginPath, relativePath);
    if (
      !isPathInside(source.pluginPath, resolved) ||
      missingOrReachedThroughLink(source.pluginPath, resolved)
    ) {
      continue;
    }
    const content = safeReadText(resolved);
    if (content === null) continue;
    const key = path
      .relative(source.pluginPath, resolved)
      .split(path.sep)
      .join('/');
    files.set(key, content);
  }
  return files;
}

function toInteropInput(
  source: ClaudePluginCompatibilitySource,
  files: ReadonlyMap<string, PluginFileContent>,
  pluginRoot?: string,
  qualifiedReferenceMap?: ReadonlyMap<string, string>,
  includeMcpServers?: boolean,
): ProjectClaudePluginForCodexInput {
  return {
    pluginName: source.pluginName,
    category: source.category,
    manifest: source.manifest,
    rawManifest: source.rawManifest,
    files,
    ...(pluginRoot ? { pluginRoot } : {}),
    ...(qualifiedReferenceMap ? { qualifiedReferenceMap } : {}),
    ...(includeMcpServers !== undefined ? { includeMcpServers } : {}),
  };
}

export function readClaudePluginCompatibilitySource(options: {
  pluginName: string;
  pluginPath: string;
  marketplaceId: string;
  category: string;
}): ClaudePluginCompatibilitySource {
  const manifest = safeReadJson<PluginManifest>(
    path.join(options.pluginPath, '.claude-plugin', 'plugin.json'),
  );
  const rawManifest =
    safeReadJson<Record<string, unknown>>(
      path.join(options.pluginPath, '.claude-plugin', 'plugin.json'),
    ) ?? {};
  const warnings: string[] = [];
  return {
    pluginName: options.pluginName,
    pluginPath: options.pluginPath,
    marketplaceId: options.marketplaceId,
    category: options.category,
    manifest,
    rawManifest,
    skills: discoverPluginSkills(options.pluginPath, manifest, warnings),
    commands: discoverPluginMarkdownMembers(
      options.pluginPath,
      manifest,
      'commands',
      warnings,
    ),
    agents: discoverPluginMarkdownMembers(
      options.pluginPath,
      manifest,
      'agents',
      warnings,
    ),
    warnings,
    sourceVersion:
      manifest?.version ??
      (typeof rawManifest.version === 'string'
        ? rawManifest.version
        : '0.0.0-compat'),
    sourceLastUpdatedAt: computePluginSourceLastUpdatedAt(
      options.pluginPath,
      manifest,
    ),
  };
}

export function buildProjectionPlan(
  source: ClaudePluginCompatibilitySource,
): PluginProjectionPlan {
  const usedNames = new Set(source.skills.map((skill) => skill.name));
  const generatedCommandNames = new Map<string, string>();
  for (const command of [...source.commands].sort((left, right) =>
    comparePluginPaths(left.filePath, right.filePath),
  )) {
    generatedCommandNames.set(
      command.name,
      createGeneratedSkillName(command.name, usedNames),
    );
  }
  const generatedAgentNames = new Map<string, string>();
  for (const agent of [...source.agents].sort((left, right) =>
    comparePluginPaths(left.filePath, right.filePath),
  )) {
    generatedAgentNames.set(
      agent.name,
      createGeneratedSkillName(agent.name, usedNames),
    );
  }
  return { generatedCommandNames, generatedAgentNames };
}

export function buildCodexQualifiedReferenceMap(
  sources: readonly ClaudePluginCompatibilitySource[],
): Map<string, string> {
  const result = new Map<string, string>();
  for (const source of sources) {
    const plan = buildProjectionPlan(source);
    for (const skill of source.skills) {
      result.set(
        `${source.pluginName}:${skill.name}`,
        `$${source.pluginName}:${skill.name}`,
      );
    }
    for (const command of source.commands) {
      const generated =
        plan.generatedCommandNames.get(command.name) ?? command.name;
      result.set(
        `${source.pluginName}:${command.name}`,
        `$${source.pluginName}:${generated}`,
      );
    }
    for (const agent of source.agents) {
      const generated = plan.generatedAgentNames.get(agent.name) ?? agent.name;
      result.set(
        `${source.pluginName}:${agent.name}`,
        `$${source.pluginName}:${generated}`,
      );
    }
  }
  return result;
}

export function ensureCodexCompatibleClaudePlugin(
  source: ClaudePluginCompatibilitySource,
  qualifiedReferenceMap: ReadonlyMap<string, string>,
  options: { cacheRoot: string; includeMcpServers?: boolean },
): CodexCompatibilityPluginResult & { extraEnv: Record<string, string> } {
  const parentDir = pluginCacheParentDir(
    options.cacheRoot,
    source.marketplaceId,
    source.pluginName,
  );
  const includeMcpServers = options.includeMcpServers !== false;
  const freshness: CodexCompatibilityFreshness = {
    sourceVersion: `${source.sourceVersion}:mcp-${String(includeMcpServers)}`,
    sourceLastUpdatedAt: source.sourceLastUpdatedAt,
    compatibilityVersion: CANOPY_COMPATIBILITY_VERSION,
  };
  const keyDir = path.join(parentDir, freshnessKey(freshness));
  const cacheDir = path.join(keyDir, 'local');
  if (cacheFreshnessMatches(cacheDir, freshness)) {
    touchKeyDir(keyDir);
    const extraEnv = includeMcpServers
      ? projectClaudePluginMcpEnvironment({
          pluginName: source.pluginName,
          manifest: source.manifest,
          files: mcpConfigFileMap(source),
          pluginRoot: cacheDir,
        })
      : {};
    return {
      cacheDir,
      pluginName: source.pluginName,
      category: normalizePluginCategory(source.category),
      warnings:
        scanPluginMods(source.pluginPath, source.manifest).length > 0
          ? [...source.warnings, claudeModCodexWarning(source.pluginName)]
          : [...source.warnings],
      freshness,
      extraEnv,
    };
  }
  const files = readPluginFileMap(source.pluginPath);
  const input = toInteropInput(
    source,
    files,
    cacheDir,
    qualifiedReferenceMap,
    includeMcpServers,
  );
  const extraEnv = includeMcpServers
    ? projectClaudePluginMcpEnvironment(input)
    : {};
  const projection = projectClaudePluginForCodex(input);
  const tempDir = path.join(parentDir, `.tmp-${randomUUID()}`);
  try {
    const tempCacheDir = path.join(tempDir, 'local');
    ensureDir(tempCacheDir);
    writeProjectedFiles(tempCacheDir, projection.files);
    writeFreshnessSidecar(tempCacheDir, source.pluginName, freshness);
    publishBuild(tempDir, keyDir, freshness);
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 });
    } catch {}
  }
  return {
    cacheDir,
    pluginName: source.pluginName,
    category: normalizePluginCategory(source.category),
    warnings: [...source.warnings, ...projection.warnings],
    freshness,
    extraEnv,
  };
}

function realFolder(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

function buildAggregateDigest(options: {
  pluginName: string;
  skills: readonly AggregateSkillSource[];
  mcpServers: Record<string, unknown>;
}): { selectionDigest: string; lastUpdatedAt: string } {
  const fingerprints: string[] = [];
  let latest = 0;
  for (const skill of options.skills) {
    const mtime = computePathMtimeMs(realFolder(skill.sourceDir));
    latest = Math.max(latest, mtime);
    fingerprints.push(
      `skill:${skill.name}:${skill.sourceDir}:${new Date(mtime).toISOString()}`,
    );
  }
  for (const serverName of Object.keys(options.mcpServers).sort()) {
    fingerprints.push(
      `mcp:${serverName}:${JSON.stringify(options.mcpServers[serverName])}`,
    );
  }
  return {
    selectionDigest: createHash('sha256')
      .update(['without .git', options.pluginName, ...fingerprints].join('\n'))
      .digest('hex')
      .slice(0, 16),
    lastUpdatedAt: new Date(latest > 0 ? latest : 0).toISOString(),
  };
}

function copyAggregateSkill(
  source: AggregateSkillSource,
  destinationDir: string,
  targetName: string,
): void {
  const sourceDir = realFolder(source.sourceDir);
  fs.cpSync(sourceDir, destinationDir, {
    recursive: true,
    filter: (from) => path.basename(from) !== '.git',
  });
  const skillPath = path.join(destinationDir, 'SKILL.md');
  if (!fs.existsSync(skillPath)) return;
  if (
    !isPathInside(sourceDir, fs.realpathSync(path.join(sourceDir, 'SKILL.md')))
  )
    return;
  const content = fs.readFileSync(skillPath, 'utf8');
  if (fs.lstatSync(skillPath).isSymbolicLink()) fs.rmSync(skillPath);
  const parsed = parseFrontmatterAndBody(content);
  const frontmatter = readFrontmatterValue<ParsedFrontmatter>(content) ?? {
    name: source.name,
    description: source.description,
  };
  const frontmatterText = yaml.dump(
    {
      name: targetName,
      description: frontmatter.description?.trim() ?? source.description,
    },
    { lineWidth: -1, noRefs: true },
  );
  const projected = `---\n${frontmatterText}---\n${parsed.body}`;
  fs.writeFileSync(skillPath, projected, 'utf8');
}

function buildCompatibilityReadme(
  pluginName: string,
  projectedSkills: readonly string[],
): string {
  const lines = [
    '# Generated Codex Plugin',
    '',
    `This plugin is generated by Canopy compatibility rework for \`${pluginName}\`.`,
    '',
    '## Projected Skills',
    '',
  ];
  if (projectedSkills.length === 0) {
    lines.push('No skills were projected for this plugin.', '');
  } else {
    for (const skillName of projectedSkills) lines.push(`- \`${skillName}\``);
    lines.push('');
  }
  lines.push('## Compatibility Notes', '', 'No compatibility notes.', '');
  return lines.join('\n');
}

export function ensureAggregateCodexCompatiblePlugin(options: {
  cacheRoot: string;
  pluginName: string;
  category: string;
  skills: readonly AggregateSkillSource[];
  mcpServers: Record<string, unknown>;
}): CodexCompatibilityPluginResult & { extraEnv: Record<string, string> } {
  const digest = buildAggregateDigest(options);
  const cacheDir = aggregatePluginCacheDir(
    options.cacheRoot,
    digest.selectionDigest,
  );
  const freshness: CodexCompatibilityFreshness = {
    sourceVersion: digest.selectionDigest,
    sourceLastUpdatedAt: digest.lastUpdatedAt,
    compatibilityVersion: CANOPY_COMPATIBILITY_VERSION,
  };
  const mcpProjection = projectStandaloneMcpServersForCodex({
    pluginName: options.pluginName,
    mcpServers: options.mcpServers,
  });
  if (cacheFreshnessMatches(cacheDir, freshness)) {
    return {
      cacheDir,
      pluginName: options.pluginName,
      category: normalizePluginCategory(options.category),
      warnings: [],
      freshness,
      extraEnv: mcpProjection.extraEnv,
    };
  }
  const keyDir = path.dirname(cacheDir);
  const tempDir = path.join(path.dirname(keyDir), `.tmp-${randomUUID()}`);
  try {
    const buildDir = path.join(tempDir, 'new', 'local');
    ensureDir(buildDir);
    const usedNames = new Set<string>();
    const projectedSkills: string[] = [];
    for (const skill of options.skills) {
      const targetName = createGeneratedSkillName(skill.name, usedNames);
      copyAggregateSkill(
        skill,
        path.join(buildDir, 'skills', targetName),
        targetName,
      );
      projectedSkills.push(targetName);
    }
    if (Object.keys(mcpProjection.config).length > 0) {
      writeJsonFile(path.join(buildDir, '.mcp.json'), {
        mcpServers: mcpProjection.config,
      });
    }
    writeJsonFile(path.join(buildDir, '.codex-plugin', 'plugin.json'), {
      name: options.pluginName,
      version: digest.selectionDigest,
      description: `${BRAND.displayName}-generated Codex compatibility bundle.`,
      author: { name: BRAND.displayName },
      skills: projectedSkills.length > 0 ? './skills/' : undefined,
      mcpServers:
        Object.keys(mcpProjection.config).length > 0
          ? './.mcp.json'
          : undefined,
      interface: {
        displayName: titleCaseKebab(options.pluginName),
        shortDescription: `Generated compatibility bundle for ${BRAND.displayName} selections.`,
        category: normalizePluginCategory(options.category),
        developerName: BRAND.displayName,
      },
    });
    fs.writeFileSync(
      path.join(buildDir, 'README.md'),
      buildCompatibilityReadme(options.pluginName, projectedSkills),
      'utf8',
    );
    writeFreshnessSidecar(buildDir, options.pluginName, freshness);
    if (fs.existsSync(keyDir) && !cacheFreshnessMatches(cacheDir, freshness))
      setAside(keyDir, path.join(tempDir, 'old'));
    publishBuild(path.join(tempDir, 'new'), keyDir, freshness);
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 });
    } catch {}
  }
  return {
    cacheDir,
    pluginName: options.pluginName,
    category: normalizePluginCategory(options.category),
    warnings: mcpProjection.warnings,
    freshness,
    extraEnv: mcpProjection.extraEnv,
  };
}

export interface CodexPluginMaterializationPlugin {
  pluginName: string;
  pluginPath: string;
  marketplaceId: string;
  category: string;
  provider: 'claude' | 'codex';
  mode: 'native' | 'compat';
  removeMcpServers: boolean;
  includeMcpServers?: boolean;
  scanDetails?: boolean;
}

export interface CodexPluginMaterializationSkill {
  name: string;
  description: string;
  sourceDir: string;
  skillMdPath: string;
}

export interface MaterializedCodexPlugin {
  pluginName: string;
  category: string;
  cacheDir: string;
  details?: PluginDetails;
}

export interface CodexPluginMaterializationResult {
  selectedPlugins: MaterializedCodexPlugin[];
  warnings: string[];
}

export interface CodexCompatibleCapabilitiesInput {
  readonly cacheRoot: string;
  readonly plugins: readonly CodexPluginMaterializationPlugin[];
  readonly skills: readonly CodexPluginMaterializationSkill[];
}

export function buildCodexCompatibleCapabilities(
  request: CodexCompatibleCapabilitiesInput,
): CodexPluginMaterializationResult {
  const warnings: string[] = [];
  const selectedPlugins: MaterializedCodexPlugin[] = [];

  const compatibilityPlugins = request.plugins.filter(
    (plugin) => !(plugin.provider === 'codex' && plugin.mode === 'native'),
  );
  if (compatibilityPlugins.length > 0) {
    const sources = compatibilityPlugins.map((plugin) => ({
      plugin,
      source: readClaudePluginCompatibilitySource({
        pluginName: plugin.pluginName,
        pluginPath: plugin.pluginPath,
        marketplaceId: plugin.marketplaceId,
        category: plugin.category,
      }),
    }));
    const qualifiedReferenceMap = buildCodexQualifiedReferenceMap(
      sources.map(({ source }) => source),
    );
    for (const { plugin, source } of sources) {
      const compatiblePlugin = ensureCodexCompatibleClaudePlugin(
        source,
        qualifiedReferenceMap,
        {
          cacheRoot: request.cacheRoot,
          includeMcpServers: plugin.includeMcpServers === true,
        },
      );
      selectedPlugins.push({
        pluginName: compatiblePlugin.pluginName,
        category: compatiblePlugin.category,
        cacheDir: compatiblePlugin.cacheDir,
        ...(plugin.scanDetails
          ? {
              details: scanPluginDetails(compatiblePlugin.cacheDir, {
                manifestKind: 'codex',
              }),
            }
          : {}),
      });
      warnings.push(...compatiblePlugin.warnings);
    }
  }

  if (request.skills.length > 0) {
    const aggregatePlugin = ensureAggregateCodexCompatiblePlugin({
      cacheRoot: request.cacheRoot,
      pluginName: BUILTIN_APP_PLUGIN_NAME,
      category: 'Development',
      skills: request.skills.map<AggregateSkillSource>((skill) => ({
        name: skill.name,
        description: skill.description,
        sourceDir: skill.sourceDir,
        skillMdPath: skill.skillMdPath,
      })),
      mcpServers: {},
    });
    selectedPlugins.push({
      pluginName: aggregatePlugin.pluginName,
      category: aggregatePlugin.category,
      cacheDir: aggregatePlugin.cacheDir,
    });
    warnings.push(...aggregatePlugin.warnings);
  }

  return { selectedPlugins, warnings };
}
