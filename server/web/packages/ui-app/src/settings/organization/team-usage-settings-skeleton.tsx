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

/**
 * Loading states for the Data sharing and Statistics cards, and the parts
 * they share with them. Light on purpose: the organization Settings route
 * skeleton draws these before the page's sections load.
 */

const noop = (): void => undefined;

export const DATA_SHARING_TITLE = 'Data sharing';

export function dataSharingSubtitle(brandName: string): string {
  return `Choose what agent activity members may share with ${brandName} from this organization's work. Anything turned off here is not shared. Usage counts are set under Member usage data. Personal work follows each member's own settings.`;
}

export const STATISTICS_VISIBILITY_TITLE = 'Statistics';
export const STATISTICS_VISIBILITY_SUBTITLE =
  'The dashboard shows totals and cost, never message content.';

/**
 * The scope rows, as an enforcing card lists them: every scope, here with
 * sample values. The scopes are a fixed list, so the count is exact.
 */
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

/**
 * The scope list while plan coverage loads: the real rows with sample values
 * inside `Skeleton`, so skullet measures them into bars in place.
 */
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

export const EXTERNAL_SHARES_EMPTY_COPY =
  'Nothing is shared outside the organization.';

/** The heading of the list of shares outside the organization. */
export function ExternalSharesHeader(): JSX.Element {
  return (
    <Stack gap="tight">
      <Heading level={3} variant="title">
        Shared outside the organization
      </Heading>
      <p className="text-xs fg-secondary">
        Worktrees and Work Entries members have shared with people outside this
        organization. Removing a share takes effect right away.
      </p>
    </Stack>
  );
}

/**
 * The shares while the first page loads, as the empty list's one line: the
 * usual answer, and a list's first row stands about as tall.
 */
function ExternalSharesSample(): JSX.Element {
  return <p className="text-xs fg-secondary">{EXTERNAL_SHARES_EMPTY_COPY}</p>;
}

export function ExternalSharesSkeleton(): JSX.Element {
  return (
    <Skeleton
      loading
      label="Loading shares"
      testId="settings-skeleton-form"
      className="w-full"
    >
      <ExternalSharesSample />
    </Skeleton>
  );
}

