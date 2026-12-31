import 'server-only';
import {
  SETTINGS_BOOTSTRAP_VERSION,
  type AccountSettingsRoute,
  type OrganizationSettingsRoute,
  type SettingsBootstrap,
  type SettingsOrganizationBootstrap,
  type SettingsPageData,
  type SettingsRoute,
} from '@canopy/protocol/settings';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { isDigestsEnabled } from '@/lib/feature-flags/digests';
import { isRemoteControlAvailable } from '@/lib/feature-flags/remote-control-availability';
import { listsAccountLabs } from '@/lib/experiments/account-labs';
import { isCloudManagedDelegationEnabledFor } from '@/lib/feature-flags/cloud-managed-delegation';
import { readAiGatewayPageData } from '@/lib/model-gateway/page-data';
import {
  readCloudChatsPageData,
  readModelProvidersPageData,
} from '@/lib/model-provider-keys/page-data';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { canAccessAiGatewaySettings } from '@canopy/protocol/settings/organization-permissions';
import { loggerFor } from '@/lib/logger';
import { listOrganizationsForUser } from '@/lib/teams/team-service';
import { loadSettingsNavModel } from '@/lib/settings-nav/load-settings-nav-model';
import { bootstrapOrganizationTabs } from '@/lib/settings-nav/bootstrap-organization-tabs';
import {
  buildOrganizationSettingsNavModel,
  readOrganizationSettingsNavData,
} from '@/lib/settings-nav/load-organization-settings-nav-model';
import {
  readAccountBillingPageData,
  readAccountGitPageData,
  readAccountIdentityPageData,
  readAccountIntegrationsPageData,
  readAccountInvoicePageData,
  readAccountProfilePageData,
  readAccountSecurityPageData,
} from './account-page-data';
import {
  readAccountDigestArchive,
  readAccountDigestDetail,
  readFeaturedMemberDigest,
  readOrganizationDigestArchive,
  readOrganizationDigestPageData,
} from './digest-page-data';
import {
  readMemoryExplorerPageAccess,
  readMemoryFactsFirstPage,
  readMemoryFactWithSource,
  readMemoryOpsSnapshot,
} from './memory-page-data';
import {
  hasFeedItemPermalink,
  readMemberProfilePageData,
  readOrganizationInvoicePageData,
} from './organization-page-data';
import {
  readOrganizationTeamPageData,
  toOrganizationTeamPageDto,
  type TeamPageData,
} from './organization-team-page-data';
import { readTranscriptsPageAccess } from './transcripts-page-data';
import {
  SETTINGS_FORBIDDEN,
  SETTINGS_NOT_FOUND,
  settingsFlagUser,
  settingsReadOk,
  type SettingsReadOutcome,
  type SettingsViewer,
} from './page-data-outcome';

export type { SettingsReadOutcome, SettingsViewer } from './page-data-outcome';

export interface SettingsPageRequestContext {
  readonly mobileBrowser: boolean;
  readonly brandDisplayName: () => Promise<string>;
}

type PageDataOutcome = SettingsReadOutcome<SettingsPageData>;

function withKind<K extends SettingsPageData['kind'], T>(
  kind: K,
  outcome: SettingsReadOutcome<T>,
): SettingsReadOutcome<{ kind: K; data: T }> {
  return outcome.status === 'ok'
    ? settingsReadOk({ kind, data: outcome.data })
    : outcome;
}

