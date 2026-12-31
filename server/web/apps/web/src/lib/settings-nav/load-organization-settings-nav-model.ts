import 'server-only';
import { cache } from 'react';
import { headers } from 'next/headers';
import { getCurrentSessionUser } from '@/lib/session-user';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { isUuid } from '@/lib/uuid';
import {
  getOrganizationDetail,
  TeamServiceError,
} from '@/lib/teams/team-service';
import { canEditOrg } from '@/lib/teams/team-permissions';
import type { OrgTeamsLapseReason } from '@/lib/teams/types';
import {
  canViewOrgTranscripts,
  visibleOrganizationSettingsSubtabs,
} from '@canopy/protocol/settings/organization-permissions';
import { isCanopyBillingEnabledForBrowserUser } from '@/lib/feature-flags/billing';
import { isOrganizationMemoryEnabled } from '@/lib/feature-flags/organization-memory';
import { isOrganizationTranscriptBrowserEnabled } from '@/lib/feature-flags/organization-transcripts';
import { isDigestsEnabled } from '@/lib/feature-flags/digests';
import {
  LEGACY_FREE_ACCESS,
  LEGACY_LAPSE,
  LEGACY_ORG_LAPSED,
  LEGACY_REQUIRED_PLAN_NAME,
} from '@/lib/billing/legacy-wire-constants';
import {
  LAPSED_LIVE_TABS,
  type OrganizationSettingsNavModel,
  type OrganizationSettingsNavTab,
} from './types';

export const loadSettingsNavViewer = cache(
  async (): Promise<CurrentAccountUser | null> => {
    const result = await getCurrentSessionUser(
      new Request('https://canopy.internal/team', { headers: await headers() }),
    );
    return result.ok ? result.user : null;
  },
);

export interface OrganizationSettingsNavData {
  detail: Awaited<ReturnType<typeof getOrganizationDetail>>;
  aiGatewayEnabled?: boolean;
  billingEnabled: boolean;
  memoryEnabled: boolean;
  digestsEnabled: boolean;
  projectsEnabled: boolean;
  transcriptsEnabled: boolean;
  billingNeedsAttention: boolean;
  freeAccess: boolean;
  orgLapsed: boolean;
  orgTrialEndedAt: string | null;
  orgLapseReason: OrgTeamsLapseReason | null;
  requiredPlanName: string | null;
}

export async function readOrganizationSettingsNavData(
  user: CurrentAccountUser,
  orgId: string,
): Promise<OrganizationSettingsNavData | null> {
  if (!isUuid(orgId)) return null;

  try {
    const [
      detail,
      billingEnabled,
      memoryEnabled,
      digestsEnabled,
      transcriptsEnabled,
    ] = await Promise.all([
      getOrganizationDetail(user, orgId, { allowPersonal: true }),
      isCanopyBillingEnabledForBrowserUser(user),
      isOrganizationMemoryEnabled(orgId),
      isDigestsEnabled('org-digest-list'),
      isOrganizationTranscriptBrowserEnabled(orgId),
    ]);

    const isPersonal = detail.isPersonal === true;

    return {
      detail,
      aiGatewayEnabled: true,
      billingEnabled: !isPersonal && billingEnabled,
      memoryEnabled: !isPersonal && memoryEnabled,
      digestsEnabled: !isPersonal && digestsEnabled,
      projectsEnabled: !isPersonal,
      transcriptsEnabled: !isPersonal && transcriptsEnabled,
      billingNeedsAttention: false,
      freeAccess: LEGACY_FREE_ACCESS,
      orgLapsed: LEGACY_ORG_LAPSED,
      orgTrialEndedAt: null,
      orgLapseReason: LEGACY_LAPSE,
      requiredPlanName: LEGACY_REQUIRED_PLAN_NAME,
    };
  } catch (error) {
    if (error instanceof TeamServiceError) return null;
    throw error;
  }
}

export const loadOrganizationSettingsNavData = cache(
  async (orgId: string): Promise<OrganizationSettingsNavData | null> => {
    if (!isUuid(orgId)) return null;
    const user = await loadSettingsNavViewer();
    if (!user) return null;
    return readOrganizationSettingsNavData(user, orgId);
  },
);

export async function loadOrganizationSettingsNavModel(
  orgId: string,
  { externalAgentsEnabled = false }: { externalAgentsEnabled?: boolean } = {},
): Promise<OrganizationSettingsNavModel | null> {
  const data = await loadOrganizationSettingsNavData(orgId);
  return data
    ? buildOrganizationSettingsNavModel(data, { externalAgentsEnabled })
    : null;
}

export function buildOrganizationSettingsNavModel(
  data: OrganizationSettingsNavData,
  { externalAgentsEnabled = false }: { externalAgentsEnabled?: boolean } = {},
): OrganizationSettingsNavModel {
  const visibleTabs: OrganizationSettingsNavTab[] = ['feed'];
  if (data.detail.canViewUsageStats) visibleTabs.push('statistics');
  const personal = data.detail.isPersonal === true;
  const identity = {
    viewerRole: data.detail.viewerRole,
    logoUrl: data.detail.logoUrl,
    isPersonal: personal,
  };
  const settingsSubtabs = visibleOrganizationSettingsSubtabs({
    viewerRole: data.detail.viewerRole,
    aiGatewayEnabled: data.aiGatewayEnabled,
    lapsed: data.orgLapsed,
    billingEnabled: data.billingEnabled,
    canViewUsageStats: data.detail.canViewUsageStats,
    externalAgentsPolicy:
      externalAgentsEnabled && data.detail.viewerRole === 'OWNER',
    personal,
  });
  if (personal) {
    if (settingsSubtabs.length > 0) visibleTabs.push('settings');
    return {
      id: data.detail.id,
      name: data.detail.name,
      visibleTabs,
      disabledTabs: [],
      billingNeedsAttention: false,
      ...identity,
      settingsSubtabs,
    };
  }
  if (data.digestsEnabled) visibleTabs.push('digests');
  visibleTabs.push('members', 'groups');
  if (data.projectsEnabled) visibleTabs.push('projects');
  if (data.memoryEnabled && canEditOrg(data.detail.viewerRole)) {
    visibleTabs.push('memory');
  }
  if (
    data.transcriptsEnabled &&
    canViewOrgTranscripts(data.detail.viewerRole)
  ) {
    visibleTabs.push('transcripts');
  }
  visibleTabs.push('settings');

  return {
    id: data.detail.id,
    name: data.detail.name,
    visibleTabs,
    disabledTabs: data.orgLapsed
      ? visibleTabs.filter((tab) => !LAPSED_LIVE_TABS.has(tab))
      : [],
    billingNeedsAttention: data.billingNeedsAttention,
    ...identity,
    settingsSubtabs,
  };
}
