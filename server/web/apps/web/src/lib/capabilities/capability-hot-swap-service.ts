import { prisma } from '@/lib/prisma';
import { createHash } from 'node:crypto';
import {
  capabilityUnavailableDisposition,
  type CapabilityUnavailable,
} from '@canopy/protocol/capability-bundle';
import { measureCloudLatency } from '@/lib/cloud/cloud-latency';
import { cloudWorktreeCombining } from '@/lib/cloud/cloud-worktree-errors';
import { CloudWorkspaceDefaultsConflictError } from '@/lib/cloud/cloud-errors';
import { loggerFor } from '@/lib/logger';
import {
  CloudCapabilityStateConflictError,
  getOwnedChat,
  lockManagedChatCapabilityScopeInTransaction,
  lockManagedChatCapabilityRowInTransaction,
  pruneWorkspaceDefaultPluginSelectionsInTransaction,
  pruneWorkspaceDefaultPluginSelections,
  recordChatPluginSelectionState,
  readManagedChatCapabilityTargetInTransaction,
  stageManagedChatCapabilityBundleInTransaction,
  stageChatCapabilityBundle,
  type ChatPluginSelectionState,
  type ManagedChatCapabilityTarget,
  type OwnedChat,
  type StagedCapabilityBundle,
} from '@/lib/cloud/cloud-service';
import {
  CapabilityBundleTooLargeError,
  capabilityDetailsFromBundle,
  capabilityDetailsForChat,
  goneRecordsHoldForChat,
  hasCapabilitySelections,
  parsePluginSelectionsInput,
  workspaceInstructionBlocks,
  type CloudChatCapabilityDetails,
} from '@/lib/capabilities/cloud-chat-capabilities';
import {
  capabilityDetailsForDigest,
  getCapabilityBundleByDigest,
  getCapabilityBundleDetailsByDigests,
  getCapabilityBundleProvenanceByDigest,
  getOrCreateCapabilityBundle,
} from '@/lib/capabilities/capability-bundle-service';
import { syncCapabilityBundleBlobs } from '@/lib/capabilities/capability-blob-sync';
import {
  resolveCapabilityBundle,
  type ChatCapabilityCaller,
  type ResolvedCapabilityBundle,
} from '@/lib/capabilities/capability-bundle-producer';
import {
  chatDefaultPluginSelections,
  effectivePluginSelections,
  inheritedPluginSelections,
  intersectPluginSelections,
  isEmptyPluginSelection,
  NO_PLUGIN_SELECTION_OVERRIDES,
  organizationDefaultsRevisionOf,
  pluginDefaultsRevision,
  type PluginSelectionOverrides,
  samePluginSelectionOverrides,
  samePluginSelections,
  legacyChatPluginSelectionOverrides,
  selectionsOfUnavailableRecords,
  splitPluginSelections,
  subtractPluginSelections,
  withSelectionOwnersRestored,
  workspaceOwnDefaultsOf,
} from '@/lib/capabilities/plugin-selection-overrides';
import { resolveChatOwnerCapabilityProducerContext } from '@/lib/capabilities/cloud-chat-capability-request';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import type { Prisma } from '../../../generated/client';
import type { ManagedCasResult } from '@/lib/cloud/managed-setters';
import { withoutRefs } from './capability-run-variant';

const logger = loggerFor('capability-hot-swap');

export interface PrunedCapability {
  readonly kind: CapabilityUnavailable['ref']['kind'];
  readonly displayName?: string;
  readonly ref?: CapabilityUnavailable['ref'];
}

export type ChatCapabilityHotSwapResult =
  | {
      readonly kind: 'unchanged-empty';
      readonly capabilityBundleStateVersion: number;
      readonly defaultsRevision: string;
    }
  | { readonly kind: 'producer-response'; readonly response: Response }
  | { readonly kind: 'unauthorized' }
  | { readonly kind: 'bundle-too-large'; readonly message: string }
  | { readonly kind: 'conflict'; readonly message: string }
  | { readonly kind: 'defaults-changed' }
  | {
      readonly kind: 'staged';
      readonly staged: StagedCapabilityBundle;
      readonly details: CloudChatCapabilityDetails | undefined;
      readonly inheritedSelections?: RemoteControlChatTabPluginSelections;
      readonly defaultsRevision?: string;
      readonly pruned?: readonly PrunedCapability[];
    };

export interface CapabilitySaveAnswer {
  readonly capabilityBundles: StagedCapabilityBundle['capabilityBundles'];
  readonly capabilityBundleStateVersion: number;
  readonly outcome: StagedCapabilityBundle['outcome'];
  readonly capabilitySelections?: CloudChatCapabilityDetails['selections'];
  readonly inheritedCapabilitySelections?: RemoteControlChatTabPluginSelections;
  readonly capabilityDefaultsRevision?: string;
  readonly capabilityUnavailable?: CloudChatCapabilityDetails['unavailable'];
  readonly capabilityPruned?: readonly PrunedCapability[];
  readonly warnings: readonly string[];
}

export function hotSwapAnswer(
  result: Extract<
    ChatCapabilityHotSwapResult,
    { kind: 'unchanged-empty' | 'staged' }
  >,
): CapabilitySaveAnswer {
  if (result.kind === 'unchanged-empty')
    return {
      capabilityBundles: {},
      capabilityBundleStateVersion: result.capabilityBundleStateVersion,
      outcome: 'unchanged' as const,
      capabilityDefaultsRevision: result.defaultsRevision,
      warnings: [],
    };
  const { staged, details, inheritedSelections, defaultsRevision, pruned } =
    result;
  return {
    capabilityBundles: staged.capabilityBundles,
    capabilityBundleStateVersion: staged.capabilityBundleStateVersion,
    outcome: staged.outcome,
    ...(details === undefined
      ? {}
      : { capabilitySelections: details.selections }),
    ...(inheritedSelections === undefined
      ? {}
      : { inheritedCapabilitySelections: inheritedSelections }),
    ...(defaultsRevision === undefined
      ? {}
      : { capabilityDefaultsRevision: defaultsRevision }),
    ...(details?.unavailable === undefined
      ? {}
      : { capabilityUnavailable: details.unavailable }),
    ...(pruned === undefined ? {} : { capabilityPruned: pruned }),
    warnings: details?.warnings ?? [],
  };
}

