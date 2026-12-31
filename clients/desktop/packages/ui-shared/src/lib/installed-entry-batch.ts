import {
  INSTALLED_ITEM_MARKETPLACE_OWNED_REASON,
  type InstalledItemTarget,
  type InstalledItemUninstallTarget,
} from '@canopy/protocol/installed-items';
import { UNINSTALL_REMOVES_COMPANIONS } from '@canopy/protocol/plugins';
import type { UnifiedEntryRef } from '@canopy/protocol/unified-entry';
import {
  installedEntryStatusState,
  installedItemTargetKey,
  type InstalledEntryStatusState,
  type InstalledItemMutationOutcome,
  type InstalledItemSnapshotState,
} from './installed-item-status';
import { marketplaceDisplayName } from './official-marketplace-products';
import {
  officialMarketplaceProvider,
  type UnifiedEntryAlternative,
} from './unified-plugin-entry';

/**
 * The pure pieces behind one Status row speaking for every installed copy of
 * a plugin (CAN-7547): which copies one change reaches, how their results
 * collapse into one, and how the uninstall confirmation names them. Shared
 * by the desktop detail page and the Customize row's confirmation on the
 * desktop and in the Portal (CAN-9864), so every confirmation lists the
 * copies its request sends by one rule (`batchRemovalPlan`).
 */

export type ReadyStatusState = Extract<
  InstalledEntryStatusState,
  { kind: 'ready' }
>;

/** One installed copy in a batch; the primary has no `copy`. */
export interface InstalledBatchMember {
  readonly copy?: UnifiedEntryAlternative;
  readonly state: ReadyStatusState;
}

function isReady(state: InstalledEntryStatusState): state is ReadyStatusState {
  return state.kind === 'ready';
}

/**
 * Whether a copy's uninstall is still saved after a failed one: main reports
 * it with a retryable `partial_removal` notice, whatever the item's own status
 * or removable flag say. Such a copy is being removed, so a status change must
 * not turn it back on, and an uninstall retry must still reach it.
 */
function hasPendingUninstall(member: InstalledBatchMember): boolean {
  return member.state.item.notices.some(
    (notice) => notice.code === 'partial_removal',
  );
}

/**
 * Whether main reports an install of the copy's own, so a status change
 * belongs on it. The catalog's `installed` state is no proof: an inline
 * listing in another marketplace checkout reads as installed, and main lists
 * it with a status but no install, not removable because its marketplace owns
 * it. Main's `removable` is an install of its own; a bundled copy ships
 * installed and names its own reason. Anything else counts as not installed.
 */
function hasOwnInstall(member: InstalledBatchMember): boolean {
  const { removable, reason } = member.state.item;
  return (
    removable ||
    (reason !== undefined && reason !== INSTALLED_ITEM_MARKETPLACE_OWNED_REASON)
  );
}

/**
 * Whether a status change reaches this copy: it has a status and an install
 * of its own, and no uninstall waiting for cleanup (a status change would undo
 * that uninstall). The uninstall retry still reaches the rest.
 */
function takesStatus(member: InstalledBatchMember): boolean {
  return (
    member.state.item.status !== null &&
    !hasPendingUninstall(member) &&
    hasOwnInstall(member)
  );
}

/**
 * The installed copies the item's uninstall takes with it (`addedWithItem`:
 * its saved links name them and no other item's do, main's rule): the same
 * plugin, so they share the primary's status and removal. The detail
 * snapshot decides, not the catalog: the plugins page and this section load
 * separate snapshots, so a copy installed after the catalog was built still
 * reads `available` there. A copy joins when the snapshot has a ready entry
 * for it and main reports an install of the copy's own (`hasOwnInstall`) or a
 * pending cleanup (`hasPendingUninstall`); the catalog state is no proof (an
 * inline listing in another checkout reads as installed, yet main lists it
 * with no install). A copy the snapshot has no ready entry for (not in the
 * list, still loading, failed) has no member to build: the catalog state would
 * only say it might be installed, and a batch member needs a snapshot entry
 * to send a status, so it is left out, as is any other kind of item. A copy
 * with a pending cleanup stays in the confirmation's list
 * (`batchStatusTargets` skips it).
 *
 * Membership follows `addedWithItem` by design: one Status covers every
 * installed copy the item's Add linked to it. The uninstall sends the
 * item's own target and the copies the confirmation lists. With
 * `UNINSTALL_REMOVES_COMPANIONS` on (CAN-9832), main removes only those
 * copies in the item's own slot, keeping any copy another item
 * still links or the user has since added on their own, and the
 * confirmation names each of them (Plugin | Harness | Marketplace), so this
 * list and main's removal follow one rule (`companionKeysLinkedElsewhere`).
 * Off, the copies stay installed and the confirmation lists none.
 */
