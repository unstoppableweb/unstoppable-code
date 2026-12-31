import { createCapabilitySkillNameAllocator } from '@canopy/protocol/capability-bundle';
import type { AiGatewayHarness } from '@canopy/protocol/ai-gateway-models';
import type { CapabilityBundleV1 } from '@canopy/protocol/capability-bundle';
import type { RemoteControlPluginCatalogSkill } from '@canopy/protocol/remote-control/shell';
import type { RemoteControlPluginCatalogUnifiedEntry } from '@canopy/protocol/remote-control/shell';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import {
  pluginMemberInsertText,
  standaloneSkillInsertText,
} from '@canopy/plugin-interop';
import {
  organizationMemberships,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import type { OwnedChat } from '@/lib/cloud/cloud-service';
import { prisma } from '@/lib/prisma';
import {
  buildCapabilityCatalog,
  CLOUD_CURATED_PLUGIN_MARKETPLACE_ID,
  CLOUD_CURATED_SKILL_SOURCE_ID,
  CLOUD_CUSTOM_SKILL_SOURCE_ID,
} from '@/lib/capabilities/capability-catalog-service';
import { loadCloudModelCatalogForUser } from '@/lib/cloud/model-catalog';
import { getCoreFacade } from '@/lib/agentic-core/core-facade';
import { getCapabilityBundleByDigest } from '@/lib/capabilities/capability-bundle-service';
import type { CapabilityInvocableInventoryRow } from '@/lib/capabilities/invocable-inventory-contract';
import { isRawSkillUserInvocable } from '@/lib/skills/skill-parser';
import { resolveCapabilityHarness } from '@/lib/capabilities/capability-harness-resolver';
import { resolvePolicyOwner } from '@/lib/model-policy/model-policy-service';
import {
  verifiedWorkOwnerForWorkspace,
  type VerifiedWorkOwner,
  type WorkspaceOwnerOrganizationRef,
} from '@/lib/work-owner/verified-work-owner';

const MODEL_TRANSCRIPT_TAIL_LIMIT = 100;
const MODEL_LOOKUP_TIMEOUT_MS = 5_000;

function skillRefKey(sourceId: string, skillName: string): string {
  return `${sourceId}\u0000${skillName}`;
}

function preferredSkillName(skill: RemoteControlPluginCatalogSkill): string {
  return skill.sourceId === CLOUD_CURATED_SKILL_SOURCE_ID
    ? skill.skillName
    : skill.name;
}

type SelectedPluginHarness = AiGatewayHarness | 'unknown';

function verifiedInventoryOwner(
  user: CurrentCanopyApiUser,
  ownerOrganizationId: number | null | undefined,
  ownerOrganization?: WorkspaceOwnerOrganizationRef | null,
): VerifiedWorkOwner | undefined {
  if (ownerOrganization) {
    return verifiedWorkOwnerForWorkspace(ownerOrganization);
  }
  if (ownerOrganizationId == null) {
    return verifiedWorkOwnerForWorkspace(null);
  }
  const membership = organizationMemberships(user).find(
    (organization) => organization.id === ownerOrganizationId,
  );
  return membership
    ? {
        kind: 'organization',
        id: membership.id,
        externalId: membership.externalId,
      }
    : undefined;
}

function resolveInventoryPolicyOwner(
  user: CurrentCanopyApiUser,
  ownerOrganizationId: number | null | undefined,
  ownerOrganization?: WorkspaceOwnerOrganizationRef | null,
): Promise<VerifiedWorkOwner | undefined> {
  return resolvePolicyOwner(
    user,
    verifiedInventoryOwner(user, ownerOrganizationId, ownerOrganization),
  );
}

function settleBeforeAbort<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new Error('model lookup timed out'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener('abort', onAbort);
      reject(new Error('model lookup timed out'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

async function selectedPluginHarness(
  chat: OwnedChat,
  user: CurrentCanopyApiUser,
  modelDefinitionId?: string,
): Promise<SelectedPluginHarness> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), MODEL_LOOKUP_TIMEOUT_MS);
  const signal = controller.signal;
  const workOwner = verifiedInventoryOwner(
    user,
    chat.workspaceOwnerOrganizationId,
    chat.workspaceOwnerOrganization,
  );
  const ownerPromise = resolvePolicyOwner(user, workOwner);
  const [catalog, messages] = await Promise.all([
    settleBeforeAbort(
      ownerPromise.then((owner) =>
        loadCloudModelCatalogForUser(chat.userId, { signal, owner, workOwner }),
      ),
      signal,
    ).catch(() => null),
    settleBeforeAbort(
      getCoreFacade().listMessages(chat.accountId, chat.coreAgentSessionId, {
        limit: MODEL_TRANSCRIPT_TAIL_LIMIT,
        signal,
      }),
      signal,
    ).catch(() => null),
  ]).finally(() => clearTimeout(timeout));
  if (catalog === null) return 'unknown';
  let answeredModelId: string | undefined;
  if (messages !== null) {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message?.role === 'ASSISTANT' && message.model?.id) {
        answeredModelId = message.model.id;
        break;
      }
    }
  }
  return (
    resolveCapabilityHarness({
      models: catalog.models,
      pickerModelId: modelDefinitionId,
      chatModelId: chat.modelDefinitionId,
      lastAnsweredModelId: answeredModelId,
      defaultModelId: catalog.defaultModelId,
    }) ?? 'unknown'
  );
}

