import { prisma } from '@/lib/prisma';
import {
  capabilityUnavailableDisposition,
  isLegacyCapabilityBundleProvenance,
  type CapabilityBundleProvenance,
  type CapabilityUnavailable,
} from '@canopy/protocol/capability-bundle';
import { isDesktopServerKey } from '@/lib/mcp-connections/desktop-server-key';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import {
  resolveAccountMcpRef,
  resolvePluginAccountMcpServer,
} from '@canopy/protocol/mcp-servers';
import { isGuestPrincipal } from '@/lib/canopy-api-auth';
import {
  carriesMovedDefault,
  defaultMoveServers,
} from '@/lib/mcp-connections/default-instance';
import { resolveSelectionMcpServers } from './selected-mcp-servers';
import {
  getOwnedChat,
  recordChatPluginSelectionState,
  CloudCapabilityStateConflictError,
  type OwnedChat,
} from '@/lib/cloud/cloud-service';
import { curatedMcpServerTurnedOff } from './mcp-turned-off';
import {
  carriesExcluded,
  filledDefaultRefs,
  variantDiffers,
  withoutRefs,
} from './capability-run-variant';
import { loggerFor } from '@/lib/logger';
import {
  listConnectionStatuses,
  type McpConnectionStatusRow,
} from '@/lib/mcp-connections/service';
import { getCapabilityBundleProvenanceByDigest } from '@/lib/capabilities/capability-bundle-service';
import type { ChatCapabilityCaller } from '@/lib/capabilities/capability-bundle-producer';
import {
  capabilitiesThatLeft,
  type ProxiedCuratedMcpServer,
} from '@/lib/capabilities/capability-presence-probe';
import { missingCloudUsableCuratedMcpKeys } from '@/lib/curated-mcp/catalog-service';
import {
  currentRecheckMarkers,
  isRecheckableRecord,
  recheckMoved,
} from '@/lib/capabilities/capability-recheck-markers';
import {
  swapChatCapabilities,
  type ChatCapabilityHotSwapResult,
  type PrunedCapability,
} from '@/lib/capabilities/capability-hot-swap-service';
import { capabilityDetailsFromProvenance } from '@/lib/capabilities/cloud-chat-capabilities';
import { CloudCapabilityReconcileError } from '@/lib/capabilities/capability-reconcile-error';
import {
  decideTurn,
  type RebuildOutcome,
  type TurnHazard,
} from '@/lib/capabilities/capability-turn-decision';
import {
  dropsPluginSelections,
  effectivePluginSelections,
  isEmptyPluginSelection,
  carriesWithdrawnOrganizationRefs,
  legacyChatPluginSelectionOverrides,
  organizationDefaultsBehind,
  organizationDefaultsRevisionOf,
  subtractPluginSelections,
  workspaceOwnDefaultsOf,
  type PluginSelectionOverrides,
} from '@/lib/capabilities/plugin-selection-overrides';

const logger = loggerFor('capability-defaults-reconcile');

type ProducerContextResult = ChatCapabilityCaller | Response | null;

interface BundleRecord {
  readonly provenance: CapabilityBundleProvenance;
  readonly warnings: readonly string[];
  readonly unclaimedProxyServers?: boolean;
}

const MAX_RECONCILE_ATTEMPTS = 3;

export interface ReconcileChatCapabilitiesOptions {
  readonly onPruned?: (pruned: readonly PrunedCapability[]) => void;
  readonly recipientTurn?: boolean;
  readonly unattended?: boolean;
}

export async function reconcileChatCapabilitiesBeforeTurn(
  chat: OwnedChat,
  resolveProducerContext: () => Promise<ProducerContextResult>,
  options: ReconcileChatCapabilitiesOptions = {},
): Promise<OwnedChat> {
  let contextPromise: Promise<ProducerContextResult> | undefined;
  return reconcileAttempt(
    chat,
    () => (contextPromise ??= resolveProducerContext()),
    MAX_RECONCILE_ATTEMPTS,
    options,
  );
}

