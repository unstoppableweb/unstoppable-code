'use client';

import {
  AllowPublicArtifactsSettingRow,
  OrganizationPublicArtifactsList,
} from '../../shared-artifacts';
import { useSharedArtifactsHost } from '../../shared-artifacts/shared-artifacts-host';
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_CARD_GROUP_CLASS,
  SETTINGS_CARD_SUBTITLE_CLASS,
} from '@canopy/ui-shared/components/settings/SettingsCard';

import { useEffect, useRef, useState, type JSX } from 'react';
import {
  ConfirmDialog,
  DelayedLoadingPlaceholder,
  ErrorBanner,
  Stack,
  SettingsSelect,
  FormField,
  SettingsRowsRow,
  ToggleSwitch,
  Heading,
} from '@canopy/ui-shared/components';
import {
  DATA_SHARING_PREREQUISITE_SCOPE,
  DATA_SHARING_SCOPE_LABELS,
  DATA_SHARING_SCOPE_ORDER,
  type DataSharingScopeKey,
} from '@canopy/ui-shared/lib';
import type {
  EnforcedSyncScopes,
  EnforcementScopeCoverage,
  OrganizationDetail,
  OrganizationRole,
} from '@canopy/protocol/settings/organization';
import {
  enforcementCoverageFromCapabilities,
  FULL_ENFORCEMENT_COVERAGE,
  isScopeRequired,
  ORGANIZATION_ROLES,
} from '@canopy/protocol/settings/organization';
import {
  canEditOrgEnforcedSettings,
  canEditUsageStatsConfig,
  canViewUsageStats,
} from '@canopy/protocol/settings/organization-permissions';
import { useSettingsBrand, useSettingsClient } from '../host';
import { useSettingsErrorCopy } from '../errors';
import {
  getOrgBillingSummary,
  updateAllowPublicArtifactSharing,
  updateEnforceMemberDataSharing,
  updateEnforcedSync,
  updateUsageStatsMinRole,
} from './team-api';
import type { SettingsFailure } from '../errors';
import { Surface } from '@canopy/ui-shared/components';
import {
  DATA_SHARING_TITLE,
  DataSharingScopeRow,
  DataSharingScopesSkeleton,
  dataSharingSubtitle,
  STATISTICS_VISIBILITY_SUBTITLE,
  STATISTICS_VISIBILITY_TITLE,
} from './team-usage-settings-skeleton';

const USAGE_SETTINGS_ERROR_SCOPE = 'settings.organization.usage-settings';

const NO_ENFORCED_SYNC: EnforcedSyncScopes = {
  transcripts: null,
  plans: null,
  metadata: null,
  summaries: null,
};

type PendingConfirm = 'enable-enforcement' | 'prohibit-metadata';

interface TeamUsageSettingsSectionProps {
  detail: OrganizationDetail;
  onDetailChange: (detail: OrganizationDetail) => void;
}

const ROLE_LABELS: Record<OrganizationRole, string> = {
  OWNER: 'Owners only',
  ADMIN: 'Admins and owners',
  MEMBER: 'All members',
};

function formatScopeList(labels: readonly string[]): string {
  if (labels.length <= 1) {
    return labels[0] ?? '';
  }
  if (labels.length === 2) {
    return `${labels[0]} and ${labels[1]}`;
  }
  return `${labels.slice(0, -1).join(', ')}, and ${labels[labels.length - 1]}`;
}

export function TeamStatisticsVisibilitySection({
  detail,
  onDetailChange,
}: TeamUsageSettingsSectionProps): JSX.Element | null {
  if (!canEditUsageStatsConfig(detail.viewerRole)) {
    return null;
  }

  return <UsageStatsCard detail={detail} onDetailChange={onDetailChange} />;
}

export function TeamDataSharingSection({
  detail,
  onDetailChange,
}: TeamUsageSettingsSectionProps): JSX.Element | null {
  if (!canEditOrgEnforcedSettings(detail.viewerRole)) {
    return null;
  }

  return (
    <EnforcedSettingsCard detail={detail} onDetailChange={onDetailChange} />
  );
}

