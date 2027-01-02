import { invalidateGitHubCliStatusCache } from '@/hooks/useGitHubCliStatus';
import { notifyGitHubConnectionChanged } from '@/lib/integrationConnectionEvents';

export type GitHubConnectionProbe = 'connected' | 'disconnected' | 'unknown';

export async function probeGitHubConnected(): Promise<GitHubConnectionProbe> {
  const [pat, cliStatus] = await Promise.all([
    window.api.loadGitHubPat().catch(() => null),
    window.api.getGitHubCliStatus().catch(() => null),
  ]);
  if (typeof pat === 'string' && pat.trim().length > 0) return 'connected';
  if (cliStatus?.authenticated === true) return 'connected';
  return typeof pat === 'string' && cliStatus !== null
    ? 'disconnected'
    : 'unknown';
}

export async function settleGitHubLogin(): Promise<GitHubConnectionProbe> {
  try {
    await window.api.refreshGitHubCredentials();
  } catch {}
  invalidateGitHubCliStatusCache();
  notifyGitHubConnectionChanged();
  return probeGitHubConnected();
}