async function workspaceSelectedPluginHarness(
  user: CurrentCanopyApiUser,
  ownerOrganizationId: number | null,
  modelDefinitionId?: string,
): Promise<SelectedPluginHarness> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), MODEL_LOOKUP_TIMEOUT_MS);
  const signal = controller.signal;
  const catalog = await settleBeforeAbort(
    resolveInventoryPolicyOwner(user, ownerOrganizationId).then((owner) =>
      loadCloudModelCatalogForUser(user.id, {
        signal,
        owner,
        workOwner: verifiedInventoryOwner(user, ownerOrganizationId),
      }),
    ),
    signal,
  )
    .catch(() => null)
    .finally(() => clearTimeout(timeout));
  if (catalog === null) return 'unknown';
  return (
    resolveCapabilityHarness({
      models: catalog.models,
      pickerModelId: modelDefinitionId,
      defaultModelId: catalog.defaultModelId,
    }) ?? 'unknown'
  );
}

interface PluginSelection {
  marketplaceId: string;
  pluginName: string;
}

interface BundledPluginMember {
  selection: PluginSelection;
  kind: 'skill' | 'command' | 'agent';
  name: string;
  description: string;
  codexName?: string;
  hidden?: boolean;
}

function pluginTreeRoots(selection: PluginSelection): {
  claude: string;
  codex: string;
} | null {
  if (selection.marketplaceId === CLOUD_CURATED_PLUGIN_MARKETPLACE_ID) {
    return {
      claude: `plugins/claude/${selection.pluginName}`,
      codex: `plugins/codex/${selection.pluginName}`,
    };
  }
  const prefix = 'marketplace:';
  if (!selection.marketplaceId.startsWith(prefix)) return null;
  const marketplaceExternalId = selection.marketplaceId.slice(prefix.length);
  return {
    claude: `plugins/claude/marketplaces/${marketplaceExternalId}/${selection.pluginName}`,
    codex: `plugins/codex/marketplaces/${marketplaceExternalId}/${selection.pluginName}`,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface PersistedPluginSkillMember {
  name: string;
  description: string;
  userInvocable?: boolean;
}

interface PersistedPluginCommandMember {
  name: string;
  description: string;
}

interface PersistedPluginInvocableInventory {
  skills: PersistedPluginSkillMember[];
  commands: PersistedPluginCommandMember[];
  agents?: PersistedPluginCommandMember[];
  codexGeneratedSkillNames?: Record<string, string>;
}

function isPersistedPluginSkillMember(
  value: unknown,
): value is PersistedPluginSkillMember {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.description === 'string' &&
    (value.userInvocable === undefined ||
      typeof value.userInvocable === 'boolean')
  );
}

function isPersistedPluginCommandMember(
  value: unknown,
): value is PersistedPluginCommandMember {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.description === 'string'
  );
}

