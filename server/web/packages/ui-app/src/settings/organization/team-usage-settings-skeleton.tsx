'use client';

import type { JSX } from 'react';
import { Lock } from '@canopy/ui-shared/icons/AppIcons';
import {
  DataSharingFeaturePills,
  FormField,
  Heading,
  SettingsRowsRow,
  SettingsSelect,
  Skeleton,
  Stack,
  Surface,
  ToggleSwitch,
  Tooltip,
} from '@canopy/ui-shared/components';
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_CARD_GROUP_CLASS,
  SETTINGS_CARD_SUBTITLE_CLASS,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import { organizationBillingPath } from '@canopy/protocol/billing';
import {
  DATA_SHARING_PREREQUISITE_SCOPE,
  DATA_SHARING_SCOPE_DESCRIPTIONS,
  DATA_SHARING_SCOPE_LABELS,
  DATA_SHARING_SCOPE_ORDER,
  dataSharingDependencyNote,
  type DataSharingScopeKey,
} from '@canopy/ui-shared/lib';
import {
  canForceEnableUncoveredScopes,
  FULL_ENFORCEMENT_COVERAGE,
  isScopeRequired,
  type EnforcementScopeCoverage,
} from '@canopy/protocol/settings/organization';
import { AllowPublicArtifactsSettingRow } from '../../shared-artifacts/AllowPublicArtifactsSettingRow';
import { SHARED_ARTIFACT_COPY } from '../../shared-artifacts/shared-artifact-copy';
import { SharedArtifactListEmpty } from '../../shared-artifacts/shared-artifact-list-empty';

const noop = (): void => undefined;

export const DATA_SHARING_TITLE = 'Data sharing';

export function dataSharingSubtitle(brandName: string): string {
  return `Choose what agent activity members may share with ${brandName} from this organization's work. Anything turned off here is not shared. Usage counts are set under Member usage data. Personal work follows each member's own settings.`;
}

export const STATISTICS_VISIBILITY_TITLE = 'Statistics';
export const STATISTICS_VISIBILITY_SUBTITLE =
  'The dashboard shows totals and cost, never message content.';

function DataSharingScopesSample({ orgId }: { orgId: string }): JSX.Element {
  return (
    <Surface variant="outline" className="overflow-hidden">
      <ul className="flex flex-col gap-4 p-4">
        {DATA_SHARING_SCOPE_ORDER.map((scope) => (
          <DataSharingScopeRow
            key={scope}
            scope={scope}
            value
            coverage={FULL_ENFORCEMENT_COVERAGE}
            busy={false}
            orgId={orgId}
            metadataProhibited={false}
            onChange={noop}
          />
        ))}
      </ul>
    </Surface>
  );
}

export function DataSharingScopesSkeleton({
  orgId,
}: {
  orgId: string;
}): JSX.Element {
  return (
    <Skeleton
      loading
      label="Loading data sharing settings"
      testId="settings-skeleton-form"
      className="w-full"
    >
      <DataSharingScopesSample orgId={orgId} />
    </Skeleton>
  );
}

const SETTING_ROWS = {
  enforce: {
    label: 'Enforce member data sharing policy',
    description:
      "Members use this organization's settings instead of their own.",
  },
} as const;

function SampleSwitchRow({
  label,
  description,
}: {
  readonly label: string;
  readonly description: string;
}): JSX.Element {
  return (
    <SettingsRowsRow
      label={label}
      description={description}
      control={<ToggleSwitch label={label} checked={false} onChange={noop} />}
    />
  );
}

export interface DataSharingCardSkeletonProps {
  readonly orgId: string;
  readonly brandName: string;
  readonly enforcing: boolean;
  readonly showPublicArtifacts: boolean;
}

export function DataSharingCardSkeleton({
  orgId,
  brandName,
  enforcing,
  showPublicArtifacts,
}: DataSharingCardSkeletonProps): JSX.Element {
  return (
    <section className={SETTINGS_CARD_CLASS}>
      <div className="flex min-w-0 flex-col gap-1">
        <Heading level={2} variant="section">
          {DATA_SHARING_TITLE}
        </Heading>
        <p className={SETTINGS_CARD_SUBTITLE_CLASS}>
          {dataSharingSubtitle(brandName)}
        </p>
      </div>
      <div className={SETTINGS_CARD_GROUP_CLASS}>
        <Skeleton
          loading
          label="Loading data sharing settings"
          testId="settings-skeleton-form"
          className="w-full"
        >
          <Stack gap="group">
            <SampleSwitchRow {...SETTING_ROWS.enforce} />
            {enforcing ? <DataSharingScopesSample orgId={orgId} /> : null}
            {showPublicArtifacts ? (
              <>
                <AllowPublicArtifactsSettingRow
                  checked={false}
                  busy={false}
                  onChange={noop}
                />
                <SharedArtifactListEmpty
                  label={SHARED_ARTIFACT_COPY.listEmptyOrganizationPublic}
                />
              </>
            ) : null}
          </Stack>
        </Skeleton>
      </div>
    </section>
  );
}