async function loadAccountPageData(
  viewer: SettingsViewer,
  route: AccountSettingsRoute,
  context: SettingsPageRequestContext,
): Promise<PageDataOutcome> {
  const { user } = viewer;
  switch (route.page) {
    case 'account':
      return settingsReadOk({
        kind: 'account.account',
        data: readAccountIdentityPageData(user),
      });
    case 'profile':
      return settingsReadOk({
        kind: 'account.profile',
        data: await readAccountProfilePageData(user),
      });
    case 'digests':
      if (!(await isDigestsEnabled('digest-list'))) return SETTINGS_NOT_FOUND;
      if (route.digestId !== undefined) {
        return withKind(
          'account.digest',
          await readAccountDigestDetail(user.id, route.digestId),
        );
      }
      return settingsReadOk({
        kind: 'account.digests',
        data: await readAccountDigestArchive(user.id),
      });
    case 'notifications':
      return settingsReadOk({ kind: 'account.notifications', data: {} });
    case 'labs':
      if (!(await listsAccountLabs(viewer.flagUser ?? user)))
        return SETTINGS_NOT_FOUND;
      return settingsReadOk({ kind: 'account.labs', data: {} });
    case 'appearance':
      return settingsReadOk({ kind: 'account.appearance', data: {} });
    case 'delegation':
      if (!(await isCloudManagedDelegationEnabledFor(settingsFlagUser(viewer))))
        return SETTINGS_NOT_FOUND;
      return settingsReadOk({ kind: 'account.delegation', data: {} });
    case 'plugins':
    case 'mcp':
      if (!isRemoteControlAvailable()) return SETTINGS_NOT_FOUND;
      return settingsReadOk({ kind: `account.${route.page}`, data: {} });
    case 'integrations':
      return withKind(
        'account.integrations',
        await readAccountIntegrationsPageData(viewer),
      );
    case 'git':
      return withKind('account.git', readAccountGitPageData(viewer));
    case 'security':
      return settingsReadOk({
        kind: 'account.security',
        data: await readAccountSecurityPageData(
          viewer,
          await context.brandDisplayName(),
        ),
      });
    case 'model-providers': {
      const page = await readModelProvidersPageData(user.id);
      return page === null ? SETTINGS_NOT_FOUND : settingsReadOk(page);
    }
    case 'cloud-chats': {
      const page = await readCloudChatsPageData(
        user.id,
        await isCloudManagedDelegationEnabledFor(settingsFlagUser(viewer)),
      );
      return page === null ? SETTINGS_NOT_FOUND : settingsReadOk(page);
    }
    case 'ai-gateway':
      return readAccountAiGatewayPageData(user);
    case 'billing':
      if (route.invoiceId !== undefined) {
        return withKind(
          'account.invoice',
          await readAccountInvoicePageData(viewer, route.invoiceId),
        );
      }
      return withKind(
        'account.billing',
        await readAccountBillingPageData(viewer),
      );
  }
}

async function readAccountAiGatewayPageData(
  user: CurrentAccountUser,
): Promise<PageDataOutcome> {
  try {
    const page = await readAiGatewayPageData(user, {
      scope: 'account',
      page: 'ai-gateway',
    });
    return page.kind === 'account.ai-gateway'
      ? settingsReadOk(page)
      : SETTINGS_NOT_FOUND;
  } catch (error) {
    if (error instanceof TeamServiceError && error.status === 403)
      return SETTINGS_FORBIDDEN;
    if (error instanceof TeamServiceError && error.status === 404)
      return SETTINGS_NOT_FOUND;
    throw error;
  }
}

interface OrganizationPageReader {
  readonly viewer: SettingsViewer;
  readonly route: OrganizationSettingsRoute;
  readonly context: SettingsPageRequestContext;
  readTeam(allowPersonal: boolean): Promise<SettingsReadOutcome<TeamPageData>>;
}