function isStringMap(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.values(value).every((entry) => typeof entry === 'string')
  );
}

function persistedPluginInvocableInventory(
  value: unknown,
): PersistedPluginInvocableInventory | null {
  if (
    !isRecord(value) ||
    !Array.isArray(value.skills) ||
    !value.skills.every(isPersistedPluginSkillMember) ||
    !Array.isArray(value.commands) ||
    !value.commands.every(isPersistedPluginCommandMember) ||
    (value.agents !== undefined &&
      (!Array.isArray(value.agents) ||
        !value.agents.every(isPersistedPluginCommandMember))) ||
    (value.codexGeneratedSkillNames !== undefined &&
      !isStringMap(value.codexGeneratedSkillNames))
  ) {
    return null;
  }
  return {
    skills: value.skills,
    commands: value.commands,
    ...(value.agents === undefined ? {} : { agents: value.agents }),
    ...(value.codexGeneratedSkillNames === undefined
      ? {}
      : { codexGeneratedSkillNames: value.codexGeneratedSkillNames }),
  };
}

async function loadBundledPluginMembers(
  bundle: CapabilityBundleV1 | undefined,
  harness: AiGatewayHarness | undefined,
): Promise<BundledPluginMember[]> {
  if (bundle === undefined) return [];
  const treeRoots = new Set((bundle.fileTrees ?? []).map((tree) => tree.root));
  const sources: Array<{
    selection: PluginSelection;
    revisionHash: string;
  }> = [];
  for (const selection of bundle.provenance.pluginRefs) {
    const roots = pluginTreeRoots(selection);
    if (roots === null) continue;
    const runtimeRoot = harness === 'codex' ? roots.codex : roots.claude;
    if (!treeRoots.has(runtimeRoot)) continue;
    const resolved = bundle.provenance.resolved.find(
      (entry) =>
        entry.kind === 'plugin' &&
        entry.ref === `${selection.marketplaceId}/${selection.pluginName}`,
    );
    if (resolved?.contentHash === undefined) continue;
    sources.push({ selection, revisionHash: resolved.contentHash });
  }

  const revisionHashes = [
    ...new Set(sources.map((source) => source.revisionHash)),
  ];
  if (revisionHashes.length === 0) return [];
  const revisions = await prisma.capabilityPluginRevision.findMany({
    where: { revisionHash: { in: revisionHashes } },
    select: { revisionHash: true, memberInventory: true },
  });
  const inventoriesByRevision = new Map(
    revisions.flatMap((revision) => {
      const inventory = persistedPluginInvocableInventory(
        revision.memberInventory,
      );
      return inventory === null
        ? []
        : ([[revision.revisionHash, inventory]] as const);
    }),
  );

  const members: BundledPluginMember[] = [];
  for (const source of sources) {
    const inventory = inventoriesByRevision.get(source.revisionHash);
    if (inventory === undefined) continue;
    for (const skill of inventory.skills) {
      members.push({
        selection: source.selection,
        kind: 'skill',
        name: skill.name,
        description: skill.description,
        codexName: skill.name,
        ...(skill.userInvocable === false ? { hidden: true } : {}),
      });
    }
    for (const command of inventory.commands) {
      members.push({
        selection: source.selection,
        kind: 'command',
        name: command.name,
        description: command.description,
        codexName:
          inventory.codexGeneratedSkillNames?.[`command:${command.name}`],
      });
    }
    for (const agent of inventory.agents ?? []) {
      const codexName =
        inventory.codexGeneratedSkillNames?.[`agent:${agent.name}`];
      if (codexName === undefined) continue;
      members.push({
        selection: source.selection,
        kind: 'agent',
        name: agent.name,
        description: agent.description,
        codexName,
        hidden: true,
      });
    }
  }
  return members;
}

