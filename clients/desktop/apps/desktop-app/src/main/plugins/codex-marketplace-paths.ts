import * as path from 'node:path';

export function codexMarketplaceRootFromPath(
  marketplacePath?: string | null,
): string | null {
  if (!marketplacePath) {
    return null;
  }

  const manifestPath = path.normalize(marketplacePath);
  const manifestDir = path.dirname(manifestPath);
  if (
    path.basename(manifestDir) === 'plugins' &&
    path.basename(path.dirname(manifestDir)) === '.agents'
  ) {
    return path.dirname(path.dirname(manifestDir));
  }
  if (path.basename(manifestDir) === '.claude-plugin') {
    return path.dirname(manifestDir);
  }

  return manifestDir;
}

export function isNetworkPathSpelling(target: string): boolean {
  return (
    /^[\\/]{2}/.test(target) && !/^[\\/]{2}[?.][\\/][A-Za-z]:[\\/]/.test(target)
  );
}