async function reconcileAttempt(
  chat: OwnedChat,
  producerContext: () => Promise<ProducerContextResult>,
  attemptsLeft: number,
  options: ReconcileChatCapabilitiesOptions,
): Promise<OwnedChat> {
  if (chat.capabilityDeliveryAcceptanceUnknown) return chat;
  const filled = filledDefaultRefs(chat);
  const excluded = runExcluded(chat, options);
  const defaults = withoutRefs(
    chat.workspaceDefaultPluginSelections ?? null,
    excluded,
  );
  const revision = chat.workspaceDefaultPluginSelectionsRevision ?? 0;
  const appliedRevision = chat.appliedDefaultsRevision ?? 0;
  const organizationRevision = organizationDefaultsRevisionOf(chat);
  const organizationStale = organizationDefaultsBehind(
    chat.appliedOrganizationDefaultsRevision,
    organizationRevision,
  );
  const defaultsStale = appliedRevision < revision || organizationStale;
  const knownOverrides = chat.pluginSelectionOverrides ?? null;
  const legacy = knownOverrides === null;
  const digest = nextBundleDigest(chat);
  const unbuiltForView =
    digest === null &&
    !legacy &&
    variantDiffers(
      null,
      effectivePluginSelections(defaults, knownOverrides),
      filled,
    );
  if (!defaultsStale && digest === null && !unbuiltForView) return chat;
  const assessOnly =
    options.recipientTurn === true && (chat.catalogBrand ?? null) === null;

  let hazards = new Set<TurnHazard>(digest === null ? [] : ['unverifiable']);
  if (defaultsStale && !legacy && digest !== null)
    hazards.add('dropped_default');
  let tooLarge = false;
  let changedSkills: readonly string[] = [];
  try {
    const bundle =
      digest === null
        ? null
        : await getCapabilityBundleProvenanceByDigest(digest, prisma, {
            ownerUserId: chat.userId,
            chatExternalId: chat.chatId,
          });
    if (digest !== null && bundle === null && legacy) {
      logger.warn('chat bundle unreadable; defaults not reconciled', {
        chatExternalId: chat.chatId,
        digest,
      });
      enforceTurnDecision(
        chat,
        hazards,
        { kind: 'not_staged' },
        false,
        'unreadable',
      );
      return chat;
    }
    if (bundle !== null)
      for (const hazard of unverifiedHazards(bundle)) hazards.add(hazard);
    const {
      connections,
      removed,
      unusable,
      directOffKeys,
      deletedRefs,
      bundleSelections,
    } = await readConnectionFacts(
      chat,
      bundle,
      knownOverrides,
      producerContext,
    );
    const baseOverrides =
      knownOverrides ??
      legacyChatPluginSelectionOverrides(
        bundleSelections,
        workspaceOwnDefaultsOf(chat),
        chat.organizationDefaults,
      );
    const organizationRefsWithdrawn = carriesWithdrawnOrganizationRefs(
      bundleSelections,
      chat.organizationDefaults,
    );
    const ownerPrunes = options.recipientTurn !== true;
    const overrides = ownerPrunes
      ? withoutMcpServerRefs(baseOverrides, deletedRefs)
      : baseOverrides;
    const selections = effectivePluginSelections(defaults, overrides);
    const prePruned: PrunedCapability[] = (ownerPrunes ? deletedRefs : [])
      .filter((ref) =>
        (
          effectivePluginSelections(defaults, baseOverrides).mcpServerRefs ?? []
        ).some((selected) => mcpRefKey(selected) === mcpRefKey(ref)),
      )
      .map((ref) => ({
        kind: 'mcpServer' as const,
        ref: {
          kind: 'mcpServer' as const,
          serverId: ref.serverId,
          configId: ref.configId,
          via: { kind: 'direct' as const },
        },
      }));
    const assessment =
      bundle === null
        ? null
        : await assessBundle(
            chat,
            bundle,
            selections,
            connections,
            producerContext,
            { recipientTurn: options.recipientTurn === true, assessOnly },
          );
    changedSkills = assessment?.changedSkills ?? [];
    hazards = new Set(
      assessment?.hazards ?? (digest === null ? [] : ['unverifiable']),
    );
    if (
      defaultsStale &&
      !legacy &&
      digest !== null &&
      (bundle === null ||
        bundleSelections === undefined ||
        dropsCarriedSelections(bundle, bundleSelections, selections))
    )
      hazards.add('dropped_default');
    if (organizationRefsWithdrawn) hazards.add('dropped_default');
    const built = digest === null ? null : bundleSelections;
    const variantStale =
      built !== undefined && variantDiffers(built, selections, filled);
    if (
      bundleSelections !== undefined &&
      carriesExcluded(bundleSelections, excluded, overrides.added)
    )
      hazards.add('dropped_default');
    if (directOffKeys.size > 0) hazards.add('direct_mcp_left');
    if (removed || unusable) hazards.add('proxied_mcp_left');
    if (assessOnly) {
      if (hazards.size > 0)
        enforceTurnDecision(
          chat,
          hazards,
          { kind: 'not_staged' },
          false,
          'not_rebuilt',
        );
      return chat;
    }
    const stale =
      (defaultsStale && !legacy) ||
      organizationStale ||
      organizationRefsWithdrawn ||
      removed ||
      unusable ||
      directOffKeys.size > 0 ||
      overrides !== baseOverrides ||
      variantStale ||
      assessment?.stale === true;
    if (!stale && !legacy) {
      if (hazards.size > 0)
        enforceTurnDecision(
          chat,
          hazards,
          { kind: 'not_staged' },
          false,
          'unchanged',
        );
      return chat;
    }
    let outcome: string;
    let fresh: OwnedChat | null;
    if (stale) {
      const result = await swapChatCapabilities(
        chat,
        {
          overrides,
          appliedDefaultsRevision: revision,
          appliedOrganizationDefaultsRevision: organizationRevision,
        },
        producerContext,
        {
          expectedVersion: chat.capabilityBundleStateVersion,
          ...(options.recipientTurn === true ? { recipientTurn: true } : {}),
          ...(excluded.length === 0 ? {} : { excluded }),
        },
      ).catch(async (error: unknown) => {
        if (!(await stillSends(chat, digest))) hazards.add('unverifiable');
        throw error;
      });
      outcome = result.kind;
      if (result.kind !== 'staged')
        notRebuiltForChange(chat, changedSkills, outcome);
      const pruned =
        result.kind === 'staged'
          ? [...prePruned, ...(result.pruned ?? [])]
          : [];
      if (pruned.length > 0 && ownerPrunes) options.onPruned?.(pruned);
      if (result.kind === 'bundle-too-large') tooLarge = true;
      fresh = await chatAfterSwap(chat, result).catch((error: unknown) => {
        hazards.add('unverifiable');
        throw error;
      });
    } else {
      outcome = 'recorded';
      fresh = await recordLegacyOverrides(
        chat,
        overrides,
        revision,
        organizationRevision,
      );
    }
    const reconciled = fresh ?? chat;
    if (isBehindDefaults(reconciled) && fresh !== null && attemptsLeft > 1)
      return await reconcileAttempt(
        fresh,
        producerContext,
        attemptsLeft - 1,
        options,
      );
    if (
      fresh !== null &&
      isBehindDefaults(reconciled) &&
      (await nextBundleDropsDefaults(
        reconciled,
        runExcluded(reconciled, options),
      ))
    )
      hazards.add('dropped_default');
    if (fresh !== null && runExcluded(reconciled, options).length > 0)
      hazards.add('dropped_default');
    if (hazards.size > 0)
      enforceTurnDecision(
        chat,
        hazards,
        await rebuildOutcome(
          reconciled,
          fresh !== null,
          connections,
          producerContext,
          directOffKeys,
          runExcluded(reconciled, options),
        ),
        tooLarge,
        outcome,
      );
    return reconciled;
  } catch (error) {
    if (error instanceof CloudCapabilityReconcileError) throw error;
    notRebuiltForChange(chat, changedSkills, 'threw');
    logger.warn('capability defaults not reconciled before turn', {
      chatExternalId: chat.chatId,
      error: error instanceof Error ? error.message : String(error),
    });
    enforceTurnDecision(chat, hazards, { kind: 'threw' }, tooLarge, 'threw');
    return chat;
  }
}

