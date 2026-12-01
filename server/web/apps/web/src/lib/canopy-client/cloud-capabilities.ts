import type { CanopyCapabilities } from '@canopy/app-core';

/** Cloud chat capabilities shared by the browser adapter and server routes. */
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