async function loadMemoryPageData(
  reader: OrganizationPageReader,
): Promise<PageDataOutcome> {
  const { viewer, route } = reader;
  const [gate, teamRead] = await Promise.all([
    readMemoryExplorerPageAccess(viewer.user.id, route.organizationId),
    reader.readTeam(true).catch((error: unknown): null => {
      loggerFor('settings/page-data').warn('memory_page_team_header_failed', {
        organizationId: route.organizationId,
        error,
      });
      return null;
    }),
  ]);
  if (gate.status !== 'ok') return gate;
  const { access, enabled } = gate.data;
  const header =
    teamRead?.status === 'ok'
      ? { team: toOrganizationTeamPageDto(teamRead.data) }
      : {};
  if (route.factId !== undefined) {
    if (!enabled) {
      return settingsReadOk({
        kind: 'organization.memory.fact',
        data: { ...header, enabled: false },
      });
    }
    const fact = await readMemoryFactWithSource(access, route.factId);
    return withKind(
      'organization.memory.fact',
      fact.status === 'ok'
        ? settingsReadOk({ ...header, enabled: true, ...fact.data })
        : fact,
    );
  }
  if (route.memoryView === 'graph') {
    return settingsReadOk({
      kind: 'organization.memory.graph',
      data: { ...header, enabled },
    });
  }
  if (route.memoryView === 'ops') {
    return settingsReadOk({
      kind: 'organization.memory.ops',
      data: enabled
        ? { ...header, enabled: true, ...(await readMemoryOpsSnapshot(access)) }
        : { ...header, enabled: false },
    });
  }
  return settingsReadOk({
    kind: 'organization.memory.facts',
    data: enabled
      ? {
          ...header,
          enabled: true,
          ...(await readMemoryFactsFirstPage(access)),
        }
      : { ...header, enabled: false },
  });
}

async function loadOrganizationFeedPageData(
  reader: OrganizationPageReader,
): Promise<PageDataOutcome> {
  const { route } = reader;
  const team = await reader.readTeam(true);
  if (team.status !== 'ok') return team;
  if (route.itemId === undefined) {
    return settingsReadOk({
      kind: 'organization.feed',
      data: toOrganizationTeamPageDto(team.data),
    });
  }
  if (
    !team.data.orgLapsed &&
    !(await hasFeedItemPermalink(
      reader.viewer.user.id,
      route.organizationId,
      route.itemId,
    ))
  ) {
    return SETTINGS_NOT_FOUND;
  }
  return settingsReadOk({
    kind: 'organization.feedItem',
    data: {
      ...toOrganizationTeamPageDto(team.data),
      highlightItemId: route.itemId,
    },
  });
}

async function loadOrganizationDigestsPageData(
  reader: OrganizationPageReader,
): Promise<PageDataOutcome> {
  const { route } = reader;
  const userId = reader.viewer.user.id;
  if (!(await isDigestsEnabled('org-digest-list'))) return SETTINGS_NOT_FOUND;
  const team = await reader.readTeam(false);
  if (team.status !== 'ok') return team;
  if (route.digestId !== undefined) {
    return withKind(
      'organization.digest',
      await readOrganizationDigestPageData(
        userId,
        route.organizationId,
        route.digestId,
        team.data,
      ),
    );
  }
  const archive = await readOrganizationDigestArchive(
    userId,
    route.organizationId,
    team.data,
  );
  if (archive.status !== 'ok') return archive;
  return settingsReadOk({
    kind: 'organization.digests',
    data: { ...toOrganizationTeamPageDto(team.data), archive: archive.data },
  });
}

async function loadMemberDigestPageData(
  reader: OrganizationPageReader,
  memberId: string,
  digestId: string,
): Promise<PageDataOutcome> {
  const { viewer, route } = reader;
  if (!(await isDigestsEnabled('digest-list'))) return SETTINGS_NOT_FOUND;
  const [report, profile] = await Promise.all([
    readFeaturedMemberDigest({
      viewerUserId: viewer.user.id,
      organizationExternalId: route.organizationId,
      memberExternalId: memberId,
      digestExternalId: digestId,
    }),
    readMemberProfilePageData(viewer, route.organizationId, memberId, {
      mobileBrowser: reader.context.mobileBrowser,
    }),
  ]);
  if (report.status !== 'ok') return report;
  if (profile.status !== 'ok') return profile;
  return settingsReadOk({
    kind: 'organization.memberDigest',
    data: {
      org: profile.data.org,
      member: { id: profile.data.member.id, name: profile.data.member.name },
      digest: report.data.digest,
      neighbors: report.data.neighbors,
    },
  });
}

