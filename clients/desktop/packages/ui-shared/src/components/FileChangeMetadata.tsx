import type { JSX } from 'react';
import { DiffLineCounts } from './DiffLineCounts';
import { DiffFileStatusMarker } from './diff/DiffFileTree';

export type FileChangeStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'unmerged'
  | 'type-changed'
  | 'untracked'
  | 'unknown';

const STATUS_LABELS: Record<FileChangeStatus, string> = {
  added: 'Added',
  modified: 'Modified',
  deleted: 'Deleted',
  renamed: 'Renamed',
  copied: 'Copied',
  unmerged: 'Unmerged',
  'type-changed': 'Type changed',
  untracked: 'Untracked',
  unknown: 'Unknown',
};

export interface FileChangeMetadataProps {
  insertions?: number;
  deletions?: number;
  status: FileChangeStatus;
  hideOnHover?: boolean;
}

export function FileChangeMetadata({
  insertions,
  deletions,
  status,
  hideOnHover = false,
}: FileChangeMetadataProps): JSX.Element {
  const hiddenClass = hideOnHover
    ? 'group-hover:hidden group-focus-within:hidden'
    : '';
  const label = STATUS_LABELS[status];
  return (
    <>
      <DiffLineCounts
        insertions={insertions}
        deletions={deletions}
        className={`shrink-0 ${hiddenClass}`}
      />
      <DiffFileStatusMarker
        status={status}
        label={label}
        size="regular"
        className={hiddenClass}
      />
    </>
  );
}
