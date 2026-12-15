import type {
  CoreWorktreeResidueEntry,
  CoreWorktreeResidueSource,
  CoreWorktreeResidueWarning,
} from '@canopy/protocol/canopy-core';
import type { W5CommitLogHostPort } from '../../w5/commit-log-file-store';
import type { WorktreeRowIdentity } from '../../w5/worktree-identity';
import type { DestructiveRecoveryRecord } from '@canopy/protocol/remote-control/shell/lifecycle-journal';
import type { DiskEntry } from './contained-fs';
import type { ParsedEntry, ResidueRoot } from './layout';
export type ResidueRowsSource = Pick<W5CommitLogHostPort, 'capture'>;
export interface RowOwner extends WorktreeRowIdentity {
  createdAt: string;
  links: string[];
}
export interface ArchiveOwner {
  id: string;
  identity?: WorktreeRowIdentity;
  /** A version-1 archive without a row snapshot names its worktree only here. */
  legacyName?: string;
  restoredId?: string;
  state: NonNullable<CoreWorktreeResidueEntry['containerState']>;
}
export interface SlotOwner {
  id: string;
  worktreeId: string;
  ownerCreatedAt: string;
  lifecycle: 'active' | 'retirement_pending' | 'retired';
}
export interface OwnerSet<T> {
  source: CoreWorktreeResidueSource;
  fingerprint: string;
  values: T[];
  warnings?: CoreWorktreeResidueWarning[];
}
export interface OwnerSnapshot {
  rows: OwnerSet<RowOwner>;
  archives: OwnerSet<ArchiveOwner>;
  journals: OwnerSet<DestructiveRecoveryRecord>;
  taskSlots: OwnerSet<SlotOwner>;
  warnings: CoreWorktreeResidueWarning[];
  indexHasWorkspace: boolean;
  cowork: boolean;
  ignoredSlots: string[];
  /** The directory, inside the workspace directory, its manifest names for checkouts. */
  checkoutRoot: string;
}
export interface ScannedEntry {
  disk: DiskEntry;
  root: ResidueRoot;
  parsed: ParsedEntry;
  empty?: boolean;
}

export const sourceComplete = (source: {
  state: CoreWorktreeResidueSource['state'];
}): boolean => source.state === 'ok' || source.state === 'absent';
