export const MAX_PREVIEW_QUERY_LENGTH = 2_000;

export interface PreviewQueryContext {
  repo: string;
  worktree: string;
}

export function buildPreviewQuery(
  query: string,
  context?: PreviewQueryContext,
): string {
  const parts =
    context === undefined
      ? [query.trim()]
      : [context.repo.trim(), context.worktree.trim(), query.trim()];
  return parts
    .filter((part) => part.length > 0)
    .join(' — ')
    .slice(0, MAX_PREVIEW_QUERY_LENGTH);
}