async function loadSelectedPluginInvocables(
  bundle: CapabilityBundleV1 | undefined,
  harness: SelectedPluginHarness,
  claimedCodexNames?: Set<string>,
): Promise<CapabilityInvocableInventoryRow[]> {
  if (
    !(bundle?.provenance.pluginRefs ?? []).some(
      (ref) => pluginTreeRoots(ref) !== null,
    )
  ) {
    return [];
  }
  if (harness === 'unknown') return [];
  const members = await loadBundledPluginMembers(bundle, harness);
  return projectSelectedPluginInvocables(members, harness, claimedCodexNames);
}

function projectSelectedPluginInvocables(
  sourceMembers: readonly BundledPluginMember[],
  harness: AiGatewayHarness,
  claimedCodexNames?: Set<string>,
): CapabilityInvocableInventoryRow[] {
  const members = [...sourceMembers];
  if (harness === 'codex') {
    members.sort((a, b) => {
      const rootA = pluginTreeRoots(a.selection)?.codex ?? '';
      const rootB = pluginTreeRoots(b.selection)?.codex ?? '';
      return rootA.localeCompare(rootB);
    });
  }
  const rows: CapabilityInvocableInventoryRow[] = [];
  for (const member of members) {
    const invocationName = harness === 'codex' ? member.codexName : member.name;
    if (invocationName === undefined) continue;
    if (harness === 'codex') {
      const claimKey = invocationName.toLowerCase();
      if (claimedCodexNames?.has(claimKey)) continue;
      claimedCodexNames?.add(claimKey);
      if (member.hidden === true) continue;
      rows.push({
        name: invocationName,
        pluginName: member.selection.pluginName,
        memberName: member.name,
        description: member.description,
        insertText: standaloneSkillInsertText(invocationName, harness),
      });
      continue;
    }
    if (member.hidden === true) continue;
    const qualifiedName = `${member.selection.pluginName}:${invocationName}`;
    rows.push({
      name: qualifiedName,
      pluginName: member.selection.pluginName,
      memberName: member.name,
      description: member.description,
      insertText: pluginMemberInsertText(
        member.selection.pluginName,
        invocationName,
        harness,
      ),
    });
  }
  return rows;
}

function loadWorkspaceSelectedPluginInvocables(
  entries: readonly RemoteControlPluginCatalogUnifiedEntry[],
  selections: RemoteControlChatTabPluginSelections,
  harness: SelectedPluginHarness,
  claimedCodexNames?: Set<string>,
): CapabilityInvocableInventoryRow[] {
  if (harness === 'unknown') return [];
  const entriesByKey = new Map(
    entries.flatMap((entry) => {
      if (entry.kind !== 'plugin' || entry.memberInventory === undefined) {
        return [];
      }
      const selection = pluginSelection(entry);
      return selection === null
        ? []
        : [
            [
              pluginRefKey(selection.marketplaceId, selection.pluginName),
              entry,
            ] as const,
          ];
    }),
  );
  const members: BundledPluginMember[] = [];
  for (const selection of selections.pluginRefs) {
    const entry = entriesByKey.get(
      pluginRefKey(selection.marketplaceId, selection.pluginName),
    );
    if (
      entry === undefined ||
      !entry.providerSupport[harness] ||
      pluginTreeRoots(selection) === null
    ) {
      continue;
    }
    const inventory = entry.memberInventory;
    if (inventory === undefined) continue;
    for (const skill of inventory.skills) {
      members.push({
        selection,
        kind: 'skill',
        name: skill.name,
        description: skill.description,
        codexName: skill.name,
        ...(skill.userInvocable === false ? { hidden: true } : {}),
      });
    }
    for (const command of inventory.commands) {
      members.push({
        selection,
        kind: 'command',
        name: command.name,
        description: command.description,
        codexName: command.codexName,
      });
    }
    for (const agent of inventory.agents) {
      if (agent.codexName === undefined) continue;
      members.push({
        selection,
        kind: 'agent',
        name: agent.name,
        description: agent.description,
        codexName: agent.codexName,
        hidden: true,
      });
    }
  }
  return projectSelectedPluginInvocables(members, harness, claimedCodexNames);
}

