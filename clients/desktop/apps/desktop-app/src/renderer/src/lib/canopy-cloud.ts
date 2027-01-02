import type { CanopyCloudAccountPublicState } from '@canopy/desktop-shared/types';

export function isCanopyCloudConnected(
  account: CanopyCloudAccountPublicState | null | undefined,
): boolean {
  return account?.hasApiKey === true && !!account?.account;
}