async function loadOrganizationMembersPageData(
  reader: OrganizationPageReader,
): Promise<PageDataOutcome> {
  const { route } = reader;
  if (route.userId === undefined) {
    return withKind(
      'organization.members',
      mapTeam(await reader.readTeam(false)),
    );
  }
  if (route.digestId !== undefined) {
    return loadMemberDigestPageData(reader, route.userId, route.digestId);
  }
  return withKind(
    'organization.member',
    await readMemberProfilePageData(
      reader.viewer,
      route.organizationId,
      route.userId,
      { mobileBrowser: reader.context.mobileBrowser },
    ),
  );
}

async function loadOrganizationProjectsPageData(
  reader: OrganizationPageReader,
): Promise<PageDataOutcome> {
  const team = await reader.readTeam(false);
  if (team.status !== 'ok') return team;
  if (!team.data.projectsEnabled) return SETTINGS_NOT_FOUND;
  return settingsReadOk({
    kind: 'organization.projects',
    data: toOrganizationTeamPageDto(team.data),
  });
}

async function loadOrganizationTranscriptsPageData(
  reader: OrganizationPageReader,
): Promise<PageDataOutcome> {
  const { route } = reader;
  const gate = await readTranscriptsPageAccess(
    reader.viewer.user.id,
    route.organizationId,
  );
  if (gate.status !== 'ok') return gate;
  const team = await reader.readTeam(false);
  if (team.status !== 'ok') return team;
  const header = toOrganizationTeamPageDto(team.data);
  if (route.sessionId !== undefined) {
    return settingsReadOk({
      kind: 'organization.transcripts.session',
      data: { team: header, sessionId: route.sessionId },
    });
  }
  return settingsReadOk({
    kind: 'organization.transcripts',
    data: {
      team: header,
      view: route.transcriptsView ?? 'sessions',
      storageAvailable: gate.data.storageAvailable,
    },
  });
}

async function loadOrganizationSettingsPageData(
  reader: OrganizationPageReader,
): Promise<PageDataOutcome> {
  const { route } = reader;
  if (route.invoiceId !== undefined) {
    return withKind(
      'organization.invoice',
      await readOrganizationInvoicePageData(
        reader.viewer,
        route.organizationId,
        route.invoiceId,
      ),
    );
  }
  const team = await reader.readTeam(true);
  if (
    team.status === 'ok' &&
    team.data.isPersonal === true &&
    !canAccessAiGatewaySettings({
      aiGatewayEnabled: true,
      viewerRole: team.data.detail.viewerRole,
    })
  )
    return SETTINGS_NOT_FOUND;
  const outcome = withKind('organization.settings', mapTeam(team));
  return outcome.status === 'ok'
    ? settingsReadOk({
        ...outcome.data,
        data: { ...outcome.data.data, aiGatewayEnabled: true },
      })
    : outcome;
}

async function loadOrganizationPageData(
  viewer: SettingsViewer,
  route: OrganizationSettingsRoute,
  context: SettingsPageRequestContext,
): Promise<PageDataOutcome> {
  const reader: OrganizationPageReader = {
    viewer,
    route,
    context,
    readTeam: (allowPersonal) =>
      readOrganizationTeamPageData(viewer.user, route.organizationId, {
        allowPersonal,
        mobileBrowser: context.mobileBrowser,
      }),
  };

  switch (route.page) {
    case 'feed':
      return loadOrganizationFeedPageData(reader);
    case 'statistics':
      return withKind(
        'organization.statistics',
        mapTeam(await reader.readTeam(true)),
      );
    case 'digests':
      return loadOrganizationDigestsPageData(reader);
    case 'members':
      return loadOrganizationMembersPageData(reader);
    case 'groups':
      return withKind(
        'organization.groups',
        mapTeam(await reader.readTeam(false)),
      );
    case 'projects':
      return loadOrganizationProjectsPageData(reader);
    case 'memory':
      return loadMemoryPageData(reader);
    case 'transcripts':
      return loadOrganizationTranscriptsPageData(reader);
    case 'settings':
      return loadOrganizationSettingsPageData(reader);
  }
}

