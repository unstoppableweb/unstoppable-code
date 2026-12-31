import 'server-only';
import type { OrganizationTeamPageData } from '@canopy/protocol/settings';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { isUuid } from '@/lib/uuid';
import {
  listOrganizationsForUser,
  TeamServiceError,
  type getOrganizationDetail,
} from '@/lib/teams/team-service';
import type { OrgTeamsLapseReason } from '@/lib/teams/types';
import {
  readOrganizationSettingsNavData,
  type OrganizationSettingsNavData,
} from '@/lib/settings-nav/load-organization-settings-nav-model';
import {
  SETTINGS_NOT_FOUND,
  settingsReadOk,
  type SettingsReadOutcome,
} from './page-data-outcome';

export interface TeamPageData {
  isPersonal?: boolean;
  detail: Awaited<ReturnType<typeof getOrganizationDetail>>;
  organizations: Awaited<ReturnType<typeof listOrganizationsForUser>>;
  viewerEmail: string;
  billingEnabled: boolean;
  memoryEnabled: boolean;
  digestsEnabled: boolean;
  projectsEnabled: boolean;
  billingNeedsAttention: boolean;
  freeAccess: boolean;
  orgLapsed: boolean;
  orgTrialEndedAt: string | null;
  orgLapseReason: OrgTeamsLapseReason | null;
  requiredPlanName: string | null;
  mobileBrowser: boolean;
}

export type OrganizationNavigationReader = (
  user: CurrentAccountUser,
  orgId: string,
) => Promise<OrganizationSettingsNavData | null>;

export interface OrganizationTeamPageReadOptions {
  readonly allowPersonal?: boolean;
  readonly mobileBrowser: boolean;
  readonly readNavigation?: OrganizationNavigationReader;
}

export async function readOrganizationTeamPageData(
  user: CurrentAccountUser,
  orgId: string,
  options: OrganizationTeamPageReadOptions,
): Promise<SettingsReadOutcome<TeamPageData>> {
  if (!isUuid(orgId)) return SETTINGS_NOT_FOUND;
  const readNavigation =
    options.readNavigation ?? readOrganizationSettingsNavData;

  try {
    const [navigationData, organizations] = await Promise.all([
      readNavigation(user, orgId),
      listOrganizationsForUser(user),
    ]);
    if (!navigationData) return SETTINGS_NOT_FOUND;
    const isPersonal = navigationData.detail.isPersonal === true;
    if (isPersonal && options.allowPersonal !== true) {
      return SETTINGS_NOT_FOUND;
    }
    return settingsReadOk({
      ...navigationData,
      isPersonal,
      organizations,
      viewerEmail: user.email,
      mobileBrowser: options.mobileBrowser,
    });
  } catch (error) {
    if (error instanceof TeamServiceError) return SETTINGS_NOT_FOUND;
    throw error;
  }
}

export function toOrganizationTeamPageDto(
  data: TeamPageData,
): OrganizationTeamPageData {
  return {
    detail: data.detail,
    organizations: data.organizations,
    viewerEmail: data.viewerEmail,
    billingEnabled: data.billingEnabled,
    memoryEnabled: data.memoryEnabled,
    digestsEnabled: data.digestsEnabled,
    projectsEnabled: data.projectsEnabled,
    billingNeedsAttention: data.billingNeedsAttention,
    freeAccess: data.freeAccess,
    lapsed: data.orgLapsed
      ? {
          trialEndedAt: data.orgTrialEndedAt,
          lapseReason: data.orgLapseReason,
          requiredPlanName: data.requiredPlanName,
        }
      : null,
    mobileBrowser: data.mobileBrowser,
  };
}
