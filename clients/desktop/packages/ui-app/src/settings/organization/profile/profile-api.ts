import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import type {
  ApprovedPlanSummary,
  SharedPlanSummary,
} from '@canopy/protocol/plans';
import type { PipelineApiItem } from '@canopy/protocol/pipelines';
import type { SharedRunSummary } from '@canopy/protocol/runs';
import type { DigestArchiveItem } from '@canopy/protocol/settings/account-digests';
import type { OrganizationMemberListPage } from '@canopy/protocol/settings/operations-organization';
import { toTeamApiError } from '../team-api';

export interface PagedResult<T> {
  items: T[];
  nextCursor: string | null;
}

export type MemberPagedLoader<T> = (
  client: AccountOrganizationSettingsClient,
  orgId: string,
  userId: string,
  cursor?: string,
) => Promise<PagedResult<T>>;

function memberPageInput(
  orgId: string,
  userId: string,
  cursor: string | undefined,
): { organizationId: string; userId: string; cursor?: string } {
  return {
    organizationId: orgId,
    userId,
    ...(cursor === undefined || cursor === '' ? {} : { cursor }),
  };
}

async function readMemberPage<T>(
  read: () => Promise<OrganizationMemberListPage<T>>,
): Promise<PagedResult<T>> {
  let page: OrganizationMemberListPage<T>;
  try {
    page = await read();
  } catch (error: unknown) {
    throw toTeamApiError(error);
  }
  return { items: page.data, nextCursor: page.nextCursor };
}

export async function fetchMemberSharedPlans(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  userId: string,
  cursor?: string,
): Promise<PagedResult<SharedPlanSummary>> {
  return readMemberPage(() =>
    client.read(
      'organization.members.plans',
      memberPageInput(orgId, userId, cursor),
    ),
  );
}

export async function fetchMemberApprovedPlans(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  userId: string,
  cursor?: string,
): Promise<PagedResult<ApprovedPlanSummary>> {
  return readMemberPage(() =>
    client.read(
      'organization.members.approvedPlans',
      memberPageInput(orgId, userId, cursor),
    ),
  );
}

export async function fetchMemberSharedRuns(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  userId: string,
  cursor?: string,
): Promise<PagedResult<SharedRunSummary>> {
  return readMemberPage(() =>
    client.read(
      'organization.members.runs',
      memberPageInput(orgId, userId, cursor),
    ),
  );
}

export async function fetchMemberSharedPipelines(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  userId: string,
  cursor?: string,
): Promise<PagedResult<PipelineApiItem>> {
  return readMemberPage(() =>
    client.read(
      'organization.members.pipelines',
      memberPageInput(orgId, userId, cursor),
    ),
  );
}

export async function fetchMemberProfileDigests(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  userId: string,
): Promise<DigestArchiveItem[]> {
  try {
    const body = await client.read('organization.members.digests', {
      organizationId: orgId,
      userId,
    });
    return body.items;
  } catch (error: unknown) {
    throw toTeamApiError(error);
  }
}
