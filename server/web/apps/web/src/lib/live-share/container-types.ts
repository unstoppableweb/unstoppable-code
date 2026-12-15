import type { SharedContainerType } from '../../../generated/client';

/** The shared-container types live share uses (CAN-10166). */
export const LIVE_SHARE_CONTAINER_TYPES = [
  'LIVE_WORKTREE',
  'LIVE_COWORK_ENTRY',
] as const satisfies readonly SharedContainerType[];
