export { parseGitHubRepo } from '@canopy/desktop-shared/lib/github-repo';

export { formatDate, formatDateOrEmpty } from '@canopy/ui-shared/lib';

export {
  formatTokenCount,
  formatCost,
  formatDuration,
} from '@canopy/ui-shared/lib';

export { formatRelativeTime } from '@canopy/ui-shared/lib';

export function getBaseName(filePath: string): string {
  const slashIndex = Math.max(
    filePath.lastIndexOf('/'),
    filePath.lastIndexOf('\\'),
  );
  return slashIndex >= 0 ? filePath.slice(slashIndex + 1) : filePath;
}