export interface SwapChatCapabilitiesOptions {
  readonly expectedVersion?: number;
  readonly recipientTurn?: boolean;
  readonly holdDefaultsRevision?: true;
  readonly excluded?: Parameters<typeof withoutRefs>[1];
}

function writeGuardsOf(options: SwapChatCapabilitiesOptions | undefined): {
  readonly expectedVersion?: number;
  readonly holdDefaultsRevision?: true;
} {
  return {
    ...(options?.expectedVersion === undefined
      ? {}
      : { expectedVersion: options.expectedVersion }),
    ...(options?.holdDefaultsRevision === true
      ? { holdDefaultsRevision: true as const }
      : {}),
  };
}

export async function hotSwapChatCapabilities(
  chat: OwnedChat,
  requested: RemoteControlChatTabPluginSelections,
  resolveProducerContext: () => Promise<ChatCapabilityCaller | Response | null>,
  basedOnDefaultsRevision?: string,
): Promise<ChatCapabilityHotSwapResult> {
  if (chat.worktree?.combining === true) throw cloudWorktreeCombining();
  if (
    basedOnDefaultsRevision !== undefined &&
    basedOnDefaultsRevision !==
      pluginDefaultsRevision(
        chat.workspaceDefaultPluginSelectionsRevision ?? 0,
        chat.organizationDefaults,
      )
  )
    return { kind: 'defaults-changed' };
  const selections = await withChatSelectionOwners(chat, requested);
  const goneLeftOut = await goneDefaultsLeftOut(chat, selections);
  const wanted =
    goneLeftOut.length === 0
      ? selections
      : effectivePluginSelections(selections, {
          added: selectionsOfRecords(goneLeftOut),
          removed: EMPTY_SELECTIONS,
        });
  return swapChatCapabilities(
    chat,
    {
      overrides: splitPluginSelections(
        wanted,
        chat.workspaceDefaultPluginSelections,
        chat.pluginSelectionOverrides,
      ),
      appliedDefaultsRevision:
        chat.workspaceDefaultPluginSelectionsRevision ?? 0,
      appliedOrganizationDefaultsRevision: organizationDefaultsRevisionOf(chat),
    },
    resolveProducerContext,
    basedOnDefaultsRevision === undefined
      ? undefined
      : { holdDefaultsRevision: true },
  );
}

const ownDefaultsOf = workspaceOwnDefaultsOf;

async function withChatSelectionOwners(
  chat: OwnedChat,
  requested: RemoteControlChatTabPluginSelections,
): Promise<RemoteControlChatTabPluginSelections> {
  const layer = chat.organizationDefaults ?? null;
  const allOwned =
    requested.skillRefs.every((ref) => ref.owner !== undefined) &&
    requested.pluginRefs.every((ref) => ref.owner !== undefined);
  if (allOwned || layer === null) return requested;
  return withSelectionOwnersRestored(requested, {
    previous: effectivePluginSelections(
      chat.workspaceDefaultPluginSelections ?? null,
      await managedChatPluginSelectionOverrides(chat),
    ),
    layer,
  });
}

async function goneDefaultsLeftOut(
  chat: OwnedChat,
  selections: RemoteControlChatTabPluginSelections,
): Promise<CapabilityUnavailable[]> {
  const defaults = chat.workspaceDefaultPluginSelections;
  if (defaults === null || defaults === undefined) return [];
  const leftOut = subtractPluginSelections(defaults, selections);
  if (isEmptyPluginSelection(leftOut)) return [];
  const digest =
    chat.pendingCapabilityBundleDigest ?? chat.activeCapabilityBundleDigest;
  if (digest === null) return [];
  const bundle = await getCapabilityBundleProvenanceByDigest(digest, prisma, {
    ownerUserId: chat.userId,
    chatExternalId: chat.chatId,
  });
  if (
    bundle === null ||
    !goneRecordsHoldForChat(bundle.provenance.catalogBrand, chat.catalogBrand)
  )
    return [];
  return goneDirectOf(bundle.provenance.unavailable ?? []).filter(
    (record) =>
      !isEmptyPluginSelection(
        intersectPluginSelections(leftOut, selectionsOfRecords([record])),
      ),
  );
}

function prunedCapability(record: CapabilityUnavailable): PrunedCapability {
  return {
    kind: record.ref.kind,
    ...(record.displayName === undefined
      ? {}
      : { displayName: record.displayName }),
    ref: record.ref,
  };
}

