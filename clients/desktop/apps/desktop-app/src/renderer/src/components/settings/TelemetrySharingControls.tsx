import type {
  TelemetrySharingPreferences,
  TelemetrySharingVisibility,
} from '@canopy/desktop-shared/types';
import {
  Notice,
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

const DATA_TYPE_MARKS: Readonly<
  Record<keyof TelemetrySharingPreferences, ReactNode>
> = {
  metadata: <Database size="md" className="shrink-0" />,
  plans: <ListChecks size="md" className="shrink-0" />,
  summaries: <FileText size="md" className="shrink-0" />,
  transcripts: <MessagesSquare size="md" className="shrink-0" />,
};

const ORGANIZATION_ACCESS_NOTE =
  "Your organization's owners can view and download it.";

const SHARE_ACTIVITY_LABEL = 'Share activity';
const SHARE_ACTIVITY_DESCRIPTION =
  'Sync agent activity to search past runs and share them with your team.';

type ShareActivityChoice = TelemetrySharingVisibility | 'custom';

interface TelemetrySharingControlsProps {
  value: TelemetrySharingPreferences;
  rawValue?: TelemetrySharingPreferences;
  onChange: (next: TelemetrySharingPreferences) => void;
  availableScopes: readonly TelemetrySharingVisibility[];
  disabled?: boolean;
  locked?: TelemetryLockMap;
  lockTooltip?: string;
  blockedTooltip?: string;
  lockOrganizationName?: string;
  scopeDescriptions?: Record<TelemetrySharingVisibility, string>;
  status?: ReactNode;
  problem?: { readonly message: string; readonly action?: ReactNode };
}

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

function shownScopes(
  available: readonly TelemetrySharingVisibility[],
  selected: TelemetrySharingVisibility | null,
): readonly TelemetrySharingVisibility[] {
  return TELEMETRY_SCOPE_ORDER.filter(
    (scope) => available.includes(scope) || scope === selected,
  );
}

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
  const [customChosen, setCustomChosen] = useState(false);
  const persistBase = rawValue ?? value;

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

  const prerequisiteShared = sharesWithOrganization(
    displayValue[DATA_SHARING_PREREQUISITE_SCOPE],
  );

  function handleChoice(next: ShareActivityChoice): void {
    if (next === 'custom') {
      setCustomChosen(true);
      return;
    }
    setCustomChosen(false);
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
          label={
            <SettingsMarkLabel
              mark={<ShareIcon size="md" className="shrink-0" />}
              title={SHARE_ACTIVITY_LABEL}
              subtitle={
                problem !== undefined ? (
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
            const lockNote =
              isLocked && lockOrganizationName
                ? `${lockValue === 'off' ? 'Turned off by' : 'Required by'} ${lockOrganizationName}.`
                : isLocked
                  ? ((lockValue === 'off' ? blockedTooltip : lockTooltip) ??
                    null)
                  : null;
            const note =
              lockNote ??
              (shared &&
              dataSharingOrganizationAccessNote(dataType.key) !== null
                ? ORGANIZATION_ACCESS_NOTE
                : null);
            return (
              <div
                key={dataType.key}
                data-testid={`telemetry-sharing-row-${dataType.key}`}
                data-locked={isLocked ? 'true' : undefined}
              >
                <SettingsRow
                  label={
                    <SettingsMarkLabel
                      mark={DATA_TYPE_MARKS[dataType.key]}
                      title={dataType.label}
                      subtitle={
                        <>
                          <span className="block">{dataType.description}.</span>
                          {note !== null ? (
                            <span
                              className="block"
                              data-testid={`telemetry-sharing-note-${dataType.key}`}
                            >
                              {note}
                            </span>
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
                  {showDependencyNote ? (
                    <p
                      className="pl-8 text-xs fg-warning"
                      data-testid={`telemetry-sharing-dependency-note-${dataType.key}`}
                    >
                      {dataSharingDependencyNote(dataType.key)}
                    </p>
                  ) : null}
                </SettingsRow>
              </div>
            );
          })
        : null}
    </>
  );
}