function UsageStatsCard({
  detail,
  onDetailChange,
}: TeamUsageSettingsSectionProps): JSX.Element {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(USAGE_SETTINGS_ERROR_SCOPE);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<SettingsFailure | null>(null);

  const handleChange = async (nextRole: OrganizationRole): Promise<void> => {
    if (nextRole === detail.usageStatsMinRole) {
      return;
    }
    try {
      setSaving(true);
      setError(null);
      const config = await updateUsageStatsMinRole(client, detail.id, nextRole);
      onDetailChange({
        ...detail,
        usageStatsMinRole: config.usageStatsMinRole,
        canViewUsageStats: canViewUsageStats(
          detail.viewerRole,
          config.usageStatsMinRole,
        ),
      });
    } catch (err) {
      setError(
        errorCopy.actionFailure(err, { action: 'update usage visibility' }),
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <section
      className={SETTINGS_CARD_CLASS}
      data-testid="team-usage-settings-section"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <Heading level={2} variant="section">
          {STATISTICS_VISIBILITY_TITLE}
        </Heading>
        <p className={SETTINGS_CARD_SUBTITLE_CLASS}>
          {STATISTICS_VISIBILITY_SUBTITLE}
        </p>
      </div>
      <div className={SETTINGS_CARD_GROUP_CLASS}>
        <Stack gap="item">
          <ErrorBanner
            errorSource="usage-stats-card"
            className=""
            error={error?.copy}
            details={error?.details}
          />
          <FormField
            label="Who can view usage stats"
            dataTestId="usage-min-role-field"
          >
            {(control) => (
              <div className="relative inline-flex max-w-xs">
                <SettingsSelect
                  {...control}
                  value={detail.usageStatsMinRole}
                  disabled={saving}
                  data-testid="usage-min-role-select"
                  onValueChange={(next) => {
                    if (isRole(next)) {
                      void handleChange(next);
                    }
                  }}
                  width="fill"
                  options={ORGANIZATION_ROLES.map((role) => ({
                    value: role,
                    label: ROLE_LABELS[role],
                  }))}
                />
              </div>
            )}
          </FormField>
        </Stack>
      </div>
    </section>
  );
}

function EnforcedSettingsCard({
  detail,
  onDetailChange,
}: TeamUsageSettingsSectionProps): JSX.Element {
  const brand = useSettingsBrand();
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(USAGE_SETTINGS_ERROR_SCOPE);
  const [savingKey, setSavingKey] = useState<DataSharingScopeKey | null>(null);
  const [savingMaster, setSavingMaster] = useState(false);
  const [savingPublicArtifacts, setSavingPublicArtifacts] = useState(false);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const artifactsHost = useSharedArtifactsHost();
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(
    null,
  );
  const [coverage, setCoverage] = useState<EnforcementScopeCoverage | null>(
    null,
  );
  const [coverageError, setCoverageError] = useState<SettingsFailure | null>(
    null,
  );

  const effectiveCoverage = coverage ?? FULL_ENFORCEMENT_COVERAGE;

  const coverageResolved = coverage !== null || coverageError !== null;
  const [coverageAttempt, setCoverageAttempt] = useState(0);

  const orgId = detail.id;
  const enforcing = detail.enforceMemberDataSharing === true;
  const allowPublicArtifacts = detail.allowPublicArtifactSharing === true;
  const showPublicArtifacts =
    artifactsHost !== null &&
    artifactsHost.capabilities.view &&
    detail.isPersonal !== true;
  const enforcedSync = detail.enforcedSync ?? NO_ENFORCED_SYNC;
  const saving = savingMaster || savingKey !== null || savingPublicArtifacts;

  const latestConfigRef = useRef<{
    enforceMemberDataSharing: boolean;
    enforcedSync: EnforcedSyncScopes;
  }>({ enforceMemberDataSharing: enforcing, enforcedSync });

  useEffect(() => {
    latestConfigRef.current = {
      enforceMemberDataSharing: detail.enforceMemberDataSharing === true,
      enforcedSync: detail.enforcedSync ?? NO_ENFORCED_SYNC,
    };
  }, [detail.enforceMemberDataSharing, detail.enforcedSync]);

  useEffect(() => {
    let cancelled = false;
    void (async (): Promise<void> => {
      try {
        const summary = await getOrgBillingSummary(client, orgId);
        if (!cancelled) {
          setCoverage(
            enforcementCoverageFromCapabilities(summary.capabilities),
          );
          setCoverageError(null);
        }
      } catch (err) {
        if (!cancelled) setCoverageError(errorCopy.loadFailure(err));
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, [client, orgId, errorCopy, coverageAttempt]);

  const retryCoverage = (): void => {
    setCoverageError(null);
    setCoverageAttempt((attempt) => attempt + 1);
  };

  const reportError = (err: unknown, action: string): void => {
    setError(
      errorCopy.actionFailure(err, {
        action,
      }),
    );
  };

  const saveMaster = async (next: boolean): Promise<void> => {
    try {
      setSavingMaster(true);
      setError(null);
      const config = await updateEnforceMemberDataSharing(client, orgId, next);
      latestConfigRef.current = {
        enforceMemberDataSharing: config.enforceMemberDataSharing,
        enforcedSync: config.enforcedSync,
      };
      onDetailChange({
        ...detail,
        enforceMemberDataSharing: config.enforceMemberDataSharing,
        enforcedSync: config.enforcedSync,
      });
    } catch (err) {
      reportError(err, 'update data sharing');
    } finally {
      setSavingMaster(false);
      setPendingConfirm(null);
    }
  };

  const savePublicArtifacts = async (next: boolean): Promise<void> => {
    try {
      setSavingPublicArtifacts(true);
      setError(null);
      const config = await updateAllowPublicArtifactSharing(
        client,
        orgId,
        next,
      );
      onDetailChange({
        ...detail,
        allowPublicArtifactSharing: config.allowPublicArtifactSharing === true,
      });
    } catch (err) {
      reportError(err, 'update public artifacts');
    } finally {
      setSavingPublicArtifacts(false);
    }
  };

  const saveScope = async (
    key: DataSharingScopeKey,
    next: boolean,
  ): Promise<void> => {
    const base = latestConfigRef.current;
    const nextEnforced: EnforcedSyncScopes = {
      ...base.enforcedSync,
      [key]: next,
    };
    try {
      setSavingKey(key);
      setError(null);
      const config = await updateEnforcedSync(
        client,
        orgId,
        nextEnforced,
        base.enforceMemberDataSharing,
      );
      latestConfigRef.current = {
        enforceMemberDataSharing: config.enforceMemberDataSharing,
        enforcedSync: config.enforcedSync,
      };
      onDetailChange({
        ...detail,
        enforceMemberDataSharing: config.enforceMemberDataSharing,
        enforcedSync: config.enforcedSync,
      });
    } catch (err) {
      reportError(err, 'update data sharing');
    } finally {
      setSavingKey(null);
      setPendingConfirm(null);
    }
  };

  const handleMasterChange = (next: boolean): void => {
    if (next) {
      setPendingConfirm('enable-enforcement');
      return;
    }
    void saveMaster(false);
  };

  const handleScopeChange = (key: DataSharingScopeKey, next: boolean): void => {
    if (key === DATA_SHARING_PREREQUISITE_SCOPE && !next) {
      setPendingConfirm('prohibit-metadata');
      return;
    }
    void saveScope(key, next);
  };

  const metadataProhibited =
    enforcedSync[DATA_SHARING_PREREQUISITE_SCOPE] === false;

  const forcedScopes = DATA_SHARING_SCOPE_ORDER.filter(
    (key) =>
      !effectiveCoverage[key] &&
      isScopeRequired(enforcedSync[key], key, effectiveCoverage),
  ).map((key) => DATA_SHARING_SCOPE_LABELS[key].toLowerCase());

  const forcedScopeDisclosure =
    coverageError !== null
      ? " We couldn't load these settings, so some categories may be turned on for everyone."
      : forcedScopes.length > 0
        ? ` Your plan can't turn off ${formatScopeList(forcedScopes)}, so ${forcedScopes.length === 1 ? 'it stays' : 'those stay'} on for everyone.`
        : '';

  return (
    <section
      className={SETTINGS_CARD_CLASS}
      data-testid="team-enforced-settings-section"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <Heading level={2} variant="section">
          {DATA_SHARING_TITLE}
        </Heading>
        <p className={SETTINGS_CARD_SUBTITLE_CLASS}>
          {dataSharingSubtitle(brand.displayName)}
        </p>
      </div>
      <div className={SETTINGS_CARD_GROUP_CLASS}>
        <Stack gap="group">
          {(error || coverageError) && (
            <Stack gap="item">
              <ErrorBanner
                errorSource="enforced-settings-card"
                className=""
                error={error?.copy}
                details={error?.details}
              />
              <ErrorBanner
                errorSource="enforced-settings-card-coverage"
                className=""
                error={coverageError?.copy}
                details={coverageError?.details}
                onRetry={retryCoverage}
              />
            </Stack>
          )}
          <SettingsRowsRow
            label="Enforce member data sharing policy"
            description="Members use this organization's settings instead of their own."
            control={
              <ToggleSwitch
                label="Enforce member data sharing policy"
                checked={enforcing}
                disabled={saving || !coverageResolved}
                dataTestId="enforce-member-data-sharing-checkbox"
                onChange={handleMasterChange}
              />
            }
          />

          {enforcing && !coverageResolved ? (
            <div data-testid="enforced-sync-coverage-pending">
              <DelayedLoadingPlaceholder>
                <DataSharingScopesSkeleton orgId={orgId} />
              </DelayedLoadingPlaceholder>
            </div>
          ) : null}

          {enforcing && coverageResolved ? (
            <Surface variant="outline" className="overflow-hidden">
              <ul className="flex flex-col gap-4 p-4">
                {DATA_SHARING_SCOPE_ORDER.map((key) => (
                  <DataSharingScopeRow
                    key={key}
                    scope={key}
                    value={enforcedSync[key]}
                    coverage={effectiveCoverage}
                    busy={saving}
                    orgId={orgId}
                    metadataProhibited={metadataProhibited}
                    onChange={handleScopeChange}
                  />
                ))}
              </ul>
            </Surface>
          ) : null}

          {showPublicArtifacts ? (
            <>
              <AllowPublicArtifactsSettingRow
                checked={allowPublicArtifacts}
                busy={saving}
                onChange={(next) => void savePublicArtifacts(next)}
              />
              <OrganizationPublicArtifactsList
                client={artifactsHost.client}
                organizationId={orgId}
                onOpen={artifactsHost.openArtifact}
              />
            </>
          ) : null}
        </Stack>
      </div>

      {pendingConfirm === 'enable-enforcement' ? (
        <ConfirmDialog
          title="Enforce data sharing policy for all members?"
          message={`Each member follows the data sharing policy defined by your organization. They can see the policy but not change it.${forcedScopeDisclosure}`}
          confirmLabel="Enforce"
          busyLabel="Saving…"
          busy={savingMaster}
          dataTestId="enforce-member-data-sharing-confirm-dialog"
          confirmTestId="enforce-member-data-sharing-confirm"
          onCancel={() => setPendingConfirm(null)}
          onConfirm={() => void saveMaster(true)}
        />
      ) : null}

      {pendingConfirm === 'prohibit-metadata' ? (
        <ConfirmDialog
          title={`Block ${DATA_SHARING_SCOPE_LABELS.metadata}?`}
          message="Most of Timeline, all of Statistics, member profiles, leaderboards, and push notifications stop working, and every other category here stops uploading because they all depend on it."
          confirmLabel="Block"
          busyLabel="Saving…"
          busy={savingKey === DATA_SHARING_PREREQUISITE_SCOPE}
          destructive
          dataTestId="prohibit-metadata-confirm-dialog"
          confirmTestId="prohibit-metadata-confirm"
          onCancel={() => setPendingConfirm(null)}
          onConfirm={() =>
            void saveScope(DATA_SHARING_PREREQUISITE_SCOPE, false)
          }
        />
      ) : null}
    </section>
  );
}

function isRole(value: string): value is OrganizationRole {
  return value === 'OWNER' || value === 'ADMIN' || value === 'MEMBER';
}