async function stillSends(
  chat: OwnedChat,
  digest: string | null,
): Promise<boolean> {
  const now = await getOwnedChat(chat.userId, chat.chatId).catch(
    (): null => null,
  );
  return now !== null && nextBundleDigest(now) === digest;
}

function recordsGoneSelection(chat: OwnedChat, bundle: BundleRecord): boolean {
  if ((chat.catalogBrand ?? null) === null) return false;
  return (bundle.provenance.unavailable ?? []).some(
    (record) =>
      capabilityUnavailableDisposition(record) === 'gone' &&
      record.ref.via.kind === 'direct',
  );
}

function builtUnderOtherBrand(chat: OwnedChat, bundle: BundleRecord): boolean {
  const chatBrand = chat.catalogBrand ?? null;
  return chatBrand !== null && bundle.provenance.catalogBrand !== chatBrand;
}

function dropsCarriedSelections(
  bundle: BundleRecord,
  current: RemoteControlChatTabPluginSelections,
  next: RemoteControlChatTabPluginSelections,
): boolean {
  const records = bundle.provenance.unavailable;
  if (records === undefined) return dropsPluginSelections(current, next);
  const uncarried = selectionsOfRecords(
    records.filter(
      (record) =>
        record.ref.via.kind === 'direct' &&
        capabilityUnavailableDisposition(record) !== 'degraded',
    ),
  );
  return !isEmptyPluginSelection(
    subtractPluginSelections(
      subtractPluginSelections(current, next),
      uncarried,
    ),
  );
}

function selectionsOfRecords(
  records: readonly CapabilityUnavailable[],
): RemoteControlChatTabPluginSelections {
  return {
    collectionIds: [],
    skillRefs: records.flatMap(({ ref }) =>
      ref.kind === 'skill'
        ? [{ sourceId: ref.sourceId, skillName: ref.skillName }]
        : [],
    ),
    pluginRefs: records.flatMap(({ ref }) =>
      ref.kind === 'plugin'
        ? [{ marketplaceId: ref.marketplaceId, pluginName: ref.pluginName }]
        : [],
    ),
    mcpServerRefs: records.flatMap(({ ref }) =>
      ref.kind === 'mcpServer'
        ? [{ serverId: ref.serverId, configId: ref.configId }]
        : [],
    ),
  };
}

