import { readPreferencesFile } from './preferences-store';
import { checkGitHubCliStatus } from './github-auth';

function sanitizeBranchPrefix(raw: string): string {
  return raw
    .trim()
    .replace(/\/+$/g, '')
    .replace(/[^A-Za-z0-9._-]/g, '');
}

export async function buildBranchPrefix(): Promise<string> {
  const preferences = await readPreferencesFile();

  if (preferences.branchNamePrefixMode === 'github') {
    const ghStatus = await checkGitHubCliStatus();
    if (!ghStatus.username) {
      return '';
    }

    const safeUsername = sanitizeBranchPrefix(ghStatus.username);
    return safeUsername.length > 0 ? `${safeUsername}/` : '';
  }

  if (preferences.branchNamePrefixMode === 'custom') {
    const safePrefix = sanitizeBranchPrefix(preferences.branchNameCustomPrefix);
    return safePrefix.length > 0 ? `${safePrefix}/` : '';
  }

  return '';
}
