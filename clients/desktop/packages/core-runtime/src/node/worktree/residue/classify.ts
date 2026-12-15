import type {
  CoreWorktreeResidueClass,
  CoreWorktreeResidueEntry,
} from '@canopy/protocol/canopy-core';
import {
  worktreeStorageKeyOfRow,
  worktreeSavedReferencesOfRow,
} from '../../w5/worktree-storage-keys';
import { samePersistedResiduePath, type ResiduePlatform } from './contained-fs';
import { sourceComplete } from './types';
import type { OwnerSnapshot, ScannedEntry } from './types';
export type Classification = Pick<
  CoreWorktreeResidueEntry,
  | 'class'
  | 'reason'
  | 'provenance'
  | 'containerState'
  | 'alsoClaimedBy'
  | 'note'
>;
const precedence: CoreWorktreeResidueClass[] = [
  'active',
  'pending',
  'restore-residue',
  'archive-attributed',
  'retired',
];
const unclassified = (
  reason: CoreWorktreeResidueEntry['reason'],
): Classification => ({ class: 'unclassified', reason });
export function classifyResidue(
  entry: ScannedEntry,
  owners: OwnerSnapshot,
  scanStart: number,
  platform: ResiduePlatform = 'linux',
): Classification {
  const { parsed, disk, root } = entry;
  if (parsed.reason)
    return {
      ...unclassified(parsed.reason),
      ...(parsed.note && { note: parsed.note }),
    };
  const key = parsed.match;
  if (!key) return unclassified('not-a-key');
  const checkout = root.id === 'checkouts';
  const aside = parsed.sidecar === 'discard-aside';
  const quarantine = parsed.sidecar === 'quarantine';
  const slot =
    root.id === 'browser-task-slots'
      ? owners.taskSlots.values.find((value) => value.id === key)
      : undefined;
  const savedId = aside || quarantine;
  if (
    disk.kind === 'other' ||
    (disk.kind === 'symlink' &&
      !(
        checkout && owners.rows.values.some((row) => row.links.includes(key))
      )) ||
    (disk.kind !== root.kind && disk.kind !== 'symlink')
  )
    return unclassified('unsafe-entry');
  if (root.id === 'archived-containers' && !aside) {
    const container = owners.archives.values.find(
      (archive) => archive.id === key,
    );
    return {
      class: 'archived',
      containerState:
        container?.state ??
        (sourceComplete(owners.archives.source) ? 'incomplete' : 'unreadable'),
    };
  }
  const claims = new Set<CoreWorktreeResidueClass>();
  let mismatch = false;
  let restoring = false;
  for (const row of owners.rows.values) {
    const references = worktreeSavedReferencesOfRow(row);
    if (slot) {
      if (references.includes(slot.worktreeId)) {
        if (slot.ownerCreatedAt === row.createdAt) claims.add('active');
        else mismatch = true;
      }
    } else if (savedId) {
      if (
        references.includes(key) ||
        (quarantine && (row.displayName === key || row.links.includes(key)))
      )
        claims.add('active');
    } else if (
      checkout
        ? row.displayName === key || row.links.includes(key)
        : worktreeStorageKeyOfRow(row) === key
    )
      claims.add('active');
  }
  for (const journal of owners.journals.values) {
    if (journal.state === 'completed' && journal.cleanupRequired !== true)
      continue;
    if (
      !journal.worktreeId ||
      journal.ownedPaths.some((path) =>
        samePersistedResiduePath(path.path, disk.path, platform),
      ) ||
      (slot
        ? journal.worktreeId === slot.worktreeId
        : savedId
          ? journal.worktreeId === key ||
            (quarantine && journal.capturedKeys?.checkoutName === key)
          : checkout
            ? journal.capturedKeys?.checkoutName === key
            : (journal.capturedKeys?.storageKey ?? journal.worktreeId) === key)
    )
      claims.add('pending');
  }
  for (const archive of owners.archives.values) {
    if (!slot && !checkout && !savedId && archive.restoredId === key) {
      claims.add('pending');
      restoring = true;
    }
    const identity = archive.identity;
    const matches = slot
      ? identity?.uuid === slot.worktreeId
      : archive.legacyName === key ||
        (aside
          ? archive.id === key ||
            identity?.uuid === key ||
            identity?.storageKey === key
          : quarantine
            ? identity?.displayName === key ||
              identity?.uuid === key ||
              identity?.storageKey === key
            : checkout
              ? identity?.displayName === key
              : identity !== undefined &&
                worktreeStorageKeyOfRow(identity) === key);
    if (!matches) continue;
    if (archive.restoredId) {
      if (!slot && !checkout && !savedId && identity)
        claims.add('restore-residue');
    } else if (archive.state !== 'restored-retained')
      claims.add('archive-attributed');
  }
  if (slot?.lifecycle === 'retired') claims.add('retired');
  // Deletion removes the row before it commits the slot's retirement.
  if (slot?.lifecycle === 'retirement_pending') claims.add('pending');
  const ordered = precedence.filter((claim) => claims.has(claim));
  const first = ordered[0];
  if (first)
    return {
      class: first,
      ...(ordered.length > 1 && { alsoClaimedBy: ordered.slice(1) }),
      ...(first === 'restore-residue' && { provenance: 'retained-archive' }),
      ...(first === 'pending' &&
        restoring && { reason: 'restore-in-progress' }),
    };
  if (mismatch) return unclassified('incarnation-mismatch');
  if (root.id === 'browser-task-slots' && !slot)
    return unclassified('owner-source-incomplete');
  if (
    ![
      owners.rows,
      owners.archives,
      owners.journals,
      ...(slot ? [owners.taskSlots] : []),
    ].every((owner) => sourceComplete(owner.source))
  )
    return unclassified('owner-source-incomplete');
  // A version-1 archive keeps only a name, which may differ from its storage key.
  if (
    !slot &&
    parsed.keyKind !== 'uuid' &&
    owners.archives.values.some((archive) => archive.legacyName !== undefined)
  )
    return unclassified('owner-source-incomplete');
  // Creation and restore reserve exactly this empty directory before their row.
  if (
    root.id === 'worktree-data' &&
    disk.kind === 'directory' &&
    entry.empty !== false
  )
    return unclassified('possible-reservation');
  // Without a modification time (Windows confined listings) an entry is
  // never shown old enough to be an orphan.
  if (disk.mtimeMs === undefined || disk.mtimeMs >= scanStart - 10 * 60 * 1000)
    return unclassified('recent');
  return {
    class: checkout
      ? 'orphan-checkout'
      : parsed.keyKind === 'uuid'
        ? 'orphan-uuid'
        : 'orphan-name',
    provenance: 'unknown',
    ...(!checkout &&
      owners.rows.values.some((row) => row.displayName === key) && {
        note: 'name-matches-row-display-name',
      }),
  };
}
export function revalidateResidue(
  entry: ScannedEntry,
  a: OwnerSnapshot,
  b: OwnerSnapshot,
  scanStart: number,
  platform: ResiduePlatform = 'linux',
): Classification {
  const before = classifyResidue(entry, a, scanStart, platform);
  const after = classifyResidue(entry, b, scanStart, platform);
  const tentative =
    before.class.startsWith('orphan-') ||
    before.class === 'restore-residue' ||
    before.class === 'archive-attributed';
  const revalidated = [
    b.rows,
    b.archives,
    b.journals,
    ...(entry.root.id === 'browser-task-slots' ? [b.taskSlots] : []),
  ].every((owner) => sourceComplete(owner.source));
  if (tentative && !revalidated) return unclassified('owners-not-revalidated');
  if (JSON.stringify(before) !== JSON.stringify(after))
    return unclassified('owners-changed-during-scan');
  return before;
}
