import type { ActivitySectionId } from '@canopy/app-state';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';

/**
 * Exactly the built-in sections backed by real fields in the portal session
 * snapshot, plus MCP servers, which a cloud workspace fills from the account
 * connections (REG-2991). Background processes and agent tasks currently have
 * truthful empty shared bodies but no portal transport projection.
 */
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
  // Cloud terminals have their own panel; persisted Activity cards must obey
  // the same exclusion as the add-panel menu.
  if (
    value === 'terminals' &&
    workspaceLocalId !== undefined &&
    isCloudLocalId(workspaceLocalId)
  ) {
    return false;
  }
  return REMOTE_CONTROL_ACTIVITY_CARD_SECTION_IDS.some((id) => id === value);
}
