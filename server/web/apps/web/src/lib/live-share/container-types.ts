import type { SharedContainerType } from '../../../generated/client';

export const LIVE_SHARE_CONTAINER_TYPES = [
  'LIVE_WORKTREE',
  'LIVE_COWORK_ENTRY',
] as const satisfies readonly SharedContainerType[];
