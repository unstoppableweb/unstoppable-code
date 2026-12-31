import type { RemoteControlChangedFilesNotice } from '@canopy/protocol/remote-control/shell';

export interface ChangedFilesHeaderInput {
  readonly totalCount: number;
  readonly visibleCount?: number;
  readonly notices?: readonly Pick<RemoteControlChangedFilesNotice, 'kind'>[];
}

export function changedFilesHeaderSubtitle(
  input: ChangedFilesHeaderInput,
): string {
  const { totalCount } = input;
  const kinds = new Set((input.notices ?? []).map((notice) => notice.kind));
  if (totalCount > 0) {
    const truncated = kinds.has('truncated');
    const base = `${totalCount}${truncated ? '+' : ''} file${
      totalCount === 1 && !truncated ? '' : 's'
    }`;
    const visible = input.visibleCount ?? totalCount;
    return visible < totalCount ? `${base} (${visible})` : base;
  }
  if (kinds.has('sleeping')) return 'Sleeping';
  if (kinds.has('unavailable') || kinds.has('base_unavailable'))
    return 'Unavailable';
  if (kinds.has('truncated')) return 'Incomplete';
  return 'No local changes';
}

export function changedFilesHeaderHasContent(
  input: ChangedFilesHeaderInput,
): boolean {
  return input.totalCount > 0 || (input.notices?.length ?? 0) > 0;
}
