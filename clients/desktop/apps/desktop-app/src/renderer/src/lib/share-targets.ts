import type {
  CanopyOrganizationSummary,
  CanopyTeamSummary,
} from '@canopy/protocol/pipelines';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { useSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';

export const TEAMS_LOAD_FAILED = "Couldn't load teams. Try again.";
export const ORGANIZATIONS_LOAD_FAILED =
  "Couldn't load organizations. Try again.";

export async function loadSharedTeams(
  query?: string,
): Promise<readonly CanopyTeamSummary[]> {
  const result = await window.pipelines.listSharedTeams(
    query ? { q: query } : {},
  );
  if (!result.success || !result.data) {
    throw new Error(result.error ?? TEAMS_LOAD_FAILED);
  }
  return result.data.data;
}

export async function loadSharedOrganizations(
  query?: string,
): Promise<readonly CanopyOrganizationSummary[]> {
  const result = await window.pipelines.listSharedOrganizations(
    query ? { q: query } : {},
  );
  if (!result.success || !result.data) {
    throw new Error(result.error ?? ORGANIZATIONS_LOAD_FAILED);
  }
  return result.data.data;
}

export function teamOrgShareEntryVisible(
  context: WorkspaceContext | undefined,
  hasExistingShare: boolean,
): boolean {
  return context?.kind !== 'personal' || hasExistingShare;
}

export function useTeamOrgShareEntryVisible(
  hasExistingShare: boolean,
): boolean {
  return teamOrgShareEntryVisible(useSidebarScopingContext(), hasExistingShare);
}
