import type { LaunchAtLoginStatus } from '../types';

export function launchAtLoginSatisfies(
  status: LaunchAtLoginStatus,
  requested: boolean,
): boolean {
  return requested
    ? status.enabled || status.pendingApproval
    : !status.enabled && !status.pendingApproval;
}