export function collectCopyMembers(
  ref: UnifiedEntryRef,
  alsoAvailableFrom: readonly UnifiedEntryAlternative[] | undefined,
  snapshot: InstalledItemSnapshotState,
): InstalledBatchMember[] {
  // A curated plugin's status resolves to its installed marketplace copy too.
  if (ref.type !== 'marketplace-plugin' && ref.type !== 'curated-plugin')
    return [];
  return (alsoAvailableFrom ?? []).flatMap((copy) => {
    if (copy.addedWithItem !== true) return [];
    const state = installedEntryStatusState(copy.ref, snapshot);
    if (!isReady(state)) return [];
    const member = { copy, state };
    return hasOwnInstall(member) || hasPendingUninstall(member) ? [member] : [];
  });
}

/** The primary first, then each copy once: a target never appears twice. */
export function installedBatch(
  primary: InstalledEntryStatusState | null,
  copies: readonly InstalledBatchMember[],
): InstalledBatchMember[] {
  const own: InstalledBatchMember[] =
    primary && isReady(primary) ? [{ state: primary }] : [];
  const seen = new Set<string>();
  return [...own, ...copies].filter((member) => {
    const key = installedItemTargetKey(member.state.item.target);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The first failed outcome, else the primary target's result. */
export function batchOutcome(
  outcomes: readonly InstalledItemMutationOutcome[],
): InstalledItemMutationOutcome {
  return (
    outcomes.find((outcome) => !outcome.ok) ??
    outcomes[0] ?? { ok: true, notices: [] }
  );
}

/**
 * The row's own target first, then every other copy a status change reaches
 * (`takesStatus`).
 */
export function batchStatusTargets(
  batch: readonly InstalledBatchMember[],
  target: InstalledItemTarget,
): InstalledItemTarget[] {
  const key = installedItemTargetKey(target);
  return [
    target,
    ...batch
      .filter(takesStatus)
      .map((member) => member.state.item.target)
      .filter((other) => installedItemTargetKey(other) !== key),
  ];
}

/** A batch member an uninstall removes. */
interface RemovableMember {
  readonly member: InstalledBatchMember;
  readonly uninstallTarget: InstalledItemUninstallTarget;
}

/**
 * The members an uninstall removes, for the confirmation: removable, or with
 * an uninstall still waiting for cleanup, and with an uninstall target, once
 * each. A pending copy is listed even when the snapshot reports it not
 * removable, since main's removal still reaches it.
 */
function removableMembers(
  batch: readonly InstalledBatchMember[],
): RemovableMember[] {
  const seen = new Set<string>();
  return batch.flatMap((member) => {
    const { removable, uninstallTarget } = member.state.item;
    if (uninstallTarget === undefined) return [];
    if (!removable && !hasPendingUninstall(member)) return [];
    const key = JSON.stringify(uninstallTarget);
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ member, uninstallTarget }];
  });
}

/**
 * One copy changing is the row changing: when any batch member is pending,
 * the primary's key is pending too, so its row shows the change.
 */
export function batchPendingKeys(
  pendingKeys: ReadonlySet<string>,
  batch: readonly InstalledBatchMember[],
  primary: InstalledEntryStatusState | null,
): ReadonlySet<string> {
  if (!primary || !isReady(primary)) return pendingKeys;
  const anyPending = batch.some((member) =>
    pendingKeys.has(installedItemTargetKey(member.state.item.target)),
  );
  if (!anyPending) return pendingKeys;
  return new Set([...pendingKeys, installedItemTargetKey(primary.item.target)]);
}

type HarnessSource = Pick<
  UnifiedEntryAlternative,
  'installedHarnesses' | 'harnessRows' | 'installedHarnessNames'
>;

/**
 * The harnesses a copy is installed for, by its own install data: its
 * installed harness rows and installed harness names (which name every
 * harness sharing a facet, such as Cursor), then any Claude or Codex flag
 * they leave out.
 */
function installedHarnessLabel(source: HarnessSource): string | undefined {
  const fromRows = [
    ...(source.harnessRows ?? [])
      .filter((row) => row.installation === 'Installed')
      .map((row) => row.name),
    ...(source.installedHarnessNames ?? []),
  ];
  const fromFlags = [
    ...(source.installedHarnesses?.claude === true ? ['Claude'] : []),
    ...(source.installedHarnesses?.codex === true ? ['Codex'] : []),
  ];
  const labels = [...new Set([...fromRows, ...fromFlags])];
  return labels.length > 0 ? labels.join(', ') : undefined;
}

/** One installed copy an uninstall removes, for the confirmation's list. */
export interface InstalledItemRemovalScopeRow {
  readonly id: string;
  /** The copy's plugin name. */
  readonly name: string;
  /** The copy's publisher, shown after the name and hidden from replay. */
  readonly publisher?: string;
  readonly harness?: string;
  /** The marketplace the copy comes from. */
  readonly source?: string;
}

/** A plugin copy an item's uninstall sends as one of its `companions`. */
export type InstalledItemCompanionTarget = Extract<
  InstalledItemUninstallTarget,
  { kind: 'plugin' }
>;

/**
 * What one Uninstall removes: the confirmation's `rows` (the item and each
 * copy, with harness and marketplace) and the `companions` the request
 * sends. Both come from one pass over the same members, so a confirmation
 * lists exactly the copies its request sends and main removes only those
 * (CAN-9832, CAN-9864). Fewer than two removable members has nothing to list
 * and sends no copy. With `UNINSTALL_REMOVES_COMPANIONS` off (CAN-9812) main
 * removed only the item, so the plan is empty.
 */
export interface InstalledItemRemovalPlan {
  readonly rows: readonly InstalledItemRemovalScopeRow[];
  readonly companions: InstalledItemCompanionTarget[];
}

function emptyRemovalPlan(): InstalledItemRemovalPlan {
  return { rows: [], companions: [] };
}

/** The entry facts a removal plan reads besides its batch. */
export type InstalledItemRemovalEntry = HarnessSource & {
  readonly ref: UnifiedEntryRef;
  readonly name: string;
  readonly sourceLabel?: string;
};

/**
 * The plan for one batch. A copy's harness comes from its own install data,
 * else its official marketplace's provider.
 */
export function batchRemovalPlan(
  batch: readonly InstalledBatchMember[],
  entry: InstalledItemRemovalEntry,
  sourceName: string | undefined,
): InstalledItemRemovalPlan {
  if (!UNINSTALL_REMOVES_COMPANIONS) return emptyRemovalPlan();
  const removable = removableMembers(batch);
  if (removable.length < 2) return emptyRemovalPlan();
  const rows = removable.map(({ member: { copy, state } }) => {
    const ref = copy?.ref ?? entry.ref;
    const harness =
      installedHarnessLabel(copy ?? entry) ??
      (ref.type === 'marketplace-plugin'
        ? officialMarketplaceProvider(ref.marketplaceId)
        : undefined);
    // The copy's marketplace name, as the primary row shows it; the id-based
    // label only when the copy carries no name (a repository id otherwise).
    const source = copy
      ? (copy.marketplaceSourceName ??
        (ref.type === 'marketplace-plugin'
          ? marketplaceDisplayName(ref.marketplaceId)
          : copy.label))
      : (sourceName ?? entry.sourceLabel);
    return {
      id: installedItemTargetKey(state.item.target),
      name: copy?.copyBase?.name ?? copy?.copyName ?? entry.name,
      ...(copy?.copyBase?.publisher
        ? { publisher: copy.copyBase.publisher }
        : {}),
      ...(harness ? { harness } : {}),
      ...(source ? { source } : {}),
    };
  });
  const companions = removable.flatMap(({ member, uninstallTarget }) =>
    member.copy !== undefined && uninstallTarget.kind === 'plugin'
      ? [uninstallTarget]
      : [],
  );
  return { rows, companions };
}

/**
 * The plan for a list row: the same batch the detail page builds, from the
 * row's own ready status and the host's installed-item snapshot. A copy the
 * snapshot has no ready entry for is left out (`collectCopyMembers`).
 */
export function entryRemovalPlan(
  entry: InstalledItemRemovalEntry & {
    readonly alsoAvailableFrom?: readonly UnifiedEntryAlternative[];
  },
  primary: InstalledEntryStatusState | undefined,
  snapshot: InstalledItemSnapshotState | undefined,
): InstalledItemRemovalPlan {
  if (primary === undefined || snapshot === undefined)
    return emptyRemovalPlan();
  return batchRemovalPlan(
    installedBatch(
      primary,
      collectCopyMembers(entry.ref, entry.alsoAvailableFrom, snapshot),
    ),
    entry,
    undefined,
  );
}

/**
 * The fixed warning after an uninstall main reports left linked copies
 * installed (`copiesNotRemoved`), the same on every surface. Names only the
 * item the person chose.
 */
export function copiesNotRemovedMessage(itemName: string): string {
  return `Uninstalled ${itemName}, but a copy it added for another harness is still installed. Uninstall that copy from its own page.`;
}
