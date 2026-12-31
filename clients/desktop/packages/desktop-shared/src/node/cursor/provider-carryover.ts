import {
  discoverInheritedCursorCapabilities,
  emptyInheritedCursorCapabilities,
  type InheritedCursorCapabilities,
  type InheritedCursorRoots,
} from './inherited-capabilities';
import { constants as fsConstants } from 'node:fs';
import { access, readdir, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import {
  readClaudeEnabledPlugins,
  readClaudeMissingPluginInstalls,
} from '@canopy/execution-engine/node/claude/claude-enabled-plugins';
import {
  inheritedClaudePluginRefs,
  type InheritedPluginMarketplace,
} from './inherited-cursor-plugins';

export type CarryoverProvider = 'claude' | 'codex' | 'cursor';

export interface ProviderCarryoverSummary {
  provider: CarryoverProvider;
  skills: number;
  commands: number;
  plugins: number;
  attention: string[];
}

export interface CodexPluginListLike {
  marketplaces: ReadonlyArray<{
    plugins: ReadonlyArray<{
      installed?: boolean | null;
      enabled?: boolean | null;
    }>;
  }>;
}

export interface CodexSkillLike {
  name: string;
  enabled: boolean;
  scope?: string;
  pluginId?: string | null;
}

export interface CodexSkillErrorLike {
  path: string;
  message: string;
}

export interface CodexSkillsListLike {
  skills: readonly CodexSkillLike[];
  errors: readonly CodexSkillErrorLike[];
}

export interface ProviderCarryoverDependencies {
  roots: () => InheritedCursorRoots;
  listCodexPlugins: () => Promise<CodexPluginListLike>;
  listCodexSkills: () => Promise<CodexSkillsListLike>;
  marketplaces: () => Promise<readonly InheritedPluginMarketplace[]>;
}

const NO_ROOT = join(tmpdir(), 'canopy-provider-carryover', 'no-root');

function ownRoots(
  roots: InheritedCursorRoots,
  provider: 'claude' | 'codex',
): InheritedCursorRoots {
  return provider === 'claude'
    ? {
        userHome: NO_ROOT,
        claudeConfigDir: roots.claudeConfigDir,
        codexHome: NO_ROOT,
      }
    : {
        userHome: NO_ROOT,
        claudeConfigDir: NO_ROOT,
        codexHome: roots.codexHome,
      };
}

function claudePluginLabel(key: string): string {
  return `Claude Code plugin ${key}`;
}

async function missingClaudePlugins(
  claudeConfigDir: string,
): Promise<string[]> {
  return (await readClaudeMissingPluginInstalls(claudeConfigDir)).map(
    claudePluginLabel,
  );
}

async function countCursorPlugins(
  roots: InheritedCursorRoots,
  deps: ProviderCarryoverDependencies,
): Promise<{ plugins: number; attention: string[] }> {
  const missing = await missingClaudePlugins(roots.claudeConfigDir);
  const enabled = await readClaudeEnabledPlugins(roots.claudeConfigDir);
  if (!enabled || enabled.size === 0) return { plugins: 0, attention: missing };
  let marketplaces: readonly InheritedPluginMarketplace[];
  try {
    marketplaces = await deps.marketplaces();
  } catch {
    marketplaces = [];
  }
  const refs = inheritedClaudePluginRefs(
    marketplaces,
    { pluginRefs: [] },
    undefined,
    enabled,
  );
  return { plugins: refs.length, attention: missing };
}

async function discover(
  roots: InheritedCursorRoots,
): Promise<InheritedCursorCapabilities> {
  try {
    return await discoverInheritedCursorCapabilities(roots);
  } catch {
    return emptyInheritedCursorCapabilities();
  }
}

function attentionUnder(
  inherited: InheritedCursorCapabilities,
  under?: string,
): string[] {
  return inherited.skipped
    .map((entry) => entry.label)
    .filter(
      (label) =>
        under === undefined || label === under || label.startsWith(`${under}/`),
    );
}

function codexHomeSkillLabel(
  skillsRoot: string,
  skillPath: string,
): string | null {
  const rel = relative(skillsRoot, skillPath);
  if (
    rel === '' ||
    isAbsolute(rel) ||
    rel.startsWith('..') ||
    rel.includes(`..${sep}`)
  )
    return null;
  return `~/.codex/skills/${rel.split(sep).join('/')}`;
}

async function countCodexSkills(
  roots: InheritedCursorRoots,
  deps: ProviderCarryoverDependencies,
): Promise<{ skills: number; attention: string[] }> {
  try {
    const list = await deps.listCodexSkills();
    const skillsRoot = join(roots.codexHome, 'skills');
    const skills = list.skills.filter(
      (skill) =>
        skill.enabled &&
        (skill.scope === undefined || skill.scope === 'user') &&
        (skill.pluginId === undefined || skill.pluginId === null),
    ).length;
    const attention = list.errors
      .map((error) => codexHomeSkillLabel(skillsRoot, error.path))
      .filter((label): label is string => label !== null);
    return { skills, attention: Array.from(new Set(attention)) };
  } catch {
    return { skills: 0, attention: [] };
  }
}

async function countCodexPlugins(
  deps: ProviderCarryoverDependencies,
): Promise<number> {
  try {
    const list = await deps.listCodexPlugins();
    let count = 0;
    for (const marketplace of list.marketplaces)
      for (const plugin of marketplace.plugins)
        if (plugin.installed === true && plugin.enabled !== false) count += 1;
    return count;
  } catch {
    return 0;
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

async function countClaudeCommands(
  dir: string,
  label: string,
  attention: string[],
  depth = 0,
): Promise<number> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') attention.push(label);
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const entryPath = join(dir, entry.name);
    const entryLabel = `${label}/${entry.name.replace(/\.md$/, '')}`;
    let isDirectory = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        const target = await stat(entryPath);
        isDirectory = target.isDirectory();
        isFile = target.isFile();
      } catch {
        attention.push(entryLabel);
        continue;
      }
    }
    if (isDirectory) {
      if (depth < 8)
        count += await countClaudeCommands(
          entryPath,
          entryLabel,
          attention,
          depth + 1,
        );
      continue;
    }
    if (!isFile || !entry.name.endsWith('.md')) continue;
    try {
      await access(entryPath, fsConstants.R_OK);
      count += 1;
    } catch {
      attention.push(entryLabel);
    }
  }
  return count;
}

