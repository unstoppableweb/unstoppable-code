import { join } from 'node:path';
import {
  assignCursorInvocationIds,
  cursorInvocationKey,
  cursorLoadsPluginMemberKind,
  inheritedCursorEntryLabel,
  renderCursorCommandMarkdown,
  sortCursorPluginMembers,
  type CursorCapabilityProjection,
  type CursorInvocationSource,
} from '@canopy/desktop-shared/lib/cursor-capabilities';
import type { InheritedCursorCapabilities } from '@canopy/desktop-shared/node/cursor/inherited-capabilities';
import {
  discoverPluginCommandSources,
  discoverPluginSkills,
  type ClaudeSkillSource,
  type PluginCommandSource,
} from '@canopy/execution-engine/node/plugins/plugin-members';
import {
  readPluginJson,
  readPluginManifest,
  scanPluginMods,
} from '@canopy/execution-engine/node/plugins/plugin-scanner';
import type { PluginManifest } from '@canopy/execution-engine/types/plugins';
import { parseFrontmatterAndBody } from '@canopy/plugin-interop';

export interface CursorPluginSource {
  readonly pluginPath: string;
  readonly pluginName: string;
  readonly marketplaceId: string;
  readonly provider: 'claude' | 'codex';
}

function loadPluginManifest(
  pluginPath: string,
  provider: CursorPluginSource['provider'],
): PluginManifest | null {
  return readPluginManifest(provider, (relativePath) =>
    readPluginJson(join(pluginPath, relativePath)),
  );
}

export type CursorPluginMember =
  | { kind: 'plugin_skill'; name: string; skill: ClaudeSkillSource }
  | { kind: 'plugin_command'; name: string; command: PluginCommandSource };

export function discoverCursorPluginMembers(
  pluginPath: string,
  provider: CursorPluginSource['provider'],
  warnings?: string[],
): CursorPluginMember[] {
  const manifest = loadPluginManifest(pluginPath, provider);
  const members: CursorPluginMember[] = discoverPluginSkills(
    pluginPath,
    manifest,
    warnings,
  ).map((skill) => ({ kind: 'plugin_skill', name: skill.name, skill }));
  if (cursorLoadsPluginMemberKind(provider, 'commands'))
    for (const command of discoverPluginCommandSources(
      pluginPath,
      manifest,
      warnings,
    ))
      members.push({ kind: 'plugin_command', name: command.name, command });
  return sortCursorPluginMembers(members);
}

export function buildCursorCapabilityProjection(
  standaloneSkills: readonly {
    ref: { sourceId: string; skillName: string };
    sourceDir: string;
    description: string;
    userInvocable?: boolean;
  }[],
  plugins: readonly CursorPluginSource[],
  pluginsWithMcpServers: ReadonlySet<string>,
  cursorNotices: string[],
  warnings: string[],
  inherited?: InheritedCursorCapabilities,
  additionalPluginMembers?: ReadonlySet<string>,
): CursorCapabilityProjection {
  const sources: CursorInvocationSource[] = [];
  const skills: {
    source: CursorInvocationSource;
    sourceDir: string;
    description: string;
    label: string;
    userInvocable: boolean;
  }[] = [];
  const commands: {
    source: CursorInvocationSource;
    markdown: (id: string) => string;
    description: string;
    label: string;
  }[] = [];
  for (const skill of standaloneSkills) {
    const source: CursorInvocationSource = { kind: 'skill', ...skill.ref };
    sources.push(source);
    skills.push({
      source,
      sourceDir: skill.sourceDir,
      description: skill.description,
      label: skill.ref.skillName,
      userInvocable: skill.userInvocable !== false,
    });
  }
  for (const plugin of plugins) {
    const memberWarnings: string[] = [];
    const members = discoverCursorPluginMembers(
      plugin.pluginPath,
      plugin.provider,
      memberWarnings,
    );
    warnings.push(...memberWarnings);
    cursorNotices.push(...memberWarnings);
    if (
      scanPluginMods(
        plugin.pluginPath,
        loadPluginManifest(plugin.pluginPath, plugin.provider),
      ).length > 0
    ) {
      cursorNotices.push(
        `Plugin "${plugin.pluginName}" has a mod. Its mod runs in Claude chats only.`,
      );
    }
    for (const member of members) {
      const source: CursorInvocationSource = {
        kind: member.kind,
        marketplaceId: plugin.marketplaceId,
        pluginName: plugin.pluginName,
        memberName: member.name,
      };
      sources.push(source);
      const label = `${plugin.pluginName}:${member.name}`;
      if (member.kind === 'plugin_skill') {
        skills.push({
          source,
          sourceDir: member.skill.sourceDir,
          description: member.skill.description,
          label,
          userInvocable: member.skill.metadata['user-invocable'] !== false,
        });
        continue;
      }
      const { command } = member;
      const body = parseFrontmatterAndBody(command.content).body;
      commands.push({
        source,
        markdown: (id) =>
          renderCursorCommandMarkdown({
            id,
            description: command.description,
            body,
          }),
        description: command.description,
        label,
      });
    }
    if (
      !pluginsWithMcpServers.has(plugin.pluginPath) &&
      !additionalPluginMembers?.has(plugin.pluginPath) &&
      members.length === 0 &&
      memberWarnings.length === 0
    ) {
      cursorNotices.push(
        `Plugin "${plugin.pluginName}" in marketplace "${plugin.marketplaceId}" declares no MCP servers, skills, or commands, so it adds nothing to a Cursor session.`,
      );
    }
  }
  const selectedSkillDirs = new Set(skills.map((skill) => skill.sourceDir));
  for (const skill of inherited?.skills ?? []) {
    if (selectedSkillDirs.has(skill.sourceDir)) continue;
    const source =
      skill.plugin === undefined
        ? ({
            kind: 'inherited_skill',
            origin: skill.origin,
            name: skill.name,
          } satisfies CursorInvocationSource)
        : ({
            kind: 'inherited_skill',
            origin: skill.origin,
            name: skill.name,
            plugin: skill.plugin,
          } satisfies CursorInvocationSource);
    sources.push(source);
    skills.push({
      source,
      sourceDir: skill.sourceDir,
      description: skill.description,
      label: inheritedCursorEntryLabel(source),
      userInvocable: skill.userInvocable,
    });
  }
  for (const command of inherited?.commands ?? []) {
    const source =
      command.plugin === undefined
        ? ({
            kind: 'inherited_command',
            origin: command.origin,
            name: command.name,
          } satisfies CursorInvocationSource)
        : ({
            kind: 'inherited_command',
            origin: command.origin,
            name: command.name,
            plugin: command.plugin,
          } satisfies CursorInvocationSource);
    sources.push(source);
    commands.push({
      source,
      markdown: () => command.markdown,
      description: command.description,
      label: inheritedCursorEntryLabel(source),
    });
  }
  const ids = assignCursorInvocationIds(sources);
  const idFor = (source: CursorInvocationSource): string =>
    ids.get(cursorInvocationKey(source)) ?? '';
  return {
    skills: skills.map((skill) => ({
      id: idFor(skill.source),
      source: skill.source,
      sourceDir: skill.sourceDir,
      description: skill.description,
      label: skill.label,
      userInvocable: skill.userInvocable,
    })),
    commands: commands.map((command) => {
      const id = idFor(command.source);
      return {
        id,
        markdown: command.markdown(id),
        source: command.source,
        description: command.description,
        label: command.label,
      };
    }),
  };
}
