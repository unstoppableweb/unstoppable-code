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

/**
 * The preferred (pre-sanitization) direct-skill name the bundle producer
 * would use for a catalog skill: the stored parse-derived `name` for custom
 * skills, the stable `key` for curated skills (the catalog carries the key as
 * `skillName` and the display name as `name`).
 */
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
      getCoreFacade()
        // Core applies `limit` to the newest transcript tail and returns that
        // tail oldest-to-newest, so the reverse scan below finds the latest
        // answer while bounding both response size and work.
        .listMessages(chat.accountId, chat.coreAgentSessionId, {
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
  // The persisted picker selection is authoritative for the next turn. When
  // it is absent, Core's last answered turn pins an established session before
  // the current catalog default. If no catalog model identifies the execution
  // mode, callers omit plugin rows rather than guessing invocation syntax.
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

/**
 * Read member metadata from the immutable inventory revision pinned by the
 * effective bundle. The live curated-plugin row and capability blobs are
 * deliberately not consulted: either may already describe another revision,
 * and request-time blob hydration/reprojection would make the menu mutable.
 */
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
      // Hidden plugin skills still MATERIALIZE in the codex projection and
      // win first-claim name collisions at runtime, so they must claim names
      // during inventory reconciliation even though they never emit rows.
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
    // Plugin agents materialize in the codex projection as explicit generated
    // skills and claim their names at runtime, but are never invocable rows
    // on any harness — they participate here as hidden claimers only.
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
    // The runner sorts codex plugin trees lexically by root before its
    // first-claim collision handling; mirror that order so a name collision
    // between plugins keeps the same winner the runner materializes.
    // localeCompare, not relational ordering: the runner sorts tree roots
    // with localeCompare, and the two disagree on inputs like a-b vs a_b.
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
      // First-claim in runner order: a member (hidden or visible) claims its
      // folded name at its sorted position; later same-named members are the
      // runtime losers and must not be advertised. Hidden members claim
      // without emitting a row.
      const claimKey = invocationName.toLowerCase();
      if (claimedCodexNames?.has(claimKey)) continue;
      claimedCodexNames?.add(claimKey);
      if (member.hidden === true) continue;
      // INTERIM(REG-2874): agentic-core REG-2873/REG-2874 flattens Codex
      // plugin trees into bare skills. Restore `$plugin:member` when the runner
      // preserves plugin trees and their namespace.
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

/**
 * Suppresses non-materialized preview rows that collide with a claimed
 * materialized name. Promoted rows are already deduplicated inline in
 * first-claim runner order (direct skills first, then plugin members by
 * lexical tree root), so only the availables are filtered here. Available
 * rows are hypothetical previews from a non-reserving allocator: two
 * unselected skills may legitimately preview to the same name and each would
 * materialize fine if enabled alone, so previews never suppress one another
 * (that would strip an enableRef the composer needs).
 */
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

/**
 * Keys of catalog skills persisted as NOT user-invocable. Reads only the
 * `userInvocable` flag column stamped at skill save/import time (REG-2832) —
 * never raw documents. The ids are taken from the already visibility-filtered
 * catalog, and the result only ever HIDES rows, so no extra scoping clauses
 * are needed. Rows predating the flag (NULL) count as invocable, matching the
 * frontmatter default for an absent flag.
 */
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

/**
 * Build a cloud workspace's pre-chat slash inventory from its default
 * selections. Unlike the chat path there is no pinned bundle or transcript;
 * the current catalog supplies both available rows and the selected defaults,
 * while model resolution uses the requested model and current catalog default.
 */
export async function buildWorkspaceInvocableInventory(
  selections: RemoteControlChatTabPluginSelections | null,
  user: CurrentCanopyApiUser,
  brandExternalId: string,
  /** Internal owner organization id of the workspace (CAN-3458); null = Personal. */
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

/**
 * Build the cloud chat's slash inventory. An ordinary pending bundle is
 * authoritative because Core applies it before processing the next message.
 * A pending original retained after degraded blob delivery is different: its
 * tree commands stay hidden until resynchronization succeeds, so inventory
 * projects the executable degraded active bundle in the meantime.
 */
export async function buildInvocableInventory(
  chat: OwnedChat,
  user: CurrentCanopyApiUser,
  brandExternalId: string,
  modelDefinitionId?: string,
): Promise<CapabilityInvocableInventoryRow[]> {
  // The chat's workspace owner (CAN-3458); absent reads as Personal.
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
  // First-claim mirror of the runner: direct skills claim their RAW names
  // first — including hidden and fail-closed-excluded ones — then plugin
  // members claim in lexical tree-root order (inside
  // loadSelectedPluginInvocables). A later claimer of a taken name is the
  // runtime loser and must not be advertised; hidden claimers never emit rows.
  const claimedCodexNames = new Set<string>();
  for (const skill of bundle?.skills ?? []) {
    if (harness === 'codex') {
      const claimKey = skill.name.toLowerCase();
      if (claimedCodexNames.has(claimKey)) continue;
      claimedCodexNames.add(claimKey);
    }
    // Bundle skills carry their full SKILL.md as `content`, so the promoted
    // filter reads the flag from data already in hand — no document fetch.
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
  // Claim the selected names once, in provenance order, then preview each
  // available row against that same set — the exact name the producer would
  // assign if the row alone were appended to the selections. `preview` never
  // reserves, so rows do not perturb each other's previews.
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