interface ConnectionFacts {
  readonly connections: ConnectionIndex | null;
  readonly removed: boolean;
  readonly unusable: boolean;
  readonly directOffKeys: ReadonlySet<string>;
  readonly deletedRefs: McpServerRef[];
  readonly bundleSelections: RemoteControlChatTabPluginSelections | undefined;
}

async function readConnectionFacts(
  chat: OwnedChat,
  bundle: BundleRecord | null,
  knownOverrides: OwnedChat['pluginSelectionOverrides'] | null,
  producerContext: () => Promise<ProducerContextResult>,
): Promise<ConnectionFacts> {
  const connectionIds = bundle === null ? [] : accountMcpConnectionIds(bundle);
  const directRefs = bundle === null ? [] : legacyDirectMcpRefs(bundle);
  const bundleSelections =
    bundle === null
      ? undefined
      : capabilityDetailsFromProvenance(bundle.provenance, []).selections;
  const customRefs = selectedCustomMcpRefs([
    bundleSelections,
    knownOverrides?.added,
    knownOverrides?.removed,
  ]);
  if (
    connectionIds.length === 0 &&
    customRefs.length === 0 &&
    directRefs.length === 0
  )
    return {
      connections: null,
      removed: false,
      unusable: false,
      directOffKeys: NO_KEYS,
      deletedRefs: [],
      bundleSelections,
    };
  const connections = connectionIndex(
    await listConnectionStatuses(chat.userId),
  );
  return {
    connections,
    removed: connectionIds.some((id) => !connections.byId.has(id)),
    unusable: connectionIds.some((id) => {
      const row = connections.byId.get(id);
      return row?.status === 'DISCONNECTED' || row?.enabled === false;
    }),
    directOffKeys: await legacyDirectOffKeys(
      connections,
      directRefs,
      producerContext,
    ),
    deletedRefs: customRefs.filter(
      (ref) => !connections.customKeys.has(mcpRefKey(ref)),
    ),
    bundleSelections,
  };
}

interface BundleAssessment {
  readonly hazards: ReadonlySet<TurnHazard>;
  readonly stale: boolean;
  readonly changedSkills?: readonly string[];
}

function unverifiedHazards(
  bundle: BundleRecord,
  hazard: 'unverifiable' | 'unowned' = 'unverifiable',
): Set<TurnHazard> {
  const hazards = new Set<TurnHazard>();
  if (
    bundle.provenance.resolved.some(
      (entry) => entry.kind === 'skill' || entry.kind === 'plugin',
    ) ||
    legacyDirectMcpRefs(bundle).length > 0
  )
    hazards.add(hazard);
  return hazards;
}

async function assessBundle(
  chat: OwnedChat,
  bundle: BundleRecord,
  selections: RemoteControlChatTabPluginSelections | null,
  connections: ConnectionIndex | null,
  producerContext: () => Promise<ProducerContextResult>,
  { recipientTurn = false, assessOnly = false } = {},
): Promise<BundleAssessment> {
  const directKeys = legacyDirectMcpRefs(bundle);
  const proxiedKeys = accountMcpConnectionIds(bundle).flatMap(
    (id): ProxiedCuratedMcpServer[] => {
      const row = connections?.byId.get(id);
      return row?.kind === 'CURATED'
        ? [{ key: row.serverKey, connectionBrand: row.brandExternalId }]
        : [];
    },
  );
  const carriesContent = bundle.provenance.resolved.some(
    (entry) => entry.kind === 'skill' || entry.kind === 'plugin',
  );
  const hazards = new Set<TurnHazard>();
  let changedSkills: readonly string[] = [];
  const recorded =
    isLegacyCapabilityBundleProvenance(bundle) ||
    bundle.unclaimedProxyServers === true ||
    builtUnderOtherBrand(chat, bundle) ||
    (!recipientTurn && recordsGoneSelection(chat, bundle));
  const recovery = mayRecover(chat, bundle, producerContext);
  const binding = accountBinding(chat, selections, bundle, producerContext);
  if (carriesContent || directKeys.length > 0 || proxiedKeys.length > 0) {
    const context = await producerContext();
    if (context === null) {
      return { hazards: unverifiedHazards(bundle, 'unowned'), stale: true };
    }
    if (context instanceof Response) {
      return { hazards: unverifiedHazards(bundle), stale: true };
    }
    try {
      const left = await capabilitiesThatLeft(
        bundle.provenance,
        {
          ...context,
          brandExternalId: assessOnly
            ? (bundle.provenance.catalogBrand ?? null)
            : (chat.catalogBrand ?? context.brandExternalId),
          ownerOrganizationId: chat.workspaceOwnerOrganizationId ?? null,
        },
        { direct: directKeys, proxied: proxiedKeys },
      );
      if (left.content) hazards.add('content_left');
      changedSkills = left.changed;
      if (left.directMcpServers) hazards.add('direct_mcp_left');
      if (left.proxiedMcpServers) hazards.add('proxied_mcp_left');
      if (left.unverifiable) hazards.add('unverifiable');
    } catch (error) {
      logger.warn('capability presence not checked before turn', {
        chatExternalId: chat.chatId,
        error: error instanceof Error ? error.message : String(error),
      });
      const unverified = unverifiedHazards(bundle);
      const bindingHazard = await binding;
      if (bindingHazard !== null) unverified.add(bindingHazard);
      return { hazards: unverified, stale: true };
    }
  }
  const bindingHazard = await binding;
  if (bindingHazard !== null) hazards.add(bindingHazard);
  const stale =
    recorded ||
    hazards.size > 0 ||
    changedSkills.length > 0 ||
    (await recovery) ||
    (selections !== null &&
      (await hasNewlyConnectedMcpServer(selections, bundle, producerContext)));
  return { hazards, stale, changedSkills };
}