function mapTeam(
  outcome: SettingsReadOutcome<TeamPageData>,
): SettingsReadOutcome<ReturnType<typeof toOrganizationTeamPageDto>> {
  return outcome.status === 'ok'
    ? settingsReadOk(toOrganizationTeamPageDto(outcome.data))
    : outcome;
}

export async function loadSettingsPageData(
  viewer: SettingsViewer,
  route: SettingsRoute,
  context: SettingsPageRequestContext,
): Promise<PageDataOutcome> {
  switch (route.scope) {
    case 'account':
      return loadAccountPageData(viewer, route, context);
    case 'organizations':
      return settingsReadOk({ kind: 'organization.list', data: {} });
    case 'organization':
      return loadOrganizationPageData(viewer, route, context);
  }
}

async function loadBootstrapOrganization(
  user: CurrentAccountUser,
  organizationId: string,
  memberOrganizationIds: readonly string[],
): Promise<SettingsOrganizationBootstrap | null> {
  if (
    !memberOrganizationIds.includes(organizationId) &&
    user.personalOrganizationExternalId !== organizationId
  ) {
    return null;
  }
  const data = await readOrganizationSettingsNavData(user, organizationId);
  if (!data) return null;
  const model = buildOrganizationSettingsNavModel(data);
  const tabs = bootstrapOrganizationTabs(model);
  return {
    id: model.id,
    name: model.name,
    viewerRole: data.detail.viewerRole,
    isPersonal: data.detail.isPersonal === true,
    visibleTabs: tabs.visibleTabs,
    disabledTabs: tabs.disabledTabs,
    billingNeedsAttention: model.billingNeedsAttention,
    aiGatewayEnabled: data.aiGatewayEnabled,
    billingEnabled: data.billingEnabled,
    memoryEnabled: data.memoryEnabled,
    digestsEnabled: data.digestsEnabled,
    projectsEnabled: data.projectsEnabled,
    canViewUsageStats: data.detail.canViewUsageStats,
    freeAccess: data.freeAccess,
    githubConnected: data.detail.githubConnection.connected,
    transcriptsEnabled: tabs.transcriptsEnabled,
    lapse: data.orgLapsed
      ? {
          trialEndedAt: data.orgTrialEndedAt,
          lapseReason: data.orgLapseReason,
          requiredPlanName: data.requiredPlanName,
        }
      : null,
  };
}

export async function loadSettingsBootstrap(
  viewer: SettingsViewer,
  organizationId?: string,
): Promise<SettingsBootstrap> {
  const { user } = viewer;
  const [navigation, memberships] = await Promise.all([
    loadSettingsNavModel(settingsFlagUser(viewer)),
    listOrganizationsForUser(user),
  ]);
  const organization =
    organizationId === undefined
      ? null
      : await loadBootstrapOrganization(
          user,
          organizationId,
          memberships.map((membership) => membership.id),
        );

  return {
    version: SETTINGS_BOOTSTRAP_VERSION,
    viewer: {
      id: user.externalId,
      email: user.email,
      name: user.name,
      image: user.image,
    },
    account: {
      aiGatewayEnabled: navigation.account.aiGatewayEnabled,
      billingEnabled: navigation.account.billingEnabled,
      digestsEnabled: navigation.account.digestsEnabled,
      integrationsEnabled: navigation.account.integrationsEnabled,
      gitEnabled: navigation.account.gitEnabled === true,
      delegationEnabled: navigation.account.delegationEnabled === true,
      providerApiKeys: navigation.account.providerApiKeys === true,
      freeAccess: navigation.account.freeAccess === true,
    },
    organizations: memberships.map((membership) => ({
      id: membership.id,
      name: membership.name,
      logoUrl: membership.logoUrl,
      role: membership.role,
      isPersonal: membership.id === user.personalOrganizationExternalId,
    })),
    organization,
  };
}