const SETTING_ROWS = {
  enforce: {
    label: 'Enforce member data sharing policy',
    description:
      "Members use this organization's settings instead of their own.",
  },
  external: {
    label: 'Allow sharing outside the organization',
    description:
      'Members can share worktrees and Cowork work by email with people outside this organization.',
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
  /** Whether the org enforces its policy, which lists the scopes. */
  readonly enforcing: boolean;
  /** The viewer may manage shares outside the organization. */
  readonly showExternalShares: boolean;
  /** The host shows public artifacts for this organization. */
  readonly showPublicArtifacts: boolean;
}

/** The Data sharing card before the page loads, its rows as bars. */
export function DataSharingCardSkeleton({
  orgId,
  brandName,
  enforcing,
  showExternalShares,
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
            <SampleSwitchRow {...SETTING_ROWS.external} />
            {showExternalShares ? (
              <Stack gap="item">
                <ExternalSharesHeader />
                <ExternalSharesSample />
              </Stack>
            ) : null}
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

/** The Statistics visibility card before the page loads. */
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
  /** Stored three-state value: required / prohibited / unset. */
  value: boolean | null;
  /**
   * The org's WHOLE coverage map, not just this scope's bit: whether an
   * uncovered scope force-enables depends on the org holding some other
   * enforcement capability, so `isScopeRequired` needs all four.
   */
  coverage: EnforcementScopeCoverage;
  /** True while ANY save on the card is in flight, not just this row's. */
  busy: boolean;
  orgId: string;
  /** Whether the prerequisite scope is explicitly prohibited. */
  metadataProhibited: boolean;
  onChange: (scope: DataSharingScopeKey, next: boolean) => void;
}

interface LockedScopeCopy {
  /** Hover explanation carried by the switch's tooltip. */
  tooltip: string;
  /** Parenthetical folded into the switch's accessible name. */
  switchState: string;
  /** The tooltip's CTA, linking to the organization's billing page. */
  upgradeText: string;
}

/**
 * Where an uncovered scope actually sits, in the admin's terms.
 *
 * A scope the plan does not cover is not a scope the admin has an opinion about
 * yet - it is a scope they are not entitled to turn OFF, and `isScopeRequired`
 * (`lib/teams/types.ts`) genuinely projects it as required for every
 * member. So it renders force-enabled: switch on, locked, upgrade path
 * attached. This row and that projection have to keep agreeing; a row that
 * reads "each member chooses" while the server pins the scope on is the exact
 * mismatch this copy was rewritten to close.
 *
 * The one exception is a surviving prohibition, which the same function carves
 * out: a block an org set while entitled still applies after a downgrade,
 * because rolling it back would resume uploading data the org explicitly said
 * not to upload. That row reads blocked, and saying otherwise would be a
 * privacy claim that is simply false.
 *
 * None of this renders in the row - the row is its description and nothing
 * else - so all three strings are derived here together, keeping the tooltip,
 * its CTA, and the switch's accessible name from ever disagreeing about the
 * same row.
 */
function lockedScopeCopy(
  value: boolean | null,
  label: string,
  forceEnabled: boolean,
): LockedScopeCopy {
  const lower = label.toLowerCase();
  // Subscription tiers are retired and every organization now holds every
  // enforcement capability, so no current server response leaves a scope
  // uncovered and this copy does not render. There is no tier left to name.
  const upgradeText = 'Upgrade';

  if (value === false) {
    // Prohibitions survive a downgrade, so this one is still enforced.
    //
    // The label is deliberately NOT the sentence subject: three of the four are
    // plural ("Plans", "Transcripts", "Session summaries"), so `${label} is
    // blocked` reads "Plans is blocked" for everything except usage metadata.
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

  // The org holds no enforcement capability at all, so nothing here is
  // enforced in either direction and each member keeps their own setting.
  // Claiming the sharing is on would be the same over-claim in a plan tier
  // where it happens not to be true - see `canForceEnableUncoveredScopes`.
  return {
    tooltip: `Your plan doesn't include a data sharing policy, so each member chooses ${lower} for themselves.`,
    switchState: 'not included in your plan; each member chooses',
    upgradeText,
  };
}

/**
 * One scope row: its label and disclosure, the required/blocked switch, the
 * feature pills stating what the current position costs, and the dependency
 * note that keeps the policy honest.
 */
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
  // The SAME predicate the server projects enforcement with, so the switch
  // position cannot disagree with what members actually get. Covered rows read
  // the stored value; uncovered rows read force-enabled unless a prohibition
  // survived a downgrade or the org holds no enforcement capability at all.
  const sharing = isScopeRequired(value, scope, coverage);
  const label = DATA_SHARING_SCOPE_LABELS[scope];
  // Derived once so the tooltip and the switch's accessible name always describe
  // the same row the same way.
  const lockedCopy = lockedScopeCopy(
    value,
    label,
    canForceEnableUncoveredScopes(coverage),
  );
  // Strictly `=== false`: an unset prerequisite is the member's own choice, so
  // claiming a dependent scope is silently broken would be a guess.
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
            {/*
             * The lock glyph lives inside the tooltip trigger so the most
             * obvious "why is this locked?" affordance shares one hover target
             * with the switch.
             *
             * `aria-disabled` rather than the native `disabled` attribute: a
             * natively disabled button leaves the tab order and fires no hover
             * events, so the explanation would be unreachable. Note this only
             * buys back hover and focus on the trigger - the Upgrade link
             * *inside* the tooltip is still not keyboard reachable, because
             * `Tooltip` portals its content to `document.body` and tabbing off
             * this switch blurs the wrapper and unmounts the tooltip first. The
             * always-visible `Upgrade` link beneath the row is the accessible
             * path; this tooltip is supplementary.
             */}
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

      {/*
       * Every row is title, description, pills - the same three parts in the
       * same order whether or not the plan covers the scope. Coverage changes
       * the switch and nothing else, so the four rows stay scannable as one
       * list. The locked state lives entirely in the lock glyph, the dimmed
       * switch, the switch's accessible name, and the tooltip.
       */}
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