function codexAdvertisedName(
  row: CapabilityInvocableInventoryRow,
): string | null {
  if (!row.insertText.startsWith('$') || !row.insertText.endsWith(' ')) {
    return null;
  }
  return row.insertText.slice(1, -1);
}

function filterCodexAvailables(
  availables: readonly CapabilityInvocableInventoryRow[],
  claimedCodexNames: ReadonlySet<string>,
): CapabilityInvocableInventoryRow[] {
  return availables.filter((row) => {
    const advertisedName = codexAdvertisedName(row)?.toLowerCase();
    return (
      advertisedName === undefined || !claimedCodexNames.has(advertisedName)
    );
  });
}

function pluginSelection(
  entry: RemoteControlPluginCatalogUnifiedEntry,
): { marketplaceId: string; pluginName: string } | null {
  const ref = entry.selectionRef;
  return ref.type === 'marketplace-plugin'
    ? { marketplaceId: ref.marketplaceId, pluginName: ref.pluginName }
    : null;
}

function pluginRefKey(marketplaceId: string, pluginName: string): string {
  return `${marketplaceId}\u0000${pluginName}`;
}

async function loadNonInvocableSkillKeys(
  skills: readonly RemoteControlPluginCatalogSkill[],
): Promise<Set<string>> {
  const customIds = [
    ...new Set(
      skills
        .filter((skill) => skill.sourceId === CLOUD_CUSTOM_SKILL_SOURCE_ID)
        .map((skill) => skill.skillName),
    ),
  ];
  const curatedKeys = [
    ...new Set(
      skills
        .filter((skill) => skill.sourceId === CLOUD_CURATED_SKILL_SOURCE_ID)
        .map((skill) => skill.skillName),
    ),
  ];
  const [customRows, curatedRows] = await Promise.all([
    customIds.length === 0
      ? Promise.resolve([])
      : prisma.customSkill.findMany({
          where: { externalId: { in: customIds }, userInvocable: false },
          select: { externalId: true },
        }),
    curatedKeys.length === 0
      ? Promise.resolve([])
      : prisma.curatedSkill.findMany({
          where: { key: { in: curatedKeys }, userInvocable: false },
          select: { key: true },
        }),
  ]);
  return new Set([
    ...customRows.map((row) =>
      skillRefKey(CLOUD_CUSTOM_SKILL_SOURCE_ID, row.externalId),
    ),
    ...curatedRows.map((row) =>
      skillRefKey(CLOUD_CURATED_SKILL_SOURCE_ID, row.key),
    ),
  ]);
}

interface AvailableInventoryOptions {
  catalogSkills: readonly RemoteControlPluginCatalogSkill[];
  catalogEntries: readonly RemoteControlPluginCatalogUnifiedEntry[];
  selectedSkillRefs: readonly { sourceId: string; skillName: string }[];
  selectedPluginRefs: readonly {
    marketplaceId: string;
    pluginName: string;
  }[];
  nonInvocableKeys: ReadonlySet<string>;
  allocator: ReturnType<typeof createCapabilitySkillNameAllocator>;
  selectedHarness: SelectedPluginHarness;
  harness: AiGatewayHarness | undefined;
  claimedCodexNames: ReadonlySet<string>;
}

