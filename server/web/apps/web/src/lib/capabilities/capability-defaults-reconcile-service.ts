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

/** Reconciliation runs one turn makes, each against a fresh read of the chat. */
const MAX_RECONCILE_ATTEMPTS = 3;

/** Options for {@link reconcileChatCapabilitiesBeforeTurn}. */
export interface ReconcileChatCapabilitiesOptions {
  /**
   * Called with what a rebuild removed from the chat because it is gone for
   * good (REG-3042), so the turn's response can say so once.
   */
  readonly onPruned?: (pruned: readonly PrunedCapability[]) => void;
  /**
   * A shared chat's recipient started this turn (REG-3042). Its rebuild
   * writes nothing back to the owner's selection or project defaults, so a
   * gone record it could only remove by pruning is no reason to rebuild; the
   * owner's own turns and saves prune it. On a chat without a catalog brand
   * it does not rebuild at all: its request may not choose the brand.
   */
  readonly recipientTurn?: boolean;
  /**
   * A scheduled run's step sent this turn (CAN-10104). Its bundle is built
   * from the project defaults less what an "All projects" fill added there,
   * and a bundle that carries such an account is not sent for it.
   */
  readonly unattended?: boolean;
}

/**
 * Bring a chat's capability bundle up to date before its next turn
 * (REG-3015). Two things make a pinned bundle stale without the user touching
 * the chat:
 *
 * - its workspace's default plugin selections changed since the bundle was
 *   built (`appliedDefaultsRevision` is behind the workspace revision), or
 *   its owner organization's defaults did (`appliedOrganizationDefaultsRevision`
 *   differs from theirs, CAN-6237),
 * - a selected account MCP server the bundle skipped because it was not
 *   connected has since been connected, and
 * - an account MCP server the bundle carries has since been deleted,
 *   disconnected or turned off, including a curated server a legacy bundle
 *   reaches at its own URL. Deleting a custom server takes it out of every override,
 *   but the bundle a chat runs is only replaced by a rebuild,
 * - a skill, plugin or curated MCP server the bundle carries has left what
 *   the producer would resolve (REG-3042), for example a curated server taken
 *   out of the brand catalog, and
 * - a custom skill the bundle carries is still visible but was updated
 *   since the bundle recorded it (CAN-6751), so the turn runs on its current
 *   content; this is no hazard, so a rebuild that cannot run leaves the turn
 *   on the bundle it has, and
 * - the bundle was built before producers recorded skipped capabilities as
 *   data, so one rebuild replaces its prose with records (REG-3042).
 *
 * A rebuild runs the producer, which confirms what is gone for good; the
 * swap drops it from the chat's selection and reports it through
 * `onPruned`. Only structured records tell a later turn that a skipped
 * server became usable, so a bundle whose only skip is a capability that is
 * gone is not rebuilt again on every turn.
 *
 * Either way the bundle is rebuilt from the workspace's current defaults plus
 * the chat's own overrides and staged through the ordinary hot swap, so it
 * rides THIS turn under the existing delivery lease. The returned chat is a
 * fresh read whenever capability state was written, carrying the version
 * `postTurn` claims the lease against.
 *
 * A chat created before overrides existed has its overrides derived from its
 * bundle against the current defaults, so its bundle already is its effective
 * selection: it keeps exactly that selection, gains no default it lacks, and
 * is recorded as current without a rebuild unless one of its account MCP
 * servers changed. A custom server that no longer exists, whether or not the
 * bundle resolved it, is left out of those overrides and out of any recorded
 * ones, and the chat is rebuilt without it.
 *
 * A chat without a bundle and with current defaults returns without any
 * read, unless the turn's view selects an account a fill added; otherwise
 * the bundle's provenance is read, plus the owner's connection statuses (one
 * query) when the bundle carries an account MCP server or it or the
 * overrides select a custom one. A rebuild that
 * cannot run is logged and the turn proceeds on the bundle it has, unless
 * that bundle still carries a default the workspace has dropped, or reaches
 * a server the account turned off at its own URL (or it cannot be read to
 * tell), or carries skill or plugin content the owner lost access to (or
 * that cannot be checked, with no caller to check it as): then the turn is
 * refused with a {@link CloudCapabilityReconcileError}, so none is ever sent.
 * Removing the item in the picker, which never runs this reconcile, stages a
 * bundle without it and unblocks the chat. A server the bundle reaches through an account
 * connection's proxy route never refuses the turn: the proxy itself refuses
 * a deleted, signed-out, turned-off or delisted server, so the turn runs on
 * the last good bundle. A default the bundle never carried, because it was
 * already recorded unavailable, does not refuse it either. Either way the
 * chat stays stale, so the next attempt tries again.
 *
 * A defaults update moves only the workspace revision, so one can land while
 * the rebuild runs: the fresh read is then behind again, on a bundle built
 * from the defaults it replaced. The reconciliation runs again against that
 * read, up to {@link MAX_RECONCILE_ATTEMPTS} times in all, and each run judges
 * what may be dropped by the defaults it read. When the last one is still
 * behind, the turn is refused if the bundle it would send carries anything
 * those defaults no longer select.
 */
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
  // The turn's view of the defaults (CAN-10104): a scheduled run's leaves
  // out what a fill added; the bundle is checked against it below.
  const filled = filledDefaultRefs(chat);
  const excluded = runExcluded(chat, options);
  const defaults = withoutRefs(
    chat.workspaceDefaultPluginSelections ?? null,
    excluded,
  );
  const revision = chat.workspaceDefaultPluginSelectionsRevision ?? 0;
  const appliedRevision = chat.appliedDefaultsRevision ?? 0;
  // The owner organization's defaults count as defaults too (CAN-6237): a
  // change there rebuilds the chat on its next turn, a removed one included.
  const organizationRevision = organizationDefaultsRevisionOf(chat);
  const organizationStale = organizationDefaultsBehind(
    chat.appliedOrganizationDefaultsRevision,
    organizationRevision,
  );
  const defaultsStale = appliedRevision < revision || organizationStale;
  const knownOverrides = chat.pluginSelectionOverrides ?? null;
  const legacy = knownOverrides === null;
  const digest = nextBundleDigest(chat);
  // A chat with no bundle selects nothing, and its recorded revision does not
  // say which view recorded it: a view that selects a filled account still
  // builds one (CAN-10104). A pre-override chat keeps what its bundle selects.
  const unbuiltForView =
    digest === null &&
    !legacy &&
    variantDiffers(
      null,
      effectivePluginSelections(defaults, knownOverrides),
      filled,
    );
  if (!defaultsStale && digest === null && !unbuiltForView) return chat;
  // A recipient may not pick the catalog brand, and a chat that has none
  // yet has no other to rebuild against: a recipient's request host is
  // theirs to choose, and a bundle built under it would sign the owner's
  // servers for that brand and could report as gone what the owner's brand
  // still lists. So the turn is decided on the bundle the chat has: the
  // checks no brand decides run as usual, the rest read against the brand
  // that bundle recorded, else count as unverifiable. The owner's next turn
  // or save gives the chat its brand (REG-3042).
  const assessOnly =
    options.recipientTurn === true && (chat.catalogBrand ?? null) === null;

  // What the previous bundle may carry that the turn must not run with. A
  // chat with a bundle starts unverifiable, before anything is read, so a
  // check that throws leaves it unsafe; only the read and assessment of that
  // bundle both completing narrow it to what they found (REG-3042).
  let hazards = new Set<TurnHazard>(digest === null ? [] : ['unverifiable']);
  // A pre-override chat keeps everything its bundle selects, so only a chat
  // with known overrides can have a default to drop.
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
    // A pre-override chat's own choices are read against the workspace's own
    // defaults only: an organization default its bundle lacks is new to it,
    // never one it turned off (CAN-6237).
    const baseOverrides =
      knownOverrides ??
      legacyChatPluginSelectionOverrides(
        bundleSelections,
        workspaceOwnDefaultsOf(chat),
        chat.organizationDefaults,
      );
    // An organization item deleted or taken out of the organization leaves
    // its layer without a revision change: a bundle still carrying it is
    // stale, and must not run (CAN-6237).
    const organizationRefsWithdrawn = carriesWithdrawnOrganizationRefs(
      bundleSelections,
      chat.organizationDefaults,
    );
    // A custom server deleted elsewhere leaves the selection here, before the
    // swap could see it, so it is reported as pruned with what the swap finds.
    // Not on a recipient's turn: the owner's selection, and the notice, are
    // the owner's next turn's to change. The producer leaves it out anyway.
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
    // The checks completed: the hazards are exactly what they found.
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
    // A bundle that could not be read was never assessed.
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
    // Built for the other view: a person's bundle carrying a filled account
    // never runs a scheduled run's turn.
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
      // A pre-override chat takes new organization defaults too: its overrides
      // never switch them off, so the rebuild only adds them (CAN-6237).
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
        // A swap can throw after it staged: the turn would then send a
        // bundle nothing checked.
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
        // Unread after a swap that may have staged: which bundle the turn
        // sends is unknown.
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
    // Moved defaults that landed while the rebuild ran: reconcile against them.
    if (isBehindDefaults(reconciled) && fresh !== null && attemptsLeft > 1)
      return await reconcileAttempt(
        fresh,
        producerContext,
        attemptsLeft - 1,
        options,
      );
    // Still behind defaults that moved again: the bundle it runs must not
    // carry what those defaults dropped (an unreadable one counts).
    if (
      fresh !== null &&
      isBehindDefaults(reconciled) &&
      (await nextBundleDropsDefaults(
        reconciled,
        runExcluded(reconciled, options),
      ))
    )
      hazards.add('dropped_default');
    // What a scheduled run sends next may be a person's bundle that won the
    // stage (CAN-10104): it is checked like any rebuild.
    if (fresh !== null && runExcluded(reconciled, options).length > 0)
      hazards.add('dropped_default');
    // Nothing the previous bundle carried needs keeping out, so there is
    // nothing to check the rebuild for.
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
    // Whatever was not settled before the throw is still a hazard.
    enforceTurnDecision(chat, hazards, { kind: 'threw' }, tooLarge, 'threw');
    return chat;
  }
}