export function StatisticsVisibilityCardSkeleton(): JSX.Element {
  return (
    <section className={SETTINGS_CARD_CLASS}>
      <div className="flex min-w-0 flex-col gap-1">
        <Heading level={2} variant="section">
          {STATISTICS_VISIBILITY_TITLE}
        </Heading>
        <p className={SETTINGS_CARD_SUBTITLE_CLASS}>
          {STATISTICS_VISIBILITY_SUBTITLE}
        </p>
      </div>
      <div className={SETTINGS_CARD_GROUP_CLASS}>
        <Skeleton
          loading
          label="Loading statistics settings"
          testId="settings-skeleton-form"
          className="w-full"
        >
          <FormField label="Who can view usage stats">
            {(control) => (
              <div className="relative inline-flex max-w-xs">
                <SettingsSelect
                  {...control}
                  value="ADMIN"
                  onValueChange={noop}
                  width="fill"
                  options={[{ value: 'ADMIN', label: 'Admins and owners' }]}
                />
              </div>
            )}
          </FormField>
        </Skeleton>
      </div>
    </section>
  );
}

interface DataSharingScopeRowProps {
  scope: DataSharingScopeKey;
  value: boolean | null;
  coverage: EnforcementScopeCoverage;
  busy: boolean;
  orgId: string;
  metadataProhibited: boolean;
  onChange: (scope: DataSharingScopeKey, next: boolean) => void;
}

interface LockedScopeCopy {
  tooltip: string;
  switchState: string;
  upgradeText: string;
}

function lockedScopeCopy(
  value: boolean | null,
  label: string,
  forceEnabled: boolean,
): LockedScopeCopy {
  const lower = label.toLowerCase();
  const upgradeText = 'Upgrade';

  if (value === false) {
    return {
      tooltip: `Your plan no longer includes this policy, but ${lower} stays blocked for every member.`,
      switchState: "blocked; your plan can't change it",
      upgradeText,
    };
  }

  if (forceEnabled) {
    return {
      tooltip: `Your plan doesn't support turning off ${lower} sharing.`,
      switchState: 'always on for your plan',
      upgradeText,
    };
  }

  return {
    tooltip: `Your plan doesn't include a data sharing policy, so each member chooses ${lower} for themselves.`,
    switchState: 'not included in your plan; each member chooses',
    upgradeText,
  };
}

export function DataSharingScopeRow({
  scope,
  value,
  coverage,
  busy,
  orgId,
  metadataProhibited,
  onChange,
}: DataSharingScopeRowProps): JSX.Element {
  const covered = coverage[scope];
  const sharing = isScopeRequired(value, scope, coverage);
  const label = DATA_SHARING_SCOPE_LABELS[scope];
  const lockedCopy = lockedScopeCopy(
    value,
    label,
    canForceEnableUncoveredScopes(coverage),
  );
  const showDependencyNote =
    metadataProhibited && scope !== DATA_SHARING_PREREQUISITE_SCOPE && sharing;

  return (
    <li
      className="flex flex-col gap-2"
      data-testid={`enforced-sync-row-${scope}`}
    >
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-s font-medium fg-primary">{label}</p>
          <p className="text-xs fg-secondary">
            {DATA_SHARING_SCOPE_DESCRIPTIONS[scope]}
          </p>
        </div>
        {covered ? (
          <ToggleSwitch
            checked={sharing}
            label={`Share ${label}`}
            dataTestId={`enforced-sync-toggle-${scope}`}
            disabled={busy}
            onChange={(next) => onChange(scope, next)}
          />
        ) : (
          <Tooltip
            label={
              <span className="block max-w-64 whitespace-normal">
                {lockedCopy.tooltip}
              </span>
            }
            link={{
              href: organizationBillingPath(orgId),
              text: lockedCopy.upgradeText,
              external: false,
            }}
          >
            <span className="flex shrink-0 items-center gap-2">
              <Lock size={12} aria-hidden="true" className="fg-secondary/70" />
              <ToggleSwitch
                checked={sharing}
                label={`Share ${label} (${lockedCopy.switchState})`}
                dataTestId={`enforced-sync-toggle-${scope}`}
                unavailable
                onChange={() => undefined}
              />
            </span>
          </Tooltip>
        )}
      </div>

      <DataSharingFeaturePills
        scope={scope}
        sharing={sharing}
        dataTestId={`enforced-sync-pills-${scope}`}
      />

      {showDependencyNote ? (
        <p
          className="text-xs fg-warning"
          data-testid={`enforced-sync-dependency-${scope}`}
        >
          {dataSharingDependencyNote(scope)}
        </p>
      ) : null}
    </li>
  );
}
