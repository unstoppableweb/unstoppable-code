import {
  getProviderForModel,
  type AgentProviderType,
  type ChatModel,
  type ChatTabPluginSelections,
  type ModelHarness,
  type InvocableInventoryEnableRef,
  type InvocableInventoryEntry,
  type SlashCommandData,
  type WorktreeDiscovery,
} from '../types';
import type { CollectionConfig } from '../types/collections';

export type SlashInventoryCommand = SlashCommandData & {
  data?: unknown;
  category?: string;
};

export interface CollectionEnabledRefs {
  skillRefs: { sourceId: string; skillName: string }[];
  pluginRefs: { marketplaceId: string; pluginName: string }[];
}

export interface BuildSlashInventoryCommandsParams {
  entries: InvocableInventoryEntry[];
  discoveredCommands: SlashCommandData[];
  selections: ChatTabPluginSelections | undefined;
  collectionRefs?: CollectionEnabledRefs;
  isDiscovering: boolean;
}

export interface SlashInventoryCommandLists {
  discoveredCommands: SlashCommandData[];
  promotedInventoryCommands: SlashInventoryCommand[];
  availableInventoryCommands: SlashInventoryCommand[];
}

function skillRefKey(ref: { sourceId: string; skillName: string }): string {
  return `${ref.sourceId}/${ref.skillName}`;
}

function pluginRefKey(ref: {
  marketplaceId: string;
  pluginName: string;
}): string {
  return `${ref.marketplaceId}/${ref.pluginName}`;
}

function isEntryEnabled(
  entry: InvocableInventoryEntry,
  enabledSkillKeys: ReadonlySet<string>,
  enabledPluginKeys: ReadonlySet<string>,
): boolean {
  const ref = entry.enableRef;
  if (ref.kind === 'none') return true;
  if (ref.kind === 'skill') {
    return enabledSkillKeys.has(skillRefKey(ref));
  }
  return enabledPluginKeys.has(pluginRefKey(ref));
}

function entrySortKey(entry: InvocableInventoryEntry): string {
  const ref = entry.enableRef;
  const refKey =
    ref.kind === 'none'
      ? `inherited:${entry.sourceLabel ?? ''}`
      : ref.kind === 'plugin'
        ? `plugin:${ref.marketplaceId}/${ref.pluginName}`
        : `skill:${ref.sourceId}/${ref.skillName}`;
  return `${refKey}::${entry.name}::${entry.invocationKey}`;
}

function toInventoryCommand(
  entry: InvocableInventoryEntry,
  section: 'discovered' | 'available',
): SlashInventoryCommand {
  const displayName =
    entry.kind === 'plugin_command' &&
    entry.enableRef.kind === 'plugin' &&
    (entry.provider === 'claude' || entry.provider === 'ollama') &&
    !entry.name.includes(':') &&
    entry.displayName === `/${entry.name}`
      ? `/${entry.enableRef.pluginName}:${entry.name}`
      : entry.displayName;
  const command: SlashInventoryCommand = {
    name: entry.name,
    description: entry.description,
    displayName,
    insertText: entry.insertText,
    section,
    inventoryEntry: entry,
    data: entry,
  };
  if (entry.sourceLabel) {
    command.category = entry.sourceLabel;
  }
  return command;
}

function normalizedCommandToken(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.replace(/^[/\$]/, '').toLowerCase();
}

function normalizedSyntheticSelectedSkillToken(
  value: string | undefined,
): string | null {
  const token = normalizedCommandToken(value);
  if (!token) return null;
  const separator = token.indexOf(':');
  if (separator <= 0) return null;
  const namespace = token.slice(0, separator);
  if (!namespace.endsWith('-chat-skills')) return null;
  return token.slice(separator + 1) || null;
}

function pluginMemberIdentity(entry: InvocableInventoryEntry): string | null {
  const ref = entry.enableRef;
  if (
    ref.kind !== 'plugin' ||
    (entry.kind !== 'plugin_skill' && entry.kind !== 'plugin_command')
  )
    return null;
  const owner = ref.pluginName.toLowerCase();
  const token = normalizedCommandToken(entry.name);
  if (!token) return null;
  const member = token.startsWith(`${owner}:`)
    ? token.slice(owner.length + 1)
    : token;
  return JSON.stringify([ref.marketplaceId, owner, member]);
}