/**
 * Whether the chat, read again, still sends `digest`: false when another
 * bundle was staged since, or when the read fails.
 */
async function stillSends(
  chat: OwnedChat,
  digest: string | null,
): Promise<boolean> {
  const now = await getOwnedChat(chat.userId, chat.chatId).catch(
    (): null => null,
  );
  return now !== null && nextBundleDigest(now) === digest;
}

/**
 * Whether the bundle recorded a ref the selection names itself as gone for
 * good. A chat created, forked, or started from a template builds its first
 * bundle without a swap, so its next turn's rebuild is what prunes the ref;
 * the rebuilt bundle no longer names it, so this asks for one rebuild only.
 * A chat without a catalog brand never asks: only a bundle built against its
 * own brand may prune (REG-3042), so a rebuild would record it again.
 */
function recordsGoneSelection(chat: OwnedChat, bundle: BundleRecord): boolean {
  if ((chat.catalogBrand ?? null) === null) return false;
  return (bundle.provenance.unavailable ?? []).some(
    (record) =>
      capabilityUnavailableDisposition(record) === 'gone' &&
      record.ref.via.kind === 'direct',
  );
}

/**
 * Whether the bundle was built under a brand other than the chat's own: its
 * brand row was deleted and the chat adopted another, or a save raced the
 * adoption. Its proxied servers' claims are signed for that brand, so the
 * proxy refuses them; one rebuild under the chat's brand settles it, for a
 * recipient's turn too. A chat without a brand has none to rebuild under.
 */
