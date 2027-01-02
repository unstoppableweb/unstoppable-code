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

export type ReadyStatusState = Extract<
  InstalledEntryStatusState,
  { kind: 'ready' }
>;

export interface InstalledBatchMember {
  readonly copy?: UnifiedEntryAlternative;
  readonly state: ReadyStatusState;
}

function isReady(state: InstalledEntryStatusState): state is ReadyStatusState {
  return state.kind === 'ready';
}

function hasPendingUninstall(member: InstalledBatchMember): boolean {
  return member.state.item.notices.some(
    (notice) => notice.code === 'partial_removal',
  );
}

function hasOwnInstall(member: InstalledBatchMember): boolean {
  const { removable, reason } = member.state.item;
  return (
    removable ||
    (reason !== undefined && reason !== INSTALLED_ITEM_MARKETPLACE_OWNED_REASON)
  );
}

function takesStatus(member: InstalledBatchMember): boolean {
  return (
    member.state.item.status !== null &&
    !hasPendingUninstall(member) &&
    hasOwnInstall(member)
  );
}

export function collectCopyMembers(
  ref: UnifiedEntryRef,
  alsoAvailableFrom: readonly UnifiedEntryAlternative[] | undefined,
  snapshot: InstalledItemSnapshotState,
): InstalledBatchMember[] {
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

export function batchOutcome(
  outcomes: readonly InstalledItemMutationOutcome[],
): InstalledItemMutationOutcome {
  return (
    outcomes.find((outcome) => !outcome.ok) ??
    outcomes[0] ?? { ok: true, notices: [] }
  );
}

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

interface RemovableMember {
  readonly member: InstalledBatchMember;
  readonly uninstallTarget: InstalledItemUninstallTarget;
}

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

export interface InstalledItemRemovalScopeRow {
  readonly id: string;
  readonly name: string;
  readonly publisher?: string;
  readonly harness?: string;
  readonly source?: string;
}

export type InstalledItemCompanionTarget = Extract<
  InstalledItemUninstallTarget,
  { kind: 'plugin' }
>;

export interface InstalledItemRemovalPlan {
  readonly rows: readonly InstalledItemRemovalScopeRow[];
  readonly companions: InstalledItemCompanionTarget[];
}

function emptyRemovalPlan(): InstalledItemRemovalPlan {
  return { rows: [], companions: [] };
}

export type InstalledItemRemovalEntry = HarnessSource & {
  readonly ref: UnifiedEntryRef;
  readonly name: string;
  readonly sourceLabel?: string;
};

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

export function copiesNotRemovedMessage(itemName: string): string {
  return `Uninstalled ${itemName}, but a copy it added for another harness is still installed. Uninstall that copy from its own page.`;
}
