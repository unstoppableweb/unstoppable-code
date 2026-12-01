import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import type {
  TelemetrySharingPreferences,
  TelemetrySharingVisibility,
} from '@canopy/desktop-shared/types';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  Notice,
  SettingsLockedLabel,
  SettingsMarkLabel,
  SettingsSelect,
} from '@canopy/ui-shared/components';
import {
  Database,
  FileText,
  ListChecks,
  MessagesSquare,
  ShareIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { DataSharingFeaturePills } from '@canopy/ui-shared/components/DataSharingFeaturePills';
import {
  DATA_SHARING_PREREQUISITE_SCOPE,
  dataSharingDependencyNote,
  dataSharingOrganizationAccessNote,
} from '@canopy/ui-shared/lib/data-sharing-features';
import { type JSX, type ReactNode, useState } from 'react';
import { SettingsRow } from './SettingsLayout';
import {
  sharesWithOrganization,
  TELEMETRY_DATA_TYPES,
  TELEMETRY_SCOPE_DESCRIPTIONS,
  TELEMETRY_SCOPE_LABELS,
  TELEMETRY_SCOPE_ORDER,
} from './telemetry-sharing';
import { NO_LOCKS, type TelemetryLockMap } from './telemetryLocks';

/**
 * The mark each kind of activity leads its row with, in the mark column the
 * Privacy rows share.
 */
const DATA_TYPE_MARKS: Readonly<
  Record<keyof TelemetrySharingPreferences, ReactNode>
> = {
  metadata: <Database size="md" className="shrink-0" />,
  plans: <ListChecks size="md" className="shrink-0" />,
  summaries: <FileText size="md" className="shrink-0" />,
  transcripts: <MessagesSquare size="md" className="shrink-0" />,
};

/**
 * Agent Ledger entries sync under the Session summaries choice (LD02), so
 * that row says so while the Ledger is available.
 */
const LEDGER_SHARING_NOTE = 'Also covers Feed entries.';

const SHARE_ACTIVITY_LABEL = 'Share activity';
/** The row's one line while no single visibility is chosen (Off, Custom). */
const SHARE_ACTIVITY_DESCRIPTION =
  'Sync agent activity to search past runs and share them with your team.';

/** The Share activity choice: one visibility for every kind, or Custom. */
type ShareActivityChoice = TelemetrySharingVisibility | 'custom';

interface TelemetrySharingControlsProps {
  /** Per-data-type selections used for *display*. */
  value: TelemetrySharingPreferences;
  /**
   * As-persisted selections used as the base when building the next value to
   * save. Defaults to {@link value} when omitted, so editing one kind keeps
   * each sibling's stored visibility.
   */
  rawValue?: TelemetrySharingPreferences;
  /** Invoked with the next full preferences object whenever a selection changes. */
  onChange: (next: TelemetrySharingPreferences) => void;
  /**
   * Scopes the user may select. Always includes `off` / `private` ("Just me");
   * `organization` is present only when the linked account belongs to one.
   * `team` is never offered as a choice, but a value persisted earlier still
   * shows as a read-only fallback.
   */
  availableScopes: readonly TelemetrySharingVisibility[];
  /** Disable all controls (e.g. while preferences are loading). */
  disabled?: boolean;
  /**
   * Per-kind org enforcement. A locked kind is pinned to its enforced value
   * (`organization` when required, `off` when prohibited), its dropdown is
   * disabled, and its row says why. The Share activity choice never
   * overrides a locked kind.
   */
  locked?: TelemetryLockMap;
  /** Shown on a REQUIRED kind, e.g. "Managed by Acme. Contact an admin to change." */
  lockTooltip?: string;
  /** Shown on a PROHIBITED kind, explaining that the block applies everywhere. */
  blockedTooltip?: string;
  /**
   * The selected org that holds the locks, named in each locked row's inline
   * badge ("Required by Acme" / "Turned off by Acme").
   */
  lockOrganizationName?: string;
  /**
   * What each visibility means. Defaults to the context-free descriptions;
   * surfaces pass {@link resolveTelemetryScopeDescriptions} so `Organization`
   * names the selected org, or explains that Personal work stays private.
   * The chosen one shows under the Share activity row's subtitle.
   */
  scopeDescriptions?: Record<TelemetrySharingVisibility, string>;
  /** The sync status line, shown under the Share activity row. */
  status?: ReactNode;
  /**
   * A sync that is not getting through. Its sentence takes the Share activity
   * row's subtitle, and its fix sits before the row's dropdown.
   */
  problem?: { readonly message: string; readonly action?: ReactNode };
}

/**
 * The visibility every data type shares, or `null` when they differ, so the
 * Share activity choice reads Custom over mixed choices.
 */
function commonScope(
  value: TelemetrySharingPreferences,
): TelemetrySharingVisibility | null {
  const [first, ...rest] = TELEMETRY_DATA_TYPES.map(
    (dataType) => value[dataType.key],
  );
  if (first === undefined) {
    return null;
  }
  return rest.every((scope) => scope === first) ? first : null;
}

/** The scopes a dropdown offers: the available ones, and the chosen one. */
function shownScopes(
  available: readonly TelemetrySharingVisibility[],
  selected: TelemetrySharingVisibility | null,
): readonly TelemetrySharingVisibility[] {
  return TELEMETRY_SCOPE_ORDER.filter(
    (scope) => available.includes(scope) || scope === selected,
  );
}

/**
 * Privacy → Share activity: one dropdown sets every kind of activity at
 * once (Off, Just me, Organization), which is what "All activity" did.
 * Custom, or kinds whose choices differ, show the four per-kind rows right
 * under it, each a row of its own with the features it powers. Rows only;
 * the Privacy tab places them in its box. Pure: it takes `value` +
 * `onChange` and never touches `window.api`.
 *
 * Kinds the selected organization enforces stay pinned to the enforced
 * value and always show their own rows, so the lock is visible; the Share
 * activity choice then saves only the kinds that are not locked. A member
 * changing their own sharing affects only themselves, so there is no
 * confirmation step here; the org-side card confirms because an admin's
 * change reaches every member.
 */
export function TelemetrySharingControls({
  value,
  rawValue,
  onChange,
  availableScopes,
  disabled = false,
  locked = NO_LOCKS,
  lockTooltip,
  blockedTooltip,
  lockOrganizationName,
  scopeDescriptions = TELEMETRY_SCOPE_DESCRIPTIONS,
  status,
  problem,
}: TelemetrySharingControlsProps): JSX.Element {
  const ledgerEnabled = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key),
  );
  const [customChosen, setCustomChosen] = useState(false);
  // Persist edits from the stored preference so display-only org locks are
  // never baked into storage; fall back to `value` when no raw value is supplied.
  const persistBase = rawValue ?? value;

  /**
   * Show every locked kind at its enforced value, leaving user-controlled
   * kinds untouched. Pinning to the lock's own value (rather than assuming
   * `organization`) is what shows a prohibited kind at `off`.
   *
   * Display only (CAN-3459): locks describe the selected org's policy, which
   * main applies per item to that org's work. They are never written into the
   * saved preference, which always holds the member's own choice.
   */
  function applyLocks(
    next: TelemetrySharingPreferences,
  ): TelemetrySharingPreferences {
    const result = { ...next };
    for (const dataType of TELEMETRY_DATA_TYPES) {
      const lockValue = locked[dataType.key];
      if (lockValue !== null) {
        result[dataType.key] = lockValue;
      }
    }
    return result;
  }

  const displayValue = applyLocks(value);
  const common = commonScope(displayValue);
  const anyLocked = TELEMETRY_DATA_TYPES.some(
    (dataType) => locked[dataType.key] !== null,
  );
  const showKinds = customChosen || common === null || anyLocked;
  const choice: ShareActivityChoice =
    showKinds || common === null ? 'custom' : common;

  // Every dependent kind silently uploads nothing while Usage metadata is not
  // reaching the organization, so each row below flags that dependency
  // inline rather than leaving the member to discover the dead end later.
  const prerequisiteShared = sharesWithOrganization(
    displayValue[DATA_SHARING_PREREQUISITE_SCOPE],
  );

  function handleChoice(next: ShareActivityChoice): void {
    if (next === 'custom') {
      setCustomChosen(true);
      return;
    }
    setCustomChosen(false);
    // Locked kinds keep the member's stored choice; main enforces the lock.
    const result = { ...persistBase };
    for (const dataType of TELEMETRY_DATA_TYPES) {
      if (locked[dataType.key] === null) result[dataType.key] = next;
    }
    onChange(result);
  }

  function handleKind(
    key: keyof TelemetrySharingPreferences,
    scope: TelemetrySharingVisibility,
  ): void {
    if (locked[key] !== null) {
      return;
    }
    // Build from `persistBase` (not the display `value`) so changing one kind
    // preserves each sibling's genuine stored visibility. Locks are
    // deliberately NOT applied here: they are display only, and the saved
    // preference keeps the member's own choice for every kind. Main enforces
    // each org's policy per item against the org that owns the work, so
    // pinning the selected org's values would leak them into Personal and
    // other orgs' work (CAN-3459).
    onChange({ ...persistBase, [key]: scope });
  }

  const choiceScopes = shownScopes(
    availableScopes,
    choice === 'custom' ? null : choice,
  );

  return (
    <>
      <div data-testid="telemetry-sharing-controls">
        <SettingsRow
          dataTestId="telemetry-sharing-share-activity"
          // One line under the name: a sync problem when there is one,
          // otherwise what the chosen visibility does, or what sharing is
          // for while none is chosen. The quiet sync status is a line under
          // the row.
          label={
            <SettingsMarkLabel
              mark={<ShareIcon size="md" className="shrink-0" />}
              title={SHARE_ACTIVITY_LABEL}
              subtitle={
                problem !== undefined ? (
                  // A row notice with no glyph is one line in the
                  // subtitle's size and the destructive ink. Main records
                  // the failure itself.
                  <Notice
                    shape="row"
                    intent="destructive"
                    icon={null}
                    role="status"
                    errorRecordingDisabled
                    data-testid="settings-cloud-sync-status-problem"
                  >
                    {problem.message}
                  </Notice>
                ) : choice !== 'custom' && choice !== 'off' ? (
                  <span data-testid="telemetry-sharing-scope-description">
                    {scopeDescriptions[choice]}
                  </span>
                ) : (
                  SHARE_ACTIVITY_DESCRIPTION
                )
              }
            />
          }
          control={
            <>
              {problem?.action}
              <SettingsSelect<ShareActivityChoice>
                aria-label={SHARE_ACTIVITY_LABEL}
                value={choice}
                disabled={disabled}
                onValueChange={handleChoice}
                data-testid="telemetry-sharing-bulk-selector"
                options={[
                  ...choiceScopes.map((scope) => ({
                    value: scope,
                    label: TELEMETRY_SCOPE_LABELS[scope],
                    // A `team` value saved earlier shows, but is never offered.
                    disabled: !availableScopes.includes(scope),
                    testId: `telemetry-sharing-bulk-${scope}`,
                  })),
                  {
                    value: 'custom',
                    label: 'Custom',
                    testId: 'telemetry-sharing-bulk-custom',
                  },
                ]}
              />
            </>
          }
        >
          {/* Under the row's text, past the mark column. */}
          {status ? <div className="pl-8">{status}</div> : null}
        </SettingsRow>
      </div>

      {showKinds
        ? TELEMETRY_DATA_TYPES.map((dataType) => {
            const lockValue = locked[dataType.key];
            const isLocked = lockValue !== null;
            const selected = displayValue[dataType.key];
            const shared = sharesWithOrganization(selected);
            const showDependencyNote =
              shared &&
              !prerequisiteShared &&
              dataType.key !== DATA_SHARING_PREREQUISITE_SCOPE;
            const accessNote = dataSharingOrganizationAccessNote(dataType.key);
            const lockNote = isLocked
              ? lockValue === 'off'
                ? blockedTooltip
                : lockTooltip
              : undefined;
            return (
              // The wrapper is the group's row: it carries the lock state the
              // row itself has no attribute for.
              <div
                key={dataType.key}
                data-testid={`telemetry-sharing-row-${dataType.key}`}
                data-locked={isLocked ? 'true' : undefined}
              >
                <SettingsRow
                  label={
                    <SettingsMarkLabel
                      mark={DATA_TYPE_MARKS[dataType.key]}
                      title={
                        <SettingsLockedLabel
                          label={dataType.label}
                          reason={
                            isLocked && lockOrganizationName
                              ? `${lockValue === 'off' ? 'Turned off by' : 'Required by'} ${lockOrganizationName}`
                              : null
                          }
                          dataTestId={`telemetry-sharing-lock-badge-${dataType.key}`}
                        />
                      }
                      subtitle={
                        <>
                          <span className="block">{dataType.description}.</span>
                          {ledgerEnabled && dataType.key === 'summaries' ? (
                            <span
                              className="block"
                              data-testid="telemetry-sharing-ledger-note"
                            >
                              {LEDGER_SHARING_NOTE}
                            </span>
                          ) : null}
                          {accessNote ? (
                            <span
                              className="block"
                              data-testid={`telemetry-sharing-owner-access-note-${dataType.key}`}
                            >
                              {accessNote}
                            </span>
                          ) : null}
                          {lockNote ? (
                            <span className="block">{lockNote}</span>
                          ) : null}
                        </>
                      }
                    />
                  }
                  control={
                    <SettingsSelect<TelemetrySharingVisibility>
                      aria-label={dataType.label}
                      value={selected}
                      disabled={disabled || isLocked}
                      onValueChange={(scope): void =>
                        handleKind(dataType.key, scope)
                      }
                      data-testid={`telemetry-sharing-${dataType.key}-selector`}
                      options={shownScopes(availableScopes, selected).map(
                        (scope) => ({
                          value: scope,
                          label: TELEMETRY_SCOPE_LABELS[scope],
                          disabled: !availableScopes.includes(scope),
                          testId: `telemetry-sharing-${dataType.key}-${scope}`,
                        }),
                      )}
                    />
                  }
                >
                  {/*
                    Unlike the org admin card, a member's setting always has a
                    consequence, so the pills render on every row rather than
                    only on the rows an org has an opinion about.
                    `includeEnforcementOnly` is false because run sharing
                    bypasses the ambient gate: claiming the member's own
                    Transcripts-off turns off Shared runs would be a lie.
                    They sit under the row's text, past the mark column.
                  */}
                  <div className="flex flex-col gap-2 pl-8 empty:hidden">
                    <DataSharingFeaturePills
                      scope={dataType.key}
                      sharing={shared}
                      includeEnforcementOnly={false}
                      tone="quiet"
                      dataTestId={`telemetry-sharing-features-${dataType.key}`}
                    />
                    {showDependencyNote ? (
                      <p
                        className="text-xs fg-warning"
                        data-testid={`telemetry-sharing-dependency-note-${dataType.key}`}
                      >
                        {dataSharingDependencyNote(dataType.key)}
                      </p>
                    ) : null}
                  </div>
                </SettingsRow>
              </div>
            );
          })
        : null}
    </>
  );
}