export function buildSlashInventoryCommands(
  params: BuildSlashInventoryCommandsParams,
): SlashInventoryCommandLists {
  const {
    entries,
    discoveredCommands,
    selections,
    collectionRefs,
    isDiscovering,
  } = params;

  if (isDiscovering) {
    return {
      discoveredCommands,
      promotedInventoryCommands: [],
      availableInventoryCommands: [],
    };
  }

  const enabledSkillKeys = new Set<string>();
  const enabledPluginKeys = new Set<string>();
  for (const ref of selections?.skillRefs ?? []) {
    enabledSkillKeys.add(skillRefKey(ref));
  }
  for (const ref of selections?.pluginRefs ?? []) {
    enabledPluginKeys.add(pluginRefKey(ref));
  }
  for (const ref of collectionRefs?.skillRefs ?? []) {
    enabledSkillKeys.add(skillRefKey(ref));
  }
  for (const ref of collectionRefs?.pluginRefs ?? []) {
    enabledPluginKeys.add(pluginRefKey(ref));
  }

  const pluginAliasOwners = new Map<string, Set<string>>();
  for (const entry of entries) {
    const identity = pluginMemberIdentity(entry);
    const ref = entry.enableRef;
    if (!identity || ref.kind !== 'plugin') continue;
    for (const value of [
      entry.name,
      entry.displayName,
      entry.insertText,
      entry.invocationKey,
    ]) {
      const token = normalizedCommandToken(value);
      if (!token) continue;
      const aliases = token.includes(':')
        ? [token]
        : [`${ref.pluginName.toLowerCase()}:${token}`];
      for (const alias of aliases) {
        const owners = pluginAliasOwners.get(alias) ?? new Set<string>();
        owners.add(identity);
        pluginAliasOwners.set(alias, owners);
      }
    }
  }
  const claimedPluginMembers = new Set<string>();
  for (const command of discoveredCommands) {
    const tokens = [command.name, command.displayName, command.insertText]
      .map(normalizedCommandToken)
      .filter((token): token is string => token !== null);
    for (const token of tokens) {
      const owners = pluginAliasOwners.get(token);
      if (owners?.size === 1) {
        owners.forEach((identity) => {
          claimedPluginMembers.add(identity);
        });
      }
    }
  }

  const discoveredKeys = new Set<string>();
  for (const cmd of discoveredCommands) {
    for (const key of [
      normalizedCommandToken(cmd.name),
      normalizedCommandToken(cmd.displayName),
      normalizedCommandToken(cmd.insertText),
      normalizedSyntheticSelectedSkillToken(cmd.name),
      normalizedSyntheticSelectedSkillToken(cmd.displayName),
      normalizedSyntheticSelectedSkillToken(cmd.insertText),
    ]) {
      if (key) {
        discoveredKeys.add(key);
      }
    }
  }

  const inheritedRank = (entry: InvocableInventoryEntry): number =>
    entry.enableRef.kind === 'none' ? 1 : 0;
  const sorted = [...entries].sort(
    (a, b) =>
      inheritedRank(a) - inheritedRank(b) ||
      entrySortKey(a).localeCompare(entrySortKey(b)),
  );

  const seenInvocationKeys = new Set<string>();
  const seenNames = new Set<string>();
  const seenInserts = new Set<string>();
  const promotedInventoryCommands: SlashInventoryCommand[] = [];
  const availableInventoryCommands: SlashInventoryCommand[] = [];

  for (const entry of sorted) {
    if (!isEntryEnabled(entry, enabledSkillKeys, enabledPluginKeys)) {
      continue;
    }
    const entryKeys = [
      normalizedCommandToken(entry.name),
      normalizedCommandToken(entry.displayName),
      normalizedCommandToken(entry.insertText),
      normalizedCommandToken(entry.invocationKey),
    ].filter((key): key is string => key !== null);

    const claimKeys =
      entry.enableRef.kind === 'none'
        ? [
            normalizedCommandToken(entry.insertText),
            normalizedCommandToken(entry.invocationKey),
          ].filter((key): key is string => key !== null)
        : entryKeys;

    const pluginIdentity = pluginMemberIdentity(entry);
    if (
      pluginIdentity
        ? claimedPluginMembers.has(pluginIdentity)
        : claimKeys.some((key) => discoveredKeys.has(key))
    ) {
      continue;
    }

    promotedInventoryCommands.push(toInventoryCommand(entry, 'discovered'));
    if (pluginIdentity) claimedPluginMembers.add(pluginIdentity);
    for (const key of claimKeys) {
      discoveredKeys.add(key);
    }
  }

  for (const entry of sorted) {
    if (isEntryEnabled(entry, enabledSkillKeys, enabledPluginKeys)) {
      continue;
    }
    const entryKeys = [
      normalizedCommandToken(entry.name),
      normalizedCommandToken(entry.displayName),
      normalizedCommandToken(entry.insertText),
      normalizedCommandToken(entry.invocationKey),
    ].filter((key): key is string => key !== null);

    const pluginIdentity = pluginMemberIdentity(entry);
    if (
      pluginIdentity
        ? claimedPluginMembers.has(pluginIdentity)
        : entryKeys.some((key) => discoveredKeys.has(key))
    ) {
      continue;
    }

    if (
      !pluginIdentity &&
      (seenInvocationKeys.has(entry.invocationKey) ||
        seenNames.has(entry.name.toLowerCase()) ||
        seenInserts.has(entry.insertText.trim()))
    ) {
      continue;
    }
    if (pluginIdentity) claimedPluginMembers.add(pluginIdentity);
    seenInvocationKeys.add(entry.invocationKey);
    seenNames.add(entry.name.toLowerCase());
    seenInserts.add(entry.insertText.trim());

    availableInventoryCommands.push(toInventoryCommand(entry, 'available'));
  }

  return {
    discoveredCommands,
    promotedInventoryCommands,
    availableInventoryCommands,
  };
}