export async function summarizeProviderCarryover(
  provider: CarryoverProvider,
  deps: ProviderCarryoverDependencies,
): Promise<ProviderCarryoverSummary> {
  const roots = deps.roots();
  switch (provider) {
    case 'claude': {
      const own = await discover(ownRoots(roots, 'claude'));
      const attention = attentionUnder(own, '~/.claude/skills');
      const commands = await countClaudeCommands(
        join(roots.claudeConfigDir, 'commands'),
        '~/.claude/commands',
        attention,
      );
      attention.push(...(await missingClaudePlugins(roots.claudeConfigDir)));
      return {
        provider,
        skills: own.skills.length,
        commands,
        plugins:
          (await readClaudeEnabledPlugins(roots.claudeConfigDir))?.size ?? 0,
        attention,
      };
    }
    case 'codex': {
      const own = await discover(ownRoots(roots, 'codex'));
      const codexSkills = await countCodexSkills(roots, deps);
      return {
        provider,
        skills: codexSkills.skills,
        commands: 0,
        plugins: await countCodexPlugins(deps),
        attention: Array.from(
          new Set([
            ...attentionUnder(own, '~/.codex'),
            ...codexSkills.attention,
          ]),
        ),
      };
    }
    case 'cursor': {
      const inherited = await discover(roots);
      const cursorPlugins = await countCursorPlugins(roots, deps);
      return {
        provider,
        skills: inherited.skills.length,
        commands: inherited.commands.length,
        plugins: cursorPlugins.plugins,
        attention: [...attentionUnder(inherited), ...cursorPlugins.attention],
      };
    }
  }
}