async function mayRecover(
  chat: OwnedChat,
  bundle: BundleRecord,
  producerContext: () => Promise<ProducerContextResult>,
): Promise<boolean> {
  const records = bundle.provenance.unavailable ?? [];
  if (!records.some(isRecheckableRecord)) return false;
  try {
    const context = records.some(
      (record) =>
        isRecheckableRecord(record) && record.ref.kind !== 'mcpServer',
    )
      ? await producerContext()
      : null;
    return recheckMoved(
      records,
      await currentRecheckMarkers(records, {
        brandExternalId:
          chat.catalogBrand ?? bundle.provenance.catalogBrand ?? null,
        owner:
          context === null || context instanceof Response
            ? null
            : {
                user: context.user,
                ownerOrganizationId: chat.workspaceOwnerOrganizationId ?? null,
              },
      }),
    );
  } catch (error) {
    logger.warn('kept capabilities not rechecked before turn', {
      chatExternalId: chat.chatId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

async function rebuildOutcome(
  chat: OwnedChat,
  staged: boolean,
  connections: ConnectionIndex | null,
  producerContext: () => Promise<ProducerContextResult>,
  directOffKeys: ReadonlySet<string>,
  excluded: ReturnType<typeof filledDefaultRefs>,
): Promise<RebuildOutcome> {
  if (!staged) return { kind: 'not_staged' };
  const digest = nextBundleDigest(chat);
  if (digest === null) return { kind: 'staged', hazards: new Set() };
  return stagedHazards(
    chat,
    digest,
    connections,
    producerContext,
    directOffKeys,
    excluded,
  ).catch((error: unknown): RebuildOutcome => {
    logger.warn('staged capability bundle not checked before turn', {
      chatExternalId: chat.chatId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { kind: 'staged', hazards: new Set(['unverifiable']) };
  });
}

async function stagedHazards(
  chat: OwnedChat,
  digest: string,
  connections: ConnectionIndex | null,
  producerContext: () => Promise<ProducerContextResult>,
  directOffKeys: ReadonlySet<string>,
  excluded: ReturnType<typeof filledDefaultRefs>,
): Promise<RebuildOutcome> {
  const next = await getCapabilityBundleProvenanceByDigest(digest, prisma, {
    ownerUserId: chat.userId,
    chatExternalId: chat.chatId,
  });
  if (next === null)
    return { kind: 'staged', hazards: new Set(['unverifiable']) };
  const { hazards } = await assessBundle(
    chat,
    next,
    null,
    connections,
    producerContext,
  );
  const sent = new Set(hazards);
  if (legacyDirectMcpRefs(next).some((key) => directOffKeys.has(key)))
    sent.add('direct_mcp_left');
  const nextSelections = capabilityDetailsFromProvenance(
    next.provenance,
    [],
  ).selections;
  if (
    carriesWithdrawnOrganizationRefs(
      nextSelections,
      chat.organizationDefaults,
    ) ||
    carriesExcluded(
      nextSelections,
      excluded,
      chat.pluginSelectionOverrides?.added,
    )
  )
    sent.add('dropped_default');
  if (isBehindDefaults(chat) && (await nextBundleDropsDefaults(chat, excluded)))
    sent.add('dropped_default');
  return { kind: 'staged', hazards: sent };
}

function enforceTurnDecision(
  chat: OwnedChat,
  hazards: ReadonlySet<TurnHazard>,
  rebuild: RebuildOutcome,
  tooLarge: boolean,
  outcome: string,
): void {
  const decision = decideTurn(hazards, rebuild, tooLarge);
  const sent = rebuild.kind === 'staged' ? rebuild.hazards : hazards;
  if (decision.kind === 'run') {
    if (sent.size > 0)
      logger.warn('MCP server not rebuilt out; the proxy refuses it', {
        chatExternalId: chat.chatId,
        outcome,
      });
    return;
  }
  logger.warn('chat capabilities not reconciled; turn refused', {
    chatExternalId: chat.chatId,
    outcome,
    rebuild: rebuild.kind,
    hazards: [...sent],
  });
  throw new CloudCapabilityReconcileError(decision.reason);
}

function notRebuiltForChange(
  chat: OwnedChat,
  changedSkills: readonly string[],
  outcome: string,
): void {
  if (changedSkills.length === 0) return;
  logger.warn('updated custom skill not rebuilt into the bundle', {
    chatExternalId: chat.chatId,
    skillExternalIds: [...changedSkills],
    outcome,
  });
}

function nextBundleDigest(chat: OwnedChat): string | null {
  return (
    chat.pendingCapabilityBundleDigest ?? chat.activeCapabilityBundleDigest
  );
}

function isBehindDefaults(chat: OwnedChat): boolean {
  return (
    (chat.appliedDefaultsRevision ?? 0) <
      (chat.workspaceDefaultPluginSelectionsRevision ?? 0) ||
    organizationDefaultsBehind(
      chat.appliedOrganizationDefaultsRevision,
      organizationDefaultsRevisionOf(chat),
    )
  );
}

async function nextBundleDropsDefaults(
  chat: OwnedChat,
  excluded: ReturnType<typeof filledDefaultRefs>,
): Promise<boolean> {
  const overrides = chat.pluginSelectionOverrides ?? null;
  const digest = nextBundleDigest(chat);
  if (overrides === null || digest === null) return false;
  const bundle = await getCapabilityBundleProvenanceByDigest(digest, prisma, {
    ownerUserId: chat.userId,
    chatExternalId: chat.chatId,
  }).catch((): null => null);
  if (bundle === null) return true;
  return dropsPluginSelections(
    capabilityDetailsFromProvenance(bundle.provenance, []).selections,
    effectivePluginSelections(
      withoutRefs(chat.workspaceDefaultPluginSelections ?? null, excluded),
      overrides,
    ),
  );
}

function runExcluded(
  chat: OwnedChat,
  options: ReconcileChatCapabilitiesOptions,
): ReturnType<typeof filledDefaultRefs> {
  return options.unattended === true ? filledDefaultRefs(chat) : [];
}

async function accountBinding(
  chat: OwnedChat,
  selections: RemoteControlChatTabPluginSelections | null,
  bundle: BundleRecord,
  producerContext: () => Promise<ProducerContextResult>,
): Promise<TurnHazard | null> {
  if (selections === null) return null;
  try {
    return (await defaultAccountMoved(
      chat,
      selections,
      bundle,
      producerContext,
    ))
      ? 'account_moved'
      : null;
  } catch (error) {
    logger.warn('account binding not checked before turn', {
      chatExternalId: chat.chatId,
      error: error instanceof Error ? error.message : String(error),
    });
    return accountMcpConnectionIds(bundle).length > 0 ? 'unverifiable' : null;
  }
}

async function defaultAccountMoved(
  chat: OwnedChat,
  selections: RemoteControlChatTabPluginSelections,
  bundle: BundleRecord,
  producerContext: () => Promise<ProducerContextResult>,
): Promise<boolean> {
  if (
    (selections.mcpServerRefs ?? []).length === 0 &&
    selections.pluginRefs.length === 0
  )
    return false;
  if (!(await accountConnectionsOn(producerContext))) return false;
  const context = await producerContext();
  if (context instanceof Response || context === null) return false;
  const brand = chat.catalogBrand ?? context.brandExternalId;
  if (brand === null) return false;
  const servers = await defaultMoveServers(selections, (pluginOnly) =>
    resolveSelectionMcpServers(
      { pluginRefs: [...pluginOnly.pluginRefs], mcpServerRefs: [] },
      brand,
    ),
  );
  if (servers.length === 0) return false;
  return carriesMovedDefault(
    new Set(accountMcpConnectionIds(bundle)),
    servers,
    await listConnectionStatuses(context.user.id),
    mcpServerKeysLeftOut(bundle),
  );
}

function mcpServerKeysLeftOut(bundle: BundleRecord): Set<string> {
  return new Set([
    ...(bundle.provenance.unavailable ?? []).flatMap((record) =>
      record.ref.kind === 'mcpServer' ? [record.ref.serverId] : [],
    ),
    ...(bundle.provenance.skippedMcpServers ?? []).map(
      (entry) => entry.serverId,
    ),
  ]);
}

function accountMcpConnectionIds(bundle: BundleRecord): string[] {
  return [
    ...new Set(
      bundle.provenance.resolved.flatMap((entry) =>
        entry.kind === 'mcp' && entry.contentHash !== undefined
          ? [entry.contentHash]
          : [],
      ),
    ),
  ];
}

type McpServerRef = NonNullable<
  RemoteControlChatTabPluginSelections['mcpServerRefs']
>[number];

interface ConnectionIndex {
  readonly byId: ReadonlyMap<string, McpConnectionStatusRow>;
  readonly customKeys: ReadonlySet<string>;
  readonly curatedByKey: ReadonlyMap<string, readonly McpConnectionStatusRow[]>;
}

function legacyDirectMcpRefs(bundle: BundleRecord): string[] {
  return [
    ...new Set(
      bundle.provenance.resolved.flatMap((entry) =>
        entry.kind === 'mcp' && entry.contentHash === undefined
          ? [entry.ref]
          : [],
      ),
    ),
  ];
}

const NO_KEYS: ReadonlySet<string> = new Set();

async function legacyDirectOffKeys(
  connections: ConnectionIndex,
  keys: readonly string[],
  producerContext: () => Promise<ProducerContextResult>,
): Promise<ReadonlySet<string>> {
  const off = keys.filter((key) =>
    curatedMcpServerTurnedOff(connections.curatedByKey.get(key) ?? [], key),
  );
  const doubtful = keys.filter(
    (key) => !off.includes(key) && legacyDirectServerOff(connections, key),
  );
  if (doubtful.length > 0 && (await accountConnectionsOn(producerContext)))
    off.push(...doubtful);
  return new Set(off);
}

function legacyDirectServerOff(
  connections: ConnectionIndex,
  key: string,
): boolean {
  const rows = connections.curatedByKey.get(key) ?? [];
  if (rows.length > 1) return true;
  const [row] = rows;
  return (
    row !== undefined &&
    (row.status === 'DISCONNECTED' || row.enabled === false)
  );
}

async function accountConnectionsOn(
  producerContext: () => Promise<ProducerContextResult>,
): Promise<boolean> {
  const context = await producerContext();
  if (context instanceof Response || context === null) return false;
  return !isGuestPrincipal(context.user);
}

function mcpRefKey(ref: McpServerRef): string {
  return JSON.stringify([ref.serverId, ref.configId]);
}

function connectionIndex(
  rows: readonly McpConnectionStatusRow[],
): ConnectionIndex {
  return {
    byId: new Map(rows.map((row) => [row.id, row])),
    customKeys: new Set(
      rows.flatMap((row) =>
        row.kind === 'CUSTOM' || row.kind === 'DESKTOP'
          ? [mcpRefKey({ serverId: row.serverKey, configId: row.configId })]
          : [],
      ),
    ),
    curatedByKey: rows.reduce((byKey, row) => {
      if (row.kind === 'CURATED')
        byKey.set(row.serverKey, [...(byKey.get(row.serverKey) ?? []), row]);
      return byKey;
    }, new Map<string, McpConnectionStatusRow[]>()),
  };
}

function selectedCustomMcpRefs(
  selections: readonly (RemoteControlChatTabPluginSelections | undefined)[],
): McpServerRef[] {
  const refs = new Map<string, McpServerRef>();
  for (const ref of selections.flatMap((entry) => entry?.mcpServerRefs ?? []))
    if (ref.serverId.startsWith('custom:')) refs.set(mcpRefKey(ref), ref);
  return [...refs.values()];
}

function withoutMcpServerRefs(
  overrides: PluginSelectionOverrides,
  refs: readonly McpServerRef[],
): PluginSelectionOverrides {
  const drop = new Set(refs.map(mcpRefKey));
  const names = (selections: RemoteControlChatTabPluginSelections): boolean =>
    (selections.mcpServerRefs ?? []).some((ref) => drop.has(mcpRefKey(ref)));
  if (!names(overrides.added) && !names(overrides.removed)) return overrides;
  const keep = (
    selections: RemoteControlChatTabPluginSelections,
  ): RemoteControlChatTabPluginSelections => ({
    ...selections,
    mcpServerRefs: (selections.mcpServerRefs ?? []).filter(
      (ref) => !drop.has(mcpRefKey(ref)),
    ),
  });
  return { added: keep(overrides.added), removed: keep(overrides.removed) };
}

async function chatAfterSwap(
  chat: OwnedChat,
  result: ChatCapabilityHotSwapResult,
): Promise<OwnedChat | null> {
  switch (result.kind) {
    case 'staged':
    case 'unchanged-empty':
      return (await getOwnedChat(chat.userId, chat.chatId)) ?? chat;
    case 'conflict':
    case 'defaults-changed':
      return (await getOwnedChat(chat.userId, chat.chatId)) ?? chat;
    case 'bundle-too-large':
      logger.warn('reconciled bundle over the size limit', {
        chatExternalId: chat.chatId,
        message: result.message,
      });
      return null;
    case 'producer-response':
    case 'unauthorized':
      logger.warn('no producer context; defaults not reconciled', {
        chatExternalId: chat.chatId,
      });
      return null;
  }
}

async function recordLegacyOverrides(
  chat: OwnedChat,
  overrides: PluginSelectionOverrides,
  appliedDefaultsRevision: number,
  appliedOrganizationDefaultsRevision: number | null,
): Promise<OwnedChat> {
  try {
    await recordChatPluginSelectionState(
      chat,
      {
        overrides,
        appliedDefaultsRevision,
        appliedOrganizationDefaultsRevision,
      },
      { expectedVersion: chat.capabilityBundleStateVersion },
    );
  } catch (error) {
    if (!(error instanceof CloudCapabilityStateConflictError)) throw error;
  }
  return (await getOwnedChat(chat.userId, chat.chatId)) ?? chat;
}

const CONNECTION_REASONS: ReadonlySet<CapabilityUnavailable['reason']> =
  new Set([
    'not_connected',
    'needs_reconnect',
    'turned_off',
    'connections_unavailable',
  ]);

interface ConnectionSkip {
  readonly ref: Extract<CapabilityUnavailable['ref'], { kind: 'mcpServer' }>;
  readonly reason: CapabilityUnavailable['reason'];
}

function connectionSkips(bundle: BundleRecord): readonly ConnectionSkip[] {
  const records = bundle.provenance.unavailable;
  if (records !== undefined)
    return records.flatMap((record) =>
      record.ref.kind === 'mcpServer' && CONNECTION_REASONS.has(record.reason)
        ? [{ ref: record.ref, reason: record.reason }]
        : [],
    );
  return (bundle.provenance.skippedMcpServers ?? []).map((entry) => ({
    ref: {
      kind: 'mcpServer' as const,
      serverId: entry.serverId,
      configId: entry.configId,
      via: entry.via,
    },
    reason: entry.reason,
  }));
}

async function hasNewlyConnectedMcpServer(
  selections: RemoteControlChatTabPluginSelections,
  bundle: BundleRecord,
  producerContext: () => Promise<ProducerContextResult>,
): Promise<boolean> {
  const skipped = connectionSkips(bundle).filter(({ ref }) =>
    ref.via.kind === 'direct'
      ? (selections.mcpServerRefs ?? []).some(
          (selected) =>
            selected.serverId === ref.serverId &&
            selected.configId === ref.configId,
        )
      : selections.pluginRefs.some(
          (plugin) =>
            ref.via.kind === 'plugin' &&
            plugin.marketplaceId === ref.via.marketplaceId &&
            plugin.pluginName === ref.via.pluginName,
        ),
  );
  if (skipped.length === 0) return false;
  if (!(await accountConnectionsOn(producerContext)))
    return await turnedBackOn(skipped, producerContext);
  const context = await producerContext();
  if (context instanceof Response || context === null) return false;
  const connections = await listConnectionStatuses(context.user.id);
  const resolvedConnectionIds = new Set(accountMcpConnectionIds(bundle));
  const usable = skipped.flatMap(({ ref }) => {
    const kind = ref.serverId.startsWith('custom:')
      ? 'CUSTOM'
      : isDesktopServerKey(ref.serverId)
        ? 'DESKTOP'
        : 'CURATED';
    const ofKind = connections.filter((row) => row.kind === kind);
    const connection =
      kind !== 'CURATED'
        ? ofKind.find(
            (row) =>
              row.serverKey === ref.serverId && row.configId === ref.configId,
          )
        : ref.via.kind === 'plugin'
          ? resolvePluginAccountMcpServer(
              ofKind,
              ref.serverId,
              selections.mcpServerRefs ?? [],
            )
          : resolveAccountMcpRef(ofKind, ref);
    return connection?.status === 'CONNECTED' &&
      connection.enabled &&
      !resolvedConnectionIds.has(connection.id)
      ? [connection]
      : [];
  });
  return (
    usable.some(
      (connection) =>
        connection.kind === 'CUSTOM' || connection.kind === 'DESKTOP',
    ) || (await someListedByConnectionBrand(usable))
  );
}

async function someListedByConnectionBrand(
  connections: readonly McpConnectionStatusRow[],
): Promise<boolean> {
  const byBrand = new Map<string, string[]>();
  for (const { kind, serverKey, brandExternalId } of connections)
    if (kind === 'CURATED' && brandExternalId !== null)
      byBrand.set(brandExternalId, [
        ...(byBrand.get(brandExternalId) ?? []),
        serverKey,
      ]);
  const listed = await Promise.all(
    [...byBrand].map(async ([brand, keys]) => {
      const missing = await missingCloudUsableCuratedMcpKeys(brand, keys);
      return keys.some((key) => !missing.has(key));
    }),
  );
  return listed.includes(true);
}

async function turnedBackOn(
  skipped: readonly ConnectionSkip[],
  producerContext: () => Promise<ProducerContextResult>,
): Promise<boolean> {
  const keys = skipped.flatMap(({ ref, reason }) =>
    reason === 'turned_off' && !ref.serverId.startsWith('custom:')
      ? [ref.serverId]
      : [],
  );
  if (keys.length === 0) return false;
  const context = await producerContext();
  if (context instanceof Response || context === null) return false;
  if (isGuestPrincipal(context.user)) return false;
  const rows = await listConnectionStatuses(context.user.id);
  return keys.some((key) => !curatedMcpServerTurnedOff(rows, key));
}