export function flattenCollectionRefs(
  configs: ReadonlyArray<CollectionConfig | null | undefined>,
): CollectionEnabledRefs {
  const skillRefs: { sourceId: string; skillName: string }[] = [];
  const pluginRefs: { marketplaceId: string; pluginName: string }[] = [];
  for (const config of configs) {
    if (!config) continue;
    for (const skill of config.skills) {
      skillRefs.push({ sourceId: skill.sourceId, skillName: skill.skillName });
    }
    for (const plugin of config.plugins) {
      pluginRefs.push({
        marketplaceId: plugin.marketplaceId,
        pluginName: plugin.pluginName,
      });
    }
  }
  return { skillRefs, pluginRefs };
}

function cloneSelections(
  selections: ChatTabPluginSelections,
): ChatTabPluginSelections {
  return {
    collectionIds: [...(selections.collectionIds ?? [])],
    skillRefs: [...(selections.skillRefs ?? [])],
    pluginRefs: [...(selections.pluginRefs ?? [])],
    ...(selections.mcpServerRefs
      ? { mcpServerRefs: [...selections.mcpServerRefs] }
      : {}),
    ...(selections.mcpHttpAuthPreferences
      ? { mcpHttpAuthPreferences: [...selections.mcpHttpAuthPreferences] }
      : {}),
  };
}

export function appendEnableRef(
  selections: ChatTabPluginSelections,
  enableRef: InvocableInventoryEnableRef,
): ChatTabPluginSelections {
  const next = cloneSelections(selections);
  if (enableRef.kind === 'none') return next;
  if (enableRef.kind === 'skill') {
    const exists = next.skillRefs.some(
      (ref) =>
        ref.sourceId === enableRef.sourceId &&
        ref.skillName === enableRef.skillName,
    );
    if (!exists) {
      next.skillRefs = [
        ...next.skillRefs,
        { sourceId: enableRef.sourceId, skillName: enableRef.skillName },
      ];
    }
  } else {
    const exists = next.pluginRefs.some(
      (ref) =>
        ref.marketplaceId === enableRef.marketplaceId &&
        ref.pluginName === enableRef.pluginName,
    );
    if (!exists) {
      next.pluginRefs = [
        ...next.pluginRefs,
        {
          marketplaceId: enableRef.marketplaceId,
          pluginName: enableRef.pluginName,
        },
      ];
    }
  }
  return next;
}

export function inventoryRowNeedsResolution(
  command: Pick<SlashCommandData, 'section' | 'inventoryEntry'>,
): boolean {
  if (command.section === 'available') return true;
  return command.inventoryEntry?.enableRef.kind === 'none';
}

export function resolveDiscoveryProviderType(tab?: {
  providerType?: AgentProviderType;
  model?: ChatModel;
  executionHarness?: ModelHarness;
}): AgentProviderType | undefined {
  if (
    tab?.executionHarness === 'codex' ||
    (tab?.executionHarness === 'claude' && tab.providerType !== 'ollama')
  ) {
    return tab.executionHarness;
  }

  if (tab?.providerType) {
    return tab.providerType;
  }

  return tab?.model ? getProviderForModel(tab.model) : undefined;
}

function matchesDiscoveryProvider(
  discovery: WorktreeDiscovery | undefined,
  providerType: AgentProviderType | undefined,
): boolean {
  if (!discovery) {
    return false;
  }

  if (!providerType) {
    return true;
  }

  const effectiveDiscoveryProvider = discovery.providerType ?? 'claude';
  return effectiveDiscoveryProvider === providerType;
}

export function selectDiscoverySlashCommands(options: {
  providerType?: AgentProviderType;
  tabDiscovery?: WorktreeDiscovery;
  worktreeDiscovery?: WorktreeDiscovery;
}): SlashCommandData[] {
  if (matchesDiscoveryProvider(options.tabDiscovery, options.providerType)) {
    return options.tabDiscovery?.slashCommands ?? [];
  }

  if (
    matchesDiscoveryProvider(options.worktreeDiscovery, options.providerType)
  ) {
    return options.worktreeDiscovery?.slashCommands ?? [];
  }

  return [];
}