export async function swapChatCapabilities(
  chat: OwnedChat,
  selection: ChatPluginSelectionState,
  resolveProducerContext: () => Promise<ChatCapabilityCaller | Response | null>,
  options?: SwapChatCapabilitiesOptions,
): Promise<ChatCapabilityHotSwapResult> {
  const excluded = options?.excluded ?? [];
  const defaults = withoutRefs(chat.workspaceDefaultPluginSelections, excluded);
  const selections = effectivePluginSelections(defaults, selection.overrides);
  const instructions = workspaceInstructionBlocks(
    chat.workspaceDefaultAgentInstructions,
  );

  const effectivelyEmpty =
    !hasCapabilitySelections(selections) && instructions.length === 0;
  if (
    effectivelyEmpty &&
    chat.activeCapabilityBundleDigest === null &&
    chat.pendingCapabilityBundleDigest === null
  ) {
    try {
      const committed = await recordChatPluginSelectionState(
        chat,
        selection,
        writeGuardsOf(options),
      );
      return {
        kind: 'unchanged-empty',
        capabilityBundleStateVersion: committed.capabilityBundleStateVersion,
        defaultsRevision: pluginDefaultsRevision(
          selection.appliedDefaultsRevision,
          chat.organizationDefaults,
        ),
      };
    } catch (error) {
      if (error instanceof CloudCapabilityStateConflictError) {
        return { kind: 'conflict', message: error.message };
      }
      if (error instanceof CloudWorkspaceDefaultsConflictError) {
        return { kind: 'defaults-changed' };
      }
      throw error;
    }
  }

  const latencyFields = {
    chatId: chat.chatId,
    agentSessionId: chat.coreAgentSessionId,
  };
  const producerContext = await measureCloudLatency(
    'producer_context',
    latencyFields,
    resolveProducerContext,
  );
  if (producerContext instanceof Response) {
    return { kind: 'producer-response', response: producerContext };
  }
  if (producerContext === null) {
    return { kind: 'unauthorized' };
  }
  const brandExternalId = chat.catalogBrand ?? producerContext.brandExternalId;
  if (brandExternalId === null) {
    return { kind: 'unauthorized' };
  }
  const ownerContext = {
    ...producerContext,
    brandExternalId,
    ownerOrganizationId: chat.workspaceOwnerOrganizationId ?? null,
    ownerUserId: chat.userId,
  };
  let resolved: ResolvedCapabilityBundle;
  let committedSelection: PrunedSelectionState = selection;
  const pruned: PrunedCapability[] = [];
  try {
    const resolve = (
      next: RemoteControlChatTabPluginSelections,
    ): Promise<ResolvedCapabilityBundle> =>
      measureCloudLatency('resolve_bundle', latencyFields, () =>
        resolveCapabilityBundle(next, ownerContext, { instructions }),
      );
    const first = await resolve(selections);
    if (options?.recipientTurn === true) {
      resolved = first;
    } else {
      const outcome = await pruneGoneSelections(
        chat,
        selection,
        defaults,
        first,
        resolve,
        excluded,
      );
      resolved = outcome.resolved;
      committedSelection = outcome.selection;
      pruned.push(...outcome.pruned);
    }
  } catch (error) {
    if (error instanceof CapabilityBundleTooLargeError) {
      return { kind: 'bundle-too-large', message: error.message };
    }
    throw error;
  }
  const stagedSelection: ChatPluginSelectionState = {
    overrides: committedSelection.overrides,
    appliedDefaultsRevision: committedSelection.appliedDefaultsRevision,
    ...(committedSelection.appliedOrganizationDefaultsRevision === undefined
      ? {}
      : {
          appliedOrganizationDefaultsRevision:
            committedSelection.appliedOrganizationDefaultsRevision,
        }),
  };
  const stagedDefaults = withoutRefs(
    committedSelection.defaults ?? defaults,
    excluded,
  );
  const synchronized = await measureCloudLatency(
    'blob_sync',
    latencyFields,
    () =>
      syncCapabilityBundleBlobs(chat.accountId, {
        digest: resolved.digest,
        payload: resolved.bundle,
      }),
  );
  await measureCloudLatency('persist_bundle', latencyFields, () =>
    getOrCreateCapabilityBundle({
      bundle: synchronized.payload,
      digest: synchronized.digest,
      userId: chat.userId,
      chatExternalId: chat.chatId,
    }),
  );
  let staged: StagedCapabilityBundle;
  try {
    staged = await measureCloudLatency('stage', latencyFields, () =>
      stageChatCapabilityBundle(
        chat,
        synchronized.digest,
        synchronized.digest,
        { selection: stagedSelection, ...writeGuardsOf(options) },
      ),
    );
  } catch (error) {
    if (error instanceof CloudCapabilityStateConflictError) {
      return { kind: 'conflict', message: error.message };
    }
    if (error instanceof CloudWorkspaceDefaultsConflictError) {
      return { kind: 'defaults-changed' };
    }
    throw error;
  }
  const namedDigest =
    staged.capabilityBundles.pendingBundle?.digest ??
    staged.capabilityBundles.activeBundle?.digest;
  const namedDetails = await capabilityDetailsForDigest(namedDigest, {
    digest: synchronized.digest,
    bundle: synchronized.payload,
  });
  const details =
    namedDetails === undefined
      ? undefined
      : capabilityDetailsForChat(namedDetails, chat.catalogBrand);
  return {
    kind: 'staged',
    staged,
    details,
    ...(namedDigest === synchronized.digest &&
    !isEmptyPluginSelection(stagedDefaults)
      ? {
          inheritedSelections: inheritedPluginSelections(
            stagedDefaults,
            stagedSelection.overrides,
          ),
        }
      : {}),
    ...(namedDigest === synchronized.digest
      ? {
          defaultsRevision: pluginDefaultsRevision(
            stagedSelection.appliedDefaultsRevision,
            chat.organizationDefaults,
          ),
        }
      : {}),
    ...(pruned.length === 0 ? {} : { pruned }),
  };
}

async function pruneGoneSelections(
  chat: OwnedChat,
  selection: ChatPluginSelectionState,
  defaults: RemoteControlChatTabPluginSelections | null | undefined,
  first: ResolvedCapabilityBundle,
  resolve: (
    next: RemoteControlChatTabPluginSelections,
  ) => Promise<ResolvedCapabilityBundle>,
  excluded: Parameters<typeof withoutRefs>[1],
): Promise<{
  readonly resolved: ResolvedCapabilityBundle;
  readonly selection: PrunedSelectionState;
  readonly pruned: PrunedCapability[];
}> {
  let resolved = first;
  let committed: PrunedSelectionState = selection;
  const pruned: PrunedCapability[] = [];
  let dropped: RemoteControlChatTabPluginSelections | null = null;
  for (let pass = 0; pass < MAX_PRUNE_PASSES; pass += 1) {
    if (
      !goneRecordsHoldForChat(
        resolved.bundle.provenance.catalogBrand,
        chat.catalogBrand,
      )
    )
      break;
    const gone = goneDirectRecords(resolved);
    if (gone.length === 0) break;
    const pruning = await withoutGoneRefs(
      chat,
      committed,
      selectionsOfRecords(gone),
    );
    committed = pruning.selection;
    const taken = gone.filter((record) =>
      isEmptyPluginSelection(
        intersectPluginSelections(
          pruning.unpruned,
          selectionsOfRecords([record]),
        ),
      ),
    );
    if (taken.length === 0) break;
    const takenSelections = selectionsOfRecords(taken);
    pruned.push(...taken.map(prunedCapability));
    dropped =
      dropped === null
        ? takenSelections
        : effectivePluginSelections(dropped, {
            added: takenSelections,
            removed: EMPTY_SELECTIONS,
          });
    resolved = await resolve(
      subtractPluginSelections(
        effectivePluginSelections(
          withoutRefs(committed.defaults ?? defaults, excluded),
          committed.overrides,
        ),
        dropped,
      ),
    );
  }
  return { resolved, selection: committed, pruned };
}

const MAX_PRUNE_PASSES = 2;

const EMPTY_SELECTIONS: RemoteControlChatTabPluginSelections = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
  mcpServerRefs: [],
};

function goneDirectRecords(
  resolved: ResolvedCapabilityBundle,
): CapabilityUnavailable[] {
  return goneDirectOf(resolved.bundle.provenance.unavailable ?? []);
}

