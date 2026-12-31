import type { CanopyCapabilities } from '@canopy/app-core';

export const CLOUD_CHAT_CAPABILITIES: Pick<
  CanopyCapabilities,
  | 'chatAttachments'
  | 'chatDeliverables'
  | 'cloudWorkspaceFileWrite'
  | 'delegationLifetimeStatusReads'
  | 'delegationLifetimeLimitExtension'
> = {
  chatAttachments: true,
  chatDeliverables: true,
  cloudWorkspaceFileWrite: true,
  delegationLifetimeStatusReads: false,
  delegationLifetimeLimitExtension: false,
};
