import { repositoryNameFromCloneUrl } from '@canopy/protocol/remote-control/shell';

import { parseGitCloneProgressLine } from '@canopy/core-runtime/node/git';
export {
  parseGitCloneProgressLine,
  type GitCloneProgressUpdate,
} from '@canopy/core-runtime/node/git';

export function isGitCloneProgressLine(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed.length === 0 ||
    trimmed.startsWith('Cloning into') ||
    parseGitCloneProgressLine(trimmed) !== null ||
    /^remote: (?:Total|Enumerating|Counting|Compressing)\b/.test(trimmed)
  );
}

export function redactRemoteUrlCredentials(remoteUrl: string): string {
  const trimmed = remoteUrl.trim();
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    if (!url.username && !url.password) return trimmed;
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return redactRemoteUrlCredentialsInText(trimmed);
  }
}

export function inferCloneRepoName(remoteUrl: string): string {
  return repositoryNameFromCloneUrl(redactRemoteUrlCredentials(remoteUrl));
}

export function redactRemoteUrlCredentialsInText(text: string): string {
  return text.replace(/\b([a-z][a-z\d+.-]*:\/\/)[^\s/?#'"<>]+@/gi, '$1');
}