function goneDirectOf(
  records: readonly CapabilityUnavailable[],
): CapabilityUnavailable[] {
  return records.filter(
    (record) =>
      capabilityUnavailableDisposition(record) === 'gone' &&
      record.ref.via.kind === 'direct',
  );
}

function selectionsOfRecords(
  records: readonly CapabilityUnavailable[],
): RemoteControlChatTabPluginSelections {
  return selectionsOfUnavailableRecords(records);
}

interface PrunedSelectionState extends ChatPluginSelectionState {
  readonly defaults?: RemoteControlChatTabPluginSelections | null;
}

async function withoutGoneRefs(
  chat: OwnedChat,
  selection: PrunedSelectionState,
  gone: RemoteControlChatTabPluginSelections,
): Promise<{
  readonly selection: PrunedSelectionState;
  readonly unpruned: RemoteControlChatTabPluginSelections;
}> {
  const defaults =
    selection.defaults === undefined
      ? chat.workspaceDefaultPluginSelections
      : selection.defaults;
  const overrides = {
    added: subtractPluginSelections(selection.overrides.added, gone),
    removed: selection.overrides.removed,
  };
  const inherited = intersectPluginSelections(defaults, gone);
  if (isEmptyPluginSelection(inherited))
    return {
      selection: { ...selection, overrides },
      unpruned: EMPTY_SELECTIONS,
    };
  const own = intersectPluginSelections(ownDefaultsOf(chat), inherited);
  const organizationOnly = subtractPluginSelections(inherited, own);
  const withoutOrganizationOnly = (
    next: RemoteControlChatTabPluginSelections | null | undefined,
  ): RemoteControlChatTabPluginSelections | null =>
    next === null || next === undefined
      ? null
      : isEmptyPluginSelection(organizationOnly)
        ? next
        : subtractPluginSelections(next, organizationOnly);
  if (isEmptyPluginSelection(own))
    return {
      selection: {
        ...selection,
        overrides,
        defaults: withoutOrganizationOnly(defaults),
      },
      unpruned: EMPTY_SELECTIONS,
    };
  const next = await pruneGoneDefaults(
    chat,
    selection.defaults === undefined
      ? (chat.workspaceDefaultPluginSelectionsRevision ?? 0)
      : selection.appliedDefaultsRevision,
    own,
  );
  return next === null
    ? {
        selection: {
          ...selection,
          overrides,
          ...(isEmptyPluginSelection(organizationOnly)
            ? {}
            : { defaults: withoutOrganizationOnly(defaults) }),
        },
        unpruned: own,
      }
    : {
        selection: {
          overrides,
          appliedDefaultsRevision: next.revision,
          ...(selection.appliedOrganizationDefaultsRevision === undefined
            ? {}
            : {
                appliedOrganizationDefaultsRevision:
                  selection.appliedOrganizationDefaultsRevision,
              }),
          defaults: withoutOrganizationOnly(
            chatDefaultPluginSelections(
              next.defaults,
              chat.organizationDefaults,
            ),
          ),
        },
        unpruned: EMPTY_SELECTIONS,
      };
}

