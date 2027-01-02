import type { JSX } from 'react';
import { FileTreeRow } from './FileTreeRow';
import { Skeleton } from '../primitives/Skeleton';
import {
  LOADING_PLACEHOLDER_DELAY_MS,
  useDelayedFlag,
} from '../lib/useDelayedFlag';

export function FileTreeFolderLoadingRow({
  depth,
}: {
  readonly depth: number;
}): JSX.Element | null {
  const visible = useDelayedFlag(true, LOADING_PLACEHOLDER_DELAY_MS);
  if (!visible) return null;
  return (
    <Skeleton loading label="Loading folder" testId="files-tree-folder-loading">
      <FileTreeRow label="Loading" depth={depth} isDirectory={false} />
    </Skeleton>
  );
}

export function FileTreeFolderEmptyRow({
  depth,
}: {
  readonly depth: number;
}): JSX.Element {
  return (
    <div
      className="flex items-center px-2 py-1 text-2xs fg-tertiary"
      style={{ paddingLeft: `${depth * 16 + 32}px` }}
      data-testid="files-tree-folder-empty"
    >
      Empty folder
    </div>
  );
}