function buildAvailableInventory(
  options: AvailableInventoryOptions,
): CapabilityInvocableInventoryRow[] {
  const selectedKeys = new Set(
    options.selectedSkillRefs.map((ref) =>
      skillRefKey(ref.sourceId, ref.skillName),
    ),
  );
  const available: CapabilityInvocableInventoryRow[] = [];
  for (const skill of options.catalogSkills) {
    const key = skillRefKey(skill.sourceId, skill.skillName);
    if (selectedKeys.has(key)) continue;
    if (options.nonInvocableKeys.has(key)) continue;
    const projectedName = options.allocator.preview(preferredSkillName(skill));
    available.push({
      name: projectedName,
      description: skill.description,
      insertText: standaloneSkillInsertText(projectedName, options.harness),
      enableRef: {
        sourceId: skill.sourceId,
        skillName: skill.skillName,
      },
    });
  }

  const selectedPluginKeys = new Set(
    options.selectedPluginRefs.map((ref) =>
      pluginRefKey(ref.marketplaceId, ref.pluginName),
    ),
  );
  const availablePluginCommands: CapabilityInvocableInventoryRow[] = [];
  for (const entry of options.catalogEntries) {
    if (options.selectedHarness === 'unknown') continue;
    if (entry.kind !== 'plugin' || entry.memberInventory === undefined)
      continue;
    const selection = pluginSelection(entry);
    if (selection === null) continue;
    const selected = selectedPluginKeys.has(
      pluginRefKey(selection.marketplaceId, selection.pluginName),
    );
    if (selected) continue;
    for (const command of entry.memberInventory.commands) {
      let projectedInsertText = '';
      let unavailableReason: string | undefined;
      if (options.harness === 'claude' && entry.providerSupport.claude) {
        projectedInsertText = pluginMemberInsertText(
          selection.pluginName,
          command.name,
          options.harness,
        );
      } else if (
        options.harness === 'codex' &&
        entry.providerSupport.codex &&
        command.codexName !== undefined
      ) {
        projectedInsertText = standaloneSkillInsertText(
          command.codexName,
          options.harness,
        );
      } else if (options.harness === undefined) {
        unavailableReason = 'Commands are unavailable in tool-loop sessions';
      } else {
        unavailableReason = `Unavailable on the ${options.harness === 'codex' ? 'Codex' : 'Claude'} harness`;
      }
      availablePluginCommands.push({
        name: command.name,
        pluginName: selection.pluginName,
        memberName: command.name,
        description: command.description,
        insertText: projectedInsertText,
        ...(unavailableReason !== undefined ? { unavailableReason } : {}),
        enableRef: selection,
      });
    }
  }

  const availables = [...availablePluginCommands, ...available];
  return options.harness === 'codex'
    ? filterCodexAvailables(availables, options.claimedCodexNames)
    : availables;
}

export async function buildWorkspaceInvocableInventory(
  selections: RemoteControlChatTabPluginSelections | null,
  user: CurrentCanopyApiUser,
  brandExternalId: string,
  ownerOrganizationId: number | null,
  modelDefinitionId?: string,
  ownerUserId: number | null = null,
): Promise<CapabilityInvocableInventoryRow[]> {
  const catalogResponse = await buildCapabilityCatalog(user, brandExternalId, {
    ownerOrganizationId,
    ...(ownerUserId === null ? {} : { ownerUserId }),
  });
  const catalogSkills = catalogResponse.catalog.skills;
  const normalizedSelections: RemoteControlChatTabPluginSelections =
    selections ?? {
      collectionIds: [],
      skillRefs: [],
      pluginRefs: [],
      mcpServerRefs: [],
    };
  const selectedHarness = await workspaceSelectedPluginHarness(
    user,
    ownerOrganizationId,
    modelDefinitionId,
  );
  const harness = selectedHarness === 'unknown' ? undefined : selectedHarness;
  const nonInvocableKeys = await loadNonInvocableSkillKeys(catalogSkills);
  const catalogByKey = new Map(
    catalogSkills.map((skill) => [
      skillRefKey(skill.sourceId, skill.skillName),
      skill,
    ]),
  );
  const allocator = createCapabilitySkillNameAllocator();
  const claimedCodexNames = new Set<string>();
  const promoted: CapabilityInvocableInventoryRow[] = [];
  for (const ref of normalizedSelections.skillRefs) {
    const skill = catalogByKey.get(skillRefKey(ref.sourceId, ref.skillName));
    if (skill === undefined) continue;
    const name = allocator.claim(preferredSkillName(skill));
    if (harness === 'codex') {
      const claimKey = name.toLowerCase();
      if (claimedCodexNames.has(claimKey)) continue;
      claimedCodexNames.add(claimKey);
    }
    if (nonInvocableKeys.has(skillRefKey(ref.sourceId, ref.skillName))) {
      continue;
    }
    promoted.push({
      name,
      description: skill.description,
      insertText: standaloneSkillInsertText(name, harness),
    });
  }
  promoted.push(
    ...loadWorkspaceSelectedPluginInvocables(
      catalogResponse.catalog.entries ?? [],
      normalizedSelections,
      selectedHarness,
      harness === 'codex' ? claimedCodexNames : undefined,
    ),
  );

  return [
    ...promoted,
    ...buildAvailableInventory({
      catalogSkills,
      catalogEntries: catalogResponse.catalog.entries ?? [],
      selectedSkillRefs: normalizedSelections.skillRefs,
      selectedPluginRefs: normalizedSelections.pluginRefs,
      nonInvocableKeys,
      allocator,
      selectedHarness,
      harness,
      claimedCodexNames,
    }),
  ];
}

