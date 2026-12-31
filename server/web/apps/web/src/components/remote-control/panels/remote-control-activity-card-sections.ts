import type { ActivitySectionId } from '@canopy/app-state';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';

export const REMOTE_CONTROL_ACTIVITY_CARD_SECTION_IDS = [
  'summary',
  'changed-files',
  'pull-request',
  'plans',
  'pipeline-runs',
  'scripts',
  'hooks',
  'mcp-servers',
  'terminals',
] as const satisfies readonly ActivitySectionId[];

export type RemoteControlActivityCardSectionId =
  (typeof REMOTE_CONTROL_ACTIVITY_CARD_SECTION_IDS)[number];

export function isRemoteControlActivityCardSectionId(
  value: string | undefined,
  workspaceLocalId?: string,
): value is RemoteControlActivityCardSectionId {
  if (
    value === 'terminals' &&
    workspaceLocalId !== undefined &&
    isCloudLocalId(workspaceLocalId)
  ) {
    return false;
  }
  return REMOTE_CONTROL_ACTIVITY_CARD_SECTION_IDS.some((id) => id === value);
}