function builtUnderOtherBrand(chat: OwnedChat, bundle: BundleRecord): boolean {
  const chatBrand = chat.catalogBrand ?? null;
  return chatBrand !== null && bundle.provenance.catalogBrand !== chatBrand;
}

/**
 * Whether `next` leaves out a ref the bundle actually carries. A ref the
 * bundle recorded as unavailable never reached it, so dropping that one
 * changes nothing the turn could use. A bundle from before records existed
 * is taken at its selection.
 */
function dropsCarriedSelections(
  bundle: BundleRecord,
  current: RemoteControlChatTabPluginSelections,
  next: RemoteControlChatTabPluginSelections,
): boolean {
  const records = bundle.provenance.unavailable;
  if (records === undefined) return dropsPluginSelections(current, next);
  // A degraded capability, or one recorded for a reason this reader does not
  // know, may still be partly carried, so only the rest count as uncarried.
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

/** The selection refs `records` name. */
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

/** What the owner's connections say about the bundle's MCP servers. */
interface ConnectionFacts {
  readonly connections: ConnectionIndex | null;
  /** A carried account connection was removed. */
  readonly removed: boolean;
  /** A carried account connection was signed out or turned off. */
  readonly unusable: boolean;
  /** Servers the bundle reaches at their own URL that the account turned off. */
  readonly directOffKeys: ReadonlySet<string>;
  /** Selected custom servers whose connection no longer exists. */
  readonly deletedRefs: McpServerRef[];
  readonly bundleSelections: RemoteControlChatTabPluginSelections | undefined;
}

/**
 * Reads the owner's connection statuses once, only when the bundle carries an
 * account or direct server or a custom one is selected.
 */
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
    // A connection signed out or turned off since the bundle was built
    // serves nothing, so the bundle must drop it and say why.
    unusable: connectionIds.some((id) => {
      const row = connections.byId.get(id);
      return row?.status === 'DISCONNECTED' || row?.enabled === false;
    }),
    // A direct URL bypasses the proxy's own refusal, so a server the account
    // turned off must leave the bundle before the turn runs.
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

/** The hazards a bundle's own content poses, and whether it calls for a rebuild. */
interface BundleAssessment {
  readonly hazards: ReadonlySet<TurnHazard>;
  readonly stale: boolean;
  /** Carried custom skills updated since the bundle was built (CAN-6751). */
  readonly changedSkills?: readonly string[];
}

/**
 * What a bundle carries that cannot be checked yet, so cannot be trusted:
 * skill or plugin content, and servers reached at their own URL. An account
 * server reached through the proxy is never in it: the proxy refuses one
 * that left on its own.
 */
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

/**
 * The hazards a bundle carries, by the same visibility-scoped reads the
 * producer uses ({@link capabilitiesThatLeft}), and whether anything about
 * the bundle itself calls for a rebuild. A read that fails, or no caller to
 * read as, leaves what could not be checked as `unverifiable`, never as
 * present.
 */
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
  // A carried custom skill updated since the bundle was built: no hazard, but
  // the turn should run on its current content, so rebuild (CAN-6751).
  let changedSkills: readonly string[] = [];
  const recorded =
    isLegacyCapabilityBundleProvenance(bundle) ||
    // Built before the proxy required the producing brand's signed claim, or
    // signed with a secret since retired: the proxy would refuse its servers.
    bundle.unclaimedProxyServers === true ||
    builtUnderOtherBrand(chat, bundle) ||
    (!recipientTurn && recordsGoneSelection(chat, bundle));
  // Started now so its reads go out with the presence check's: one round trip.
  const recovery = mayRecover(chat, bundle, producerContext);
  // Whether the bundle is bound to accounts the selection no longer reaches
  // (CAN-6226). Settled on every path below, a failed presence check
  // included, so a failed rebuild never acts as the old account.
  const binding = accountBinding(chat, selections, bundle, producerContext);
  if (carriesContent || directKeys.length > 0 || proxiedKeys.length > 0) {
    const context = await producerContext();
    if (context === null) {
      // No caller to check as (a shared chat whose owner is no longer
      // active): nothing it carries can be shown to still be the owner's.
      return { hazards: unverifiedHazards(bundle, 'unowned'), stale: true };
    }
    if (context instanceof Response) {
      // The owner's request names no brand while the chat has none either:
      // nothing to check against, which says nothing about what left.
      return { hazards: unverifiedHazards(bundle), stale: true };
    }
    try {
      const left = await capabilitiesThatLeft(
        bundle.provenance,
        {
          ...context,
          // The brand the bundle is built against (REG-3042); with none to
          // build against, the brand this bundle was built with, if known.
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
  // A bundle bound to accounts the selection no longer reaches (CAN-6226) is
  // a hazard, not only stale: a failed rebuild must not let the turn act as
  // the old account, which the proxy still serves.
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

/**
 * Whether a capability the bundle kept for a cause that can clear may now be
 * carried, or a curated server it skipped may now be gone for good: its
 * recorded marker moved, or it has none yet. Markers are read for the brand
 * the next rebuild builds against: the chat's, else the one the bundle was
 * built with, and as the workspace owner, so a custom skill or marketplace
 * no longer shared with them moves its marker once and the rebuild prunes
 * it. A failed read is logged and answers no; the turn runs on what the
 * bundle carries, and the next turn asks again.
 */
async function mayRecover(
  chat: OwnedChat,
  bundle: BundleRecord,
  producerContext: () => Promise<ProducerContextResult>,
): Promise<boolean> {
  const records = bundle.provenance.unavailable ?? [];
  if (!records.some(isRecheckableRecord)) return false;
  try {
    // Only a skill or plugin record is read as the owner; a curated server's
    // standing needs no caller, so it does not wait on one.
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

/**
 * What the rebuild came to, for {@link decideTurn}: when it staged a bundle,
 * that bundle's own hazards, read from what it carries now (it may be the
 * previous one, when a concurrent write caught the chat up). A bundle that
 * cannot be read counts as unverifiable.
 */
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
    // What won the stage may be a person's bundle (CAN-10104).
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

/** Throws the refusal {@link decideTurn} reaches; otherwise nothing. */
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

/**
 * A carried custom skill was updated but the rebuild that would bring it in
 * did not stage, so the turn runs on the owner's previous version of it
 * (CAN-6751). Ids only, never content.
 */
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

/** The bundle the chat's next turn runs: the staged one, else the active one. */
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

/**
 * Whether the bundle `chat` runs next selects anything its current defaults
 * and overrides do not, or cannot be read to tell. A pre-override chat keeps
 * everything its bundle selects, so it never does.
 */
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

/** What a scheduled run's turn leaves out of the chat's defaults (CAN-10104). */
function runExcluded(
  chat: OwnedChat,
  options: ReconcileChatCapabilitiesOptions,
): ReturnType<typeof filledDefaultRefs> {
  return options.unattended === true ? filledDefaultRefs(chat) : [];
}

/**
 * The hazard {@link defaultAccountMoved} finds: `account_moved` when the
 * bundle is bound to the wrong accounts, `unverifiable` when the check could
 * not be read (so the turn waits rather than risk the old account), else none.
 */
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

/**
 * True when the bundle carries a curated account it reached as the owner's
 * default and the owner has since made another usable account the default
 * (CAN-6226), so the turn rebuilds instead of acting as the old one.
 * Read-only.
 */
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
  // The brand the next rebuild builds against; with none, nothing to compare.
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

/**
 * Every MCP server key the bundle records as left out, for any reason (an
 * unavailability record or a REG-3030 skipped server), so the moved-default
 * check never rebuilds toward a server the producer leaves out anyway.
 */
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

/**
 * The public ids of the account MCP connections a bundle carries: the
 * producer records each one as an `mcp` entry hashed by its connection id.
 */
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

/** The owner's connections, by public id and by custom server key and config. */
interface ConnectionIndex {
  readonly byId: ReadonlyMap<string, McpConnectionStatusRow>;
  readonly customKeys: ReadonlySet<string>;
  /** Curated connections by server key, every configuration. */
  readonly curatedByKey: ReadonlyMap<string, readonly McpConnectionStatusRow[]>;
}

/**
 * Curated servers a bundle reaches at their own upstream URL rather than
 * through a connection's proxy route: what producers built before account
 * connections, or with them off, emit for a server that needs no sign-in.
 * Their resolved entries carry the catalog key and no connection id.
 */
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

/**
 * The legacy direct entries the bundle must stop reaching. A server the
 * account turned off always counts, whatever the rollout flag says, by the
 * rule the producer applies too ({@link curatedMcpServerTurnedOff}). One the
 * account signed out of, or holds under several configurations, counts only
 * while account connections apply: the producer then routes every curated
 * server through the proxy, where off, it would emit the same entry again.
 */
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

/**
 * Whether the account turned off or signed out of the server a legacy direct
 * entry reaches, so the bundle must stop calling it. Several configurations
 * leave the entry's own unknown, which counts as off: a rebuild settles it.
 * A server the account never connected keeps its legacy entry.
 */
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

/**
 * Account connections apply to this chat's owner unless a guest owns it. For
 * a guest the producer still emits legacy direct entries, so rebuilding for
 * them would only repeat.
 */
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

/**
 * Every custom server `selections` name, resolved into a bundle or not: one
 * whose key and config have no connection was deleted, which took it out of
 * every recorded override but not out of a bundle or a pre-override chat.
 */
function selectedCustomMcpRefs(
  selections: readonly (RemoteControlChatTabPluginSelections | undefined)[],
): McpServerRef[] {
  const refs = new Map<string, McpServerRef>();
  for (const ref of selections.flatMap((entry) => entry?.mcpServerRefs ?? []))
    if (ref.serverId.startsWith('custom:')) refs.set(mcpRefKey(ref), ref);
  return [...refs.values()];
}

/** `overrides` without `refs`, or `overrides` itself when it names none. */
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

/**
 * The chat as the swap left it: a fresh read once the swap wrote or lost to
 * another write, or null when it wrote nothing and `chat` still stands.
 */
async function chatAfterSwap(
  chat: OwnedChat,
  result: ChatCapabilityHotSwapResult,
): Promise<OwnedChat | null> {
  switch (result.kind) {
    case 'staged':
    case 'unchanged-empty':
      return (await getOwnedChat(chat.userId, chat.chatId)) ?? chat;
    case 'conflict':
    // Never answered here: the reconcile names no defaults; read again.
    case 'defaults-changed':
      // Another capability write landed since this chat was read. It owns
      // the state now: a fresh read still behind is reconciled again, and the
      // read keeps this send's lease claim on the current version.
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

/**
 * Persist the overrides of a pre-override chat once, on its first turn after
 * REG-3015, so later turns take the no-read fast path. They are derived
 * against the current defaults, so the unchanged bundle is built against the
 * current revision and is recorded as such.
 */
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

/**
 * Reasons a usable connection fixes. `connections_unavailable` recovers once
 * account connections are on; {@link hasNewlyConnectedMcpServer} checks that
 * and the specific connection, so a flag still off never rebuilds per turn.
 */
const CONNECTION_REASONS: ReadonlySet<CapabilityUnavailable['reason']> =
  new Set([
    'not_connected',
    'needs_reconnect',
    'turned_off',
    'connections_unavailable',
  ]);

/** An account server a bundle left out for want of a usable connection. */
interface ConnectionSkip {
  readonly ref: Extract<CapabilityUnavailable['ref'], { kind: 'mcpServer' }>;
  readonly reason: CapabilityUnavailable['reason'];
}

/**
 * The account servers a bundle left out for want of a usable connection, as
 * records (REG-3042), or from the skipped servers a REG-3030 bundle recorded.
 * A bundle with neither recorded none: a pre-REG-3030 bundle with skip prose
 * is rebuilt as a legacy bundle instead of having its prose parsed.
 */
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

/**
 * True when an account MCP server the selection uses, directly or through a
 * selected plugin, was left out of the bundle for want of a usable connection
 * and has a usable one now (REG-3030). Only the bundle's structured records
 * decide which servers were left out, so a server that is gone for good never
 * reads as one waiting for a connection. The connection's CONNECTED, enabled
 * state, its id missing from the bundle's resolved entries, and for a curated
 * server, the brand it was made under listing it, decide. Read-only.
 */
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
    // A curated server reaches the account the producer would pick
    // (CAN-6226): for one a plugin brings, the account the selection picks
    // for it, else the default (CAN-6232); else its own or the default.
    // Other kinds name exactly one row.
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

/**
 * Whether the brand any of these curated connections was made under lists
 * its server, as the producer and the proxy require (REG-3042), so a server
 * left out for that brand holds still until the owner reconnects it under
 * one that lists it, or the brand lists it again. Answered from the cached
 * catalog; a key it misses is confirmed fresh, so a stale cache never asks
 * for a rebuild that would leave it out again.
 */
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

/**
 * While account connections are off, the producer reaches a curated server at
 * its own URL unless the account turned it off, by any stored connection
 * ({@link curatedMcpServerTurnedOff}). So a `turned_off` skip recovers once
 * no stored connection keeps it off, and holds while one does.
 */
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