export async function buildInvocableInventory(
  chat: OwnedChat,
  user: CurrentCanopyApiUser,
  brandExternalId: string,
  modelDefinitionId?: string,
): Promise<CapabilityInvocableInventoryRow[]> {
  const catalogResponse = await buildCapabilityCatalog(user, brandExternalId, {
    ownerOrganizationId: chat.workspaceOwnerOrganizationId ?? null,
    ownerUserId: chat.userId,
  });
  const catalogSkills = catalogResponse.catalog.skills;
  const selectedHarness = await selectedPluginHarness(
    chat,
    user,
    modelDefinitionId,
  );
  const harness = selectedHarness === 'unknown' ? undefined : selectedHarness;
  const nonInvocableKeys = await loadNonInvocableSkillKeys(catalogSkills);
  const effectiveDigest = chat.pendingCapabilityBundleRetry
    ? chat.activeCapabilityBundleDigest
    : (chat.pendingCapabilityBundleDigest ?? chat.activeCapabilityBundleDigest);
  const storedBundle =
    effectiveDigest === null
      ? null
      : await getCapabilityBundleByDigest(effectiveDigest, prisma, {
          ownerUserId: chat.userId,
          chatExternalId: chat.chatId,
        });
  const bundle = storedBundle?.bundle;

  const promoted: CapabilityInvocableInventoryRow[] = [];
  const claimedCodexNames = new Set<string>();
  for (const skill of bundle?.skills ?? []) {
    if (harness === 'codex') {
      const claimKey = skill.name.toLowerCase();
      if (claimedCodexNames.has(claimKey)) continue;
      claimedCodexNames.add(claimKey);
    }
    if (!isRawSkillUserInvocable(skill.content)) continue;
    promoted.push({
      name: skill.name,
      description: skill.description,
      insertText: standaloneSkillInsertText(skill.name, harness),
    });
  }
  promoted.push(
    ...(await loadSelectedPluginInvocables(
      bundle,
      selectedHarness,
      harness === 'codex' ? claimedCodexNames : undefined,
    )),
  );

  const selectedRefs = bundle?.provenance.skillRefs ?? [];
  const catalogByKey = new Map(
    catalogSkills.map((skill) => [
      skillRefKey(skill.sourceId, skill.skillName),
      skill,
    ]),
  );
  const allocator = createCapabilitySkillNameAllocator();
  for (const ref of selectedRefs) {
    const catalogSkill = catalogByKey.get(
      skillRefKey(ref.sourceId, ref.skillName),
    );
    if (catalogSkill !== undefined) {
      allocator.claim(preferredSkillName(catalogSkill));
    }
  }

  return [
    ...promoted,
    ...buildAvailableInventory({
      catalogSkills,
      catalogEntries: catalogResponse.catalog.entries ?? [],
      selectedSkillRefs: selectedRefs,
      selectedPluginRefs: bundle?.provenance.pluginRefs ?? [],
      nonInvocableKeys,
      allocator,
      selectedHarness,
      harness,
      claimedCodexNames,
    }),
  ];
}