async function pruneGoneDefaults(
  chat: OwnedChat,
  expectedRevision: number,
  drop: RemoteControlChatTabPluginSelections,
): Promise<{
  readonly defaults: RemoteControlChatTabPluginSelections | null;
  readonly revision: number;
} | null> {
  try {
    return (
      (await pruneWorkspaceDefaultPluginSelections(
        chat.userId,
        chat.workspaceId,
        expectedRevision,
        drop,
      )) ??
      (await pruneWorkspaceDefaultPluginSelections(
        chat.userId,
        chat.workspaceId,
        null,
        drop,
      ))
    );
  } catch (error) {
    logger.warn('gone capabilities not pruned from project defaults', {
      chatExternalId: chat.chatId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export interface ManagedChatSelectionObservation {
  readonly token: string;
}

export interface PreparedManagedChatCapabilities {
  readonly preparedVersion: 1;
  readonly bundleDigest: string;
  readonly observations: {
    readonly selectionObservation: ManagedChatSelectionObservation;
    readonly targetToken: string;
    readonly requestedSelectionDigest: string;
  };
  readonly proposedPruning: {
    readonly sourceBundleDigests: readonly string[];
    readonly goneRefsDigest: string;
    readonly defaultRefsDigest: string;
  };
}

export type PrepareManagedChatCapabilitiesResult =
  | PreparedManagedChatCapabilities
  | { readonly status: 'not_found' }
  | {
      readonly status: 'unavailable';
      readonly reason: 'catalog_brand_unknown';
    };

export interface ManagedChatCapabilitiesValue {
  readonly selectionObservation: ManagedChatSelectionObservation;
  readonly bundleDigest: string | null;
}

interface CanonicalPluginSelections {
  readonly unresolvedCapabilities: readonly string[];
  readonly collectionIds: readonly string[];
  readonly skillRefs: readonly string[];
  readonly pluginRefs: readonly string[];
  readonly mcpServerRefs: readonly string[];
}

function jsonText(value: unknown): string {
  const serialized = JSON.stringify(value);
  if (serialized === undefined)
    throw new Error('value is not JSON serializable');
  return serialized;
}

function digestJson(value: unknown): string {
  return createHash('sha256')
    .update(jsonText(value), 'utf8')
    .digest('base64url');
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
}

function canonicalPluginSelections(
  selections: RemoteControlChatTabPluginSelections | null | undefined,
): CanonicalPluginSelections {
  return {
    unresolvedCapabilities: sortedUnique(
      (selections?.unresolvedCapabilities ?? []).map((entry) =>
        jsonText(entry),
      ),
    ),
    collectionIds: sortedUnique([
      ...(selections?.collectionIds ?? []),
      ...(selections?.bundleIds ?? []),
    ]),
    skillRefs: sortedUnique(
      (selections?.skillRefs ?? []).map((ref) =>
        jsonText([ref.sourceId, ref.skillName]),
      ),
    ),
    pluginRefs: sortedUnique(
      (selections?.pluginRefs ?? []).map((ref) =>
        jsonText([ref.marketplaceId, ref.pluginName]),
      ),
    ),
    mcpServerRefs: sortedUnique(
      (selections?.mcpServerRefs ?? []).map((ref) =>
        jsonText([ref.serverId, ref.configId]),
      ),
    ),
  };
}

function selectionDigest(
  selections: RemoteControlChatTabPluginSelections | null | undefined,
): string {
  return digestJson(canonicalPluginSelections(selections));
}

function selectionObservationToken(args: {
  userId: number;
  chatExternalId: string;
  workspaceExternalId: string;
  catalogBrand: string | null;
  pluginSelectionOverrides: ChatPluginSelectionState['overrides'] | null;
  appliedDefaultsRevision: number;
  workspaceDefaultPluginSelectionsRevision: number;
  appliedOrganizationDefaultsRevision: number | null;
  organizationDefaultsRevision: number | null;
  effectiveSelections: RemoteControlChatTabPluginSelections;
}): ManagedChatSelectionObservation {
  return {
    token: digestJson({
      ...(args.appliedOrganizationDefaultsRevision === null &&
      args.organizationDefaultsRevision === null
        ? {}
        : {
            organizationDefaults: {
              applied: args.appliedOrganizationDefaultsRevision,
              current: args.organizationDefaultsRevision,
            },
          }),
      userId: args.userId,
      chatExternalId: args.chatExternalId,
      workspaceExternalId: args.workspaceExternalId,
      catalogBrand: args.catalogBrand,
      pluginSelectionOverrides:
        args.pluginSelectionOverrides === null
          ? null
          : {
              added: canonicalPluginSelections(
                args.pluginSelectionOverrides.added,
              ),
              removed: canonicalPluginSelections(
                args.pluginSelectionOverrides.removed,
              ),
            },
      appliedDefaultsRevision: args.appliedDefaultsRevision,
      workspaceDefaultPluginSelectionsRevision:
        args.workspaceDefaultPluginSelectionsRevision,
      effectiveSelections: canonicalPluginSelections(args.effectiveSelections),
    }),
  };
}

function managedTargetToken(
  userId: number,
  chatExternalId: string,
  workspaceExternalId: string,
): string {
  return digestJson({ userId, chatExternalId, workspaceExternalId });
}

function currentLegacyBundleDigest(
  target: ManagedChatCapabilityTarget,
): string | null {
  if (target.capabilityBundleDeliveryAcceptanceUnknown) {
    return (
      target.deliveredCapabilityBundleDigest ??
      target.activeCapabilityBundleDigest
    );
  }
  return (
    target.pendingCapabilityBundleDigest ?? target.activeCapabilityBundleDigest
  );
}

async function selectionObservationForTarget(
  tx: Prisma.TransactionClient,
  target: ManagedChatCapabilityTarget,
): Promise<ManagedChatSelectionObservation> {
  const defaults = target.workspaceDefaultPluginSelections;
  let overrides = target.pluginSelectionOverrides;
  if (overrides === null) {
    const digest = currentLegacyBundleDigest(target);
    if (digest === null) {
      overrides = legacyChatPluginSelectionOverrides(
        undefined,
        ownDefaultsOf(target),
        target.organizationDefaults,
      );
    } else {
      const details = await getCapabilityBundleDetailsByDigests([digest], tx);
      const bundleDetails = details.get(digest);
      overrides =
        bundleDetails === undefined
          ? NO_PLUGIN_SELECTION_OVERRIDES
          : legacyChatPluginSelectionOverrides(
              bundleDetails.selections,
              ownDefaultsOf(target),
              target.organizationDefaults,
            );
    }
  }
  return selectionObservationToken({
    userId: target.userId,
    chatExternalId: target.chatExternalId,
    workspaceExternalId: target.workspaceExternalId,
    catalogBrand: target.catalogBrand,
    pluginSelectionOverrides: target.pluginSelectionOverrides,
    appliedDefaultsRevision: target.appliedDefaultsRevision,
    workspaceDefaultPluginSelectionsRevision:
      target.workspaceDefaultPluginSelectionsRevision,
    appliedOrganizationDefaultsRevision:
      target.appliedOrganizationDefaultsRevision,
    organizationDefaultsRevision: organizationDefaultsRevisionOf(target),
    effectiveSelections: effectivePluginSelections(defaults, overrides),
  });
}

export async function managedChatPluginSelectionOverrides(
  chat: OwnedChat,
): Promise<PluginSelectionOverrides> {
  let overrides = chat.pluginSelectionOverrides ?? null;
  if (overrides === null) {
    const digest = chat.capabilityDeliveryAcceptanceUnknown
      ? (chat.capabilityDeliveryEvidence?.deliveredDigest ??
        chat.activeCapabilityBundleDigest)
      : (chat.pendingCapabilityBundleDigest ??
        chat.activeCapabilityBundleDigest);
    if (digest === null) {
      overrides = legacyChatPluginSelectionOverrides(
        undefined,
        ownDefaultsOf(chat),
        chat.organizationDefaults,
      );
    } else {
      const details = await getCapabilityBundleDetailsByDigests([digest]);
      const bundleDetails = details.get(digest);
      overrides =
        bundleDetails === undefined
          ? NO_PLUGIN_SELECTION_OVERRIDES
          : legacyChatPluginSelectionOverrides(
              bundleDetails.selections,
              ownDefaultsOf(chat),
              chat.organizationDefaults,
            );
    }
  }
  return overrides;
}

async function selectionObservationForOwnedChat(
  chat: OwnedChat,
): Promise<ManagedChatSelectionObservation> {
  const defaults = chat.workspaceDefaultPluginSelections ?? null;
  const overrides = await managedChatPluginSelectionOverrides(chat);
  return selectionObservationToken({
    userId: chat.userId,
    chatExternalId: chat.chatId,
    workspaceExternalId: chat.workspaceId,
    catalogBrand: chat.catalogBrand ?? null,
    pluginSelectionOverrides: chat.pluginSelectionOverrides ?? null,
    appliedDefaultsRevision: chat.appliedDefaultsRevision ?? 0,
    workspaceDefaultPluginSelectionsRevision:
      chat.workspaceDefaultPluginSelectionsRevision ?? 0,
    appliedOrganizationDefaultsRevision:
      chat.appliedOrganizationDefaultsRevision ?? null,
    organizationDefaultsRevision: organizationDefaultsRevisionOf(chat),
    effectiveSelections: effectivePluginSelections(defaults, overrides),
  });
}

export async function readManagedChatSelectionObservation(
  tx: Prisma.TransactionClient,
  args: { readonly userId: number; readonly chatExternalId: string },
): Promise<ManagedChatSelectionObservation | null> {
  const read = await readManagedChatCapabilityTargetInTransaction(
    tx,
    args.userId,
    args.chatExternalId,
  );
  if (read.status === 'not_found') return null;
  return selectionObservationForTarget(tx, read.target);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const SHA256_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const CAPABILITY_DIGEST = /^cb:v1:[A-Za-z0-9_-]{43}$/;

function isManagedChatSelectionObservation(
  value: unknown,
): value is ManagedChatSelectionObservation {
  return (
    isRecord(value) &&
    typeof value.token === 'string' &&
    SHA256_TOKEN.test(value.token)
  );
}

function isPreparedManagedChatCapabilities(
  value: unknown,
): value is PreparedManagedChatCapabilities {
  if (!isRecord(value) || value.preparedVersion !== 1) return false;
  const observations = value.observations;
  const pruning = value.proposedPruning;
  if (!isRecord(observations) || !isRecord(pruning)) return false;
  const sourceBundleDigests = pruning.sourceBundleDigests;
  const serialized = JSON.stringify(value);
  return (
    typeof serialized === 'string' &&
    Buffer.byteLength(serialized, 'utf8') < 2_048 &&
    typeof value.bundleDigest === 'string' &&
    CAPABILITY_DIGEST.test(value.bundleDigest) &&
    isManagedChatSelectionObservation(observations.selectionObservation) &&
    typeof observations.targetToken === 'string' &&
    SHA256_TOKEN.test(observations.targetToken) &&
    typeof observations.requestedSelectionDigest === 'string' &&
    SHA256_TOKEN.test(observations.requestedSelectionDigest) &&
    Array.isArray(sourceBundleDigests) &&
    sourceBundleDigests.length <= MAX_PRUNE_PASSES &&
    sourceBundleDigests.every(
      (digest: unknown) =>
        typeof digest === 'string' && CAPABILITY_DIGEST.test(digest),
    ) &&
    typeof pruning.goneRefsDigest === 'string' &&
    SHA256_TOKEN.test(pruning.goneRefsDigest) &&
    typeof pruning.defaultRefsDigest === 'string' &&
    SHA256_TOKEN.test(pruning.defaultRefsDigest)
  );
}

interface PreparationPruningPlan {
  readonly selection: PrunedSelectionState;
  readonly inherited: RemoteControlChatTabPluginSelections;
  readonly unpruned: RemoteControlChatTabPluginSelections;
}

function planGoneRefsForPreparation(
  chat: OwnedChat,
  selection: PrunedSelectionState,
  gone: RemoteControlChatTabPluginSelections,
): PreparationPruningPlan {
  const defaults =
    selection.defaults === undefined
      ? chat.workspaceDefaultPluginSelections
      : selection.defaults;
  const overrides = {
    added: subtractPluginSelections(selection.overrides.added, gone),
    removed: selection.overrides.removed,
  };
  const inherited = intersectPluginSelections(defaults, gone);
  if (isEmptyPluginSelection(inherited)) {
    return {
      selection: { ...selection, overrides },
      inherited: EMPTY_SELECTIONS,
      unpruned: EMPTY_SELECTIONS,
    };
  }
  const nextDefaults = subtractPluginSelections(defaults, inherited);
  return {
    selection: {
      overrides,
      appliedDefaultsRevision: selection.appliedDefaultsRevision,
      defaults: nextDefaults,
    },
    inherited,
    unpruned: EMPTY_SELECTIONS,
  };
}

export async function prepareManagedChatCapabilities(args: {
  readonly userId: number;
  readonly chatExternalId: string;
  readonly selections: RemoteControlChatTabPluginSelections;
}): Promise<PrepareManagedChatCapabilitiesResult> {
  const chat = await getOwnedChat(args.userId, args.chatExternalId);
  if (chat === null) return { status: 'not_found' };
  const parsed = parsePluginSelectionsInput(args.selections);
  if (!parsed.ok) throw new TypeError(parsed.error);
  const producerContext = await resolveChatOwnerCapabilityProducerContext(chat);
  if (producerContext === null) return { status: 'not_found' };
  const brandExternalId = chat.catalogBrand ?? producerContext.brandExternalId;
  if (brandExternalId === null) {
    return { status: 'unavailable', reason: 'catalog_brand_unknown' };
  }
  const observation = await selectionObservationForOwnedChat(chat);
  const defaults = chat.workspaceDefaultPluginSelections ?? null;
  const requested = await withChatSelectionOwners(chat, parsed.selections);
  const goneLeftOut = await goneDefaultsLeftOut(chat, requested);
  const wanted =
    goneLeftOut.length === 0
      ? requested
      : effectivePluginSelections(requested, {
          added: selectionsOfRecords(goneLeftOut),
          removed: EMPTY_SELECTIONS,
        });
  const selection: PrunedSelectionState = {
    overrides: splitPluginSelections(
      wanted,
      defaults,
      chat.pluginSelectionOverrides,
    ),
    appliedDefaultsRevision: chat.workspaceDefaultPluginSelectionsRevision ?? 0,
  };
  const ownerContext = {
    ...producerContext,
    brandExternalId,
    ownerOrganizationId: chat.workspaceOwnerOrganizationId ?? null,
    ownerUserId: chat.userId,
  };
  const instructions = workspaceInstructionBlocks(
    chat.workspaceDefaultAgentInstructions,
  );
  let nextSelections = effectivePluginSelections(defaults, selection.overrides);
  const requestedSelectionDigest = selectionDigest(nextSelections);
  let resolved = await resolveCapabilityBundle(nextSelections, ownerContext, {
    instructions,
  });
  let plannedSelection = selection;
  let prunedRefs = EMPTY_SELECTIONS;
  let defaultRefs = EMPTY_SELECTIONS;
  const sourceBundleDigests: string[] = [];
  for (let pass = 0; pass < MAX_PRUNE_PASSES; pass += 1) {
    if (
      !goneRecordsHoldForChat(
        resolved.bundle.provenance.catalogBrand,
        chat.catalogBrand,
      )
    ) {
      break;
    }
    const gone = goneDirectRecords(resolved);
    if (gone.length === 0) break;
    const goneSelections = intersectPluginSelections(
      capabilityDetailsFromBundle(resolved.bundle).selections,
      selectionsOfRecords(gone),
    );
    if (isEmptyPluginSelection(goneSelections)) break;
    const pruning = planGoneRefsForPreparation(
      chat,
      plannedSelection,
      goneSelections,
    );
    const taken = gone.filter((record) =>
      isEmptyPluginSelection(
        intersectPluginSelections(
          pruning.unpruned,
          selectionsOfRecords([record]),
        ),
      ),
    );
    if (taken.length === 0) break;
    await getOrCreateCapabilityBundle({
      bundle: resolved.bundle,
      digest: resolved.digest,
      userId: chat.userId,
      chatExternalId: chat.chatId,
    });
    if (!sourceBundleDigests.includes(resolved.digest)) {
      sourceBundleDigests.push(resolved.digest);
    }
    const takenSelections = selectionsOfRecords(taken);
    const inherited = intersectPluginSelections(
      plannedSelection.defaults === undefined
        ? defaults
        : plannedSelection.defaults,
      takenSelections,
    );
    prunedRefs = effectivePluginSelections(prunedRefs, {
      added: takenSelections,
      removed: EMPTY_SELECTIONS,
    });
    defaultRefs = effectivePluginSelections(defaultRefs, {
      added: inherited,
      removed: EMPTY_SELECTIONS,
    });
    plannedSelection = pruning.selection;
    nextSelections = effectivePluginSelections(
      plannedSelection.defaults ?? defaults,
      plannedSelection.overrides,
    );
    resolved = await resolveCapabilityBundle(nextSelections, ownerContext, {
      instructions,
    });
  }

  const synchronized = await syncCapabilityBundleBlobs(chat.accountId, {
    digest: resolved.digest,
    payload: resolved.bundle,
  });
  await getOrCreateCapabilityBundle({
    bundle: synchronized.payload,
    digest: synchronized.digest,
    userId: chat.userId,
    chatExternalId: chat.chatId,
  });
  const prepared: PreparedManagedChatCapabilities = {
    preparedVersion: 1,
    bundleDigest: synchronized.digest,
    observations: {
      selectionObservation: observation,
      targetToken: managedTargetToken(
        args.userId,
        chat.chatId,
        chat.workspaceId,
      ),
      requestedSelectionDigest,
    },
    proposedPruning: {
      sourceBundleDigests,
      goneRefsDigest: selectionDigest(prunedRefs),
      defaultRefsDigest: selectionDigest(defaultRefs),
    },
  };
  if (Buffer.byteLength(jsonText(prepared), 'utf8') >= 2_048) {
    throw new Error('prepared capability reference exceeds 2 KiB');
  }
  return prepared;
}

function currentManagedCapabilitiesValue(
  observation: ManagedChatSelectionObservation,
  target: ManagedChatCapabilityTarget,
): ManagedChatCapabilitiesValue {
  return {
    selectionObservation: observation,
    bundleDigest:
      target.pendingCapabilityBundleDigest ??
      target.activeCapabilityBundleDigest,
  };
}

async function managedCapabilitiesValueForTarget(
  tx: Prisma.TransactionClient,
  target: ManagedChatCapabilityTarget,
): Promise<ManagedChatCapabilitiesValue> {
  return currentManagedCapabilitiesValue(
    await selectionObservationForTarget(tx, target),
    target,
  );
}

function conflictWithCurrent(
  current: ManagedChatCapabilitiesValue,
): ManagedCasResult<ManagedChatCapabilitiesValue> {
  return { status: 'conflict', current };
}

function validPluginSelectionStateTarget(
  overrides: PluginSelectionOverrides | null,
  appliedDefaultsRevision: number,
  appliedOrganizationDefaultsRevision: number | null,
  target: ChatPluginSelectionState,
): boolean {
  return (
    overrides !== null &&
    appliedDefaultsRevision === target.appliedDefaultsRevision &&
    (target.appliedOrganizationDefaultsRevision === undefined ||
      appliedOrganizationDefaultsRevision ===
        target.appliedOrganizationDefaultsRevision) &&
    samePluginSelectionOverrides(overrides, target.overrides)
  );
}

export async function commitManagedChatCapabilities(
  tx: Prisma.TransactionClient,
  args: {
    readonly userId: number;
    readonly chatExternalId: string;
    readonly prepared: PreparedManagedChatCapabilities;
    readonly expected: ManagedChatSelectionObservation | null;
  },
): Promise<ManagedCasResult<ManagedChatCapabilitiesValue>> {
  const scope = await lockManagedChatCapabilityScopeInTransaction(
    tx,
    args.userId,
    args.chatExternalId,
  );
  if (scope.status === 'not_found') return { status: 'not_found' };

  const preparedValue: unknown = args.prepared;
  const prepared = isPreparedManagedChatCapabilities(preparedValue)
    ? preparedValue
    : null;
  const targetTokenMatches =
    prepared !== null &&
    prepared.observations.targetToken ===
      managedTargetToken(
        args.userId,
        args.chatExternalId,
        scope.target.workspaceExternalId,
      );
  let storedBundle: Awaited<ReturnType<typeof getCapabilityBundleByDigest>> =
    null;
  let sourceDetails = new Map<string, CloudChatCapabilityDetails>();
  if (prepared !== null && targetTokenMatches) {
    storedBundle = await getCapabilityBundleByDigest(
      prepared.bundleDigest,
      tx,
      { ownerUserId: args.userId, chatExternalId: args.chatExternalId },
    );
    sourceDetails = await getCapabilityBundleDetailsByDigests(
      prepared.proposedPruning.sourceBundleDigests,
      tx,
    );
  }

  const locked = await lockManagedChatCapabilityRowInTransaction(
    tx,
    args.chatExternalId,
  );
  if (locked.status === 'not_found') return { status: 'not_found' };
  const currentRead = await readManagedChatCapabilityTargetInTransaction(
    tx,
    args.userId,
    args.chatExternalId,
  );
  if (currentRead.status === 'not_found') return { status: 'not_found' };
  const currentTarget = currentRead.target;
  const current = await managedCapabilitiesValueForTarget(tx, currentTarget);
  if (
    currentTarget.workspaceId !== scope.target.workspaceId ||
    currentTarget.cloudWorktreeId !== scope.target.cloudWorktreeId
  ) {
    return conflictWithCurrent(current);
  }
  if (
    prepared === null ||
    !targetTokenMatches ||
    storedBundle === null ||
    sourceDetails.size !== prepared.proposedPruning.sourceBundleDigests.length
  ) {
    return conflictWithCurrent(current);
  }

  const finalDetails = capabilityDetailsFromBundle(storedBundle.bundle);
  let requestedSelections: RemoteControlChatTabPluginSelections =
    finalDetails.selections;
  let requestedSelectionsRecovered =
    prepared.proposedPruning.sourceBundleDigests.length === 0;
  let prunedRefs = EMPTY_SELECTIONS;
  for (const sourceDigest of prepared.proposedPruning.sourceBundleDigests) {
    const detail = sourceDetails.get(sourceDigest);
    if (detail === undefined) return conflictWithCurrent(current);
    if (!requestedSelectionsRecovered) {
      requestedSelections = detail.selections;
      requestedSelectionsRecovered = true;
    }
    if (
      goneRecordsHoldForChat(detail.catalogBrand, currentTarget.catalogBrand)
    ) {
      const gone = goneDirectOf(detail.unavailable ?? []);
      const selectedGone = intersectPluginSelections(
        detail.selections,
        selectionsOfRecords(gone),
      );
      prunedRefs = effectivePluginSelections(prunedRefs, {
        added: selectedGone,
        removed: EMPTY_SELECTIONS,
      });
    }
  }
  const inheritedDefaults = intersectPluginSelections(
    currentTarget.workspaceDefaultPluginSelections,
    prunedRefs,
  );
  if (
    !requestedSelectionsRecovered ||
    selectionDigest(requestedSelections) !==
      prepared.observations.requestedSelectionDigest ||
    selectionDigest(prunedRefs) !== prepared.proposedPruning.goneRefsDigest ||
    !samePluginSelections(
      subtractPluginSelections(requestedSelections, prunedRefs),
      finalDetails.selections,
    )
  ) {
    return conflictWithCurrent(current);
  }

  const defaultsAfterPruning =
    currentTarget.workspaceDefaultPluginSelections === null
      ? null
      : subtractPluginSelections(
          currentTarget.workspaceDefaultPluginSelections,
          inheritedDefaults,
        );
  const ownDefaults = currentTarget.workspaceOwnDefaultPluginSelections;
  const inheritedOwnDefaults = intersectPluginSelections(
    ownDefaults,
    inheritedDefaults,
  );
  const defaultsChanged = !samePluginSelections(
    ownDefaults,
    ownDefaults === null
      ? null
      : subtractPluginSelections(ownDefaults, inheritedOwnDefaults),
  );
  const targetDefaultsRevision =
    currentTarget.workspaceDefaultPluginSelectionsRevision +
    (defaultsChanged ? 1 : 0);
  const targetOverrides = splitPluginSelections(
    finalDetails.selections,
    defaultsAfterPruning,
    currentTarget.pluginSelectionOverrides,
  );
  const organizationDefaultsRevision =
    organizationDefaultsRevisionOf(currentTarget);
  const targetSelection: ChatPluginSelectionState = {
    overrides: targetOverrides,
    appliedDefaultsRevision: targetDefaultsRevision,
    appliedOrganizationDefaultsRevision: organizationDefaultsRevision,
  };
  const targetObservation = selectionObservationToken({
    userId: args.userId,
    chatExternalId: args.chatExternalId,
    workspaceExternalId: currentTarget.workspaceExternalId,
    catalogBrand: currentTarget.catalogBrand,
    pluginSelectionOverrides: targetOverrides,
    appliedDefaultsRevision: targetDefaultsRevision,
    workspaceDefaultPluginSelectionsRevision: targetDefaultsRevision,
    appliedOrganizationDefaultsRevision: organizationDefaultsRevision,
    organizationDefaultsRevision,
    effectiveSelections: effectivePluginSelections(
      defaultsAfterPruning,
      targetOverrides,
    ),
  });
  const bundleAlreadyStaged =
    currentTarget.pendingCapabilityBundleDigest === prepared.bundleDigest ||
    (currentTarget.activeCapabilityBundleDigest === prepared.bundleDigest &&
      currentTarget.pendingCapabilityBundleDigest === null &&
      currentTarget.retryCapabilityBundleDigest === null);
  const selectionAlreadyTarget = validPluginSelectionStateTarget(
    currentTarget.pluginSelectionOverrides,
    currentTarget.appliedDefaultsRevision,
    currentTarget.appliedOrganizationDefaultsRevision,
    targetSelection,
  );
  if (currentTarget.capabilityBundleDeliveryAcceptanceUnknown) {
    return conflictWithCurrent(current);
  }
  if (
    !defaultsChanged &&
    bundleAlreadyStaged &&
    currentTarget.syncedCapabilityBundleDigest === prepared.bundleDigest &&
    selectionAlreadyTarget &&
    current.selectionObservation.token === targetObservation.token
  ) {
    return { status: 'applied', changed: false, value: current };
  }

  if (
    selectionDigest(inheritedDefaults) !==
    prepared.proposedPruning.defaultRefsDigest
  ) {
    return conflictWithCurrent(current);
  }

  if (
    args.expected === null ||
    !isManagedChatSelectionObservation(args.expected) ||
    args.expected.token !== current.selectionObservation.token ||
    prepared.observations.selectionObservation.token !== args.expected.token
  ) {
    return conflictWithCurrent(current);
  }
  const staged = await stageManagedChatCapabilityBundleInTransaction(
    tx,
    args.userId,
    args.chatExternalId,
    prepared.bundleDigest,
    prepared.bundleDigest,
    targetSelection,
  );
  if (staged.status === 'not_found') return { status: 'not_found' };
  if (staged.status === 'conflict') {
    const latest = await readManagedChatCapabilityTargetInTransaction(
      tx,
      args.userId,
      args.chatExternalId,
    );
    if (latest.status === 'not_found') return { status: 'not_found' };
    return conflictWithCurrent(
      await managedCapabilitiesValueForTarget(tx, latest.target),
    );
  }

  let pruningChanged = false;
  if (defaultsChanged) {
    const pruned = await pruneWorkspaceDefaultPluginSelectionsInTransaction(
      tx,
      args.userId,
      currentTarget.workspaceId,
      currentTarget.workspaceDefaultPluginSelectionsRevision,
      inheritedOwnDefaults,
    );
    if (pruned.status !== 'applied') {
      throw new CloudCapabilityStateConflictError();
    }
    pruningChanged = pruned.changed;
  }
  const finalRead = await readManagedChatCapabilityTargetInTransaction(
    tx,
    args.userId,
    args.chatExternalId,
  );
  if (finalRead.status === 'not_found') {
    throw new CloudCapabilityStateConflictError();
  }
  return {
    status: 'applied',
    changed: staged.changed || pruningChanged,
    value: await managedCapabilitiesValueForTarget(tx, finalRead.target),
  };
}
