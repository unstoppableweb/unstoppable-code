import type { JSX, ReactNode } from 'react';
import { LineChart1Icon, SyncIcon } from '../../icons/AppIcons';
import { ToggleSwitch } from '../../primitives/ToggleSwitch';
import {
  DATA_CHOICES_ACTIVITY_ROWS,
  DATA_CHOICES_COPY,
  resolveDataChoicesGroupStatus,
  toggleDataChoicesGroup,
  type DataChoicesActivityValue,
  type DataChoicesGroupStatus,
} from '../DataChoicesCard';
import type { UsageDataRow, UsageDataRowLocks } from '../UsageDataRows';
import { OnboardingPoint } from './OnboardingPoints';

const USAGE_NOTE = 'Analytics and error reports';
const SYNC_NOTE =
  'Track your agents’ work and costs, and get alerts when they finish';

const WELCOME_ACTIVITY_ROWS = DATA_CHOICES_ACTIVITY_ROWS.filter(
  (row) => row.key !== 'transcripts',
);

function welcomeActivityStatus(
  value: DataChoicesActivityValue,
): DataChoicesGroupStatus {
  const status = resolveDataChoicesGroupStatus(WELCOME_ACTIVITY_ROWS, value);
  return status.state === 'off' && value.transcripts
    ? { ...status, state: 'mixed' }
    : status;
}

function toggleWelcomeActivity(
  value: DataChoicesActivityValue,
): DataChoicesActivityValue {
  if (welcomeActivityStatus(value).state === 'off')
    return toggleDataChoicesGroup(WELCOME_ACTIVITY_ROWS, value);
  return {
    metadata: false,
    plans: false,
    summaries: false,
    transcripts: false,
  };
}

export interface OnboardingDataChoicesProps<K extends string> {
  readonly rows: readonly UsageDataRow<K>[];
  readonly value: Readonly<Record<K, boolean>>;
  readonly locks?: UsageDataRowLocks<K>;
  readonly onChange: (next: Readonly<Record<K, boolean>>) => void;
  readonly activity?: {
    readonly value: DataChoicesActivityValue;
    readonly onChange: (next: DataChoicesActivityValue) => void;
  };
  readonly disabled?: boolean;
  readonly idPrefix: string;
}

function GroupPoint({
  icon,
  switchId,
  name,
  status,
  disabled,
  onToggle,
  note,
  dataTestId,
}: {
  readonly icon: ReactNode;
  readonly switchId: string;
  readonly name: string;
  readonly status: DataChoicesGroupStatus;
  readonly disabled: boolean;
  readonly onToggle: () => void;
  readonly note?: string;
  readonly dataTestId: string;
}): JSX.Element {
  const noteId = `${switchId}-note`;
  return (
    <OnboardingPoint
      icon={icon}
      onPress={status.disabled || disabled ? undefined : onToggle}
      trailing={
        <ToggleSwitch
          id={switchId}
          checked={status.state !== 'off'}
          label={name}
          describedBy={note === undefined ? undefined : noteId}
          disabled={status.disabled || disabled}
          dataTestId={dataTestId}
          onChange={onToggle}
        />
      }
    >
      {note === undefined ? (
        name
      ) : (
        <span className="flex flex-col gap-0.5">
          <span>{name}</span>
          <span
            id={noteId}
            className="text-xs fg-tertiary"
            data-testid={`${dataTestId}-note`}
          >
            {note}
          </span>
        </span>
      )}
    </OnboardingPoint>
  );
}

export function OnboardingDataChoices<K extends string>({
  rows,
  value,
  locks,
  onChange,
  activity,
  disabled = false,
  idPrefix,
}: OnboardingDataChoicesProps<K>): JSX.Element {
  return (
    <>
      <GroupPoint
        icon={<LineChart1Icon size="md" aria-hidden />}
        switchId={`${idPrefix}-group-usage-switch`}
        name={DATA_CHOICES_COPY.usageLabel}
        status={resolveDataChoicesGroupStatus(rows, value, locks)}
        note={USAGE_NOTE}
        disabled={disabled}
        onToggle={(): void =>
          onChange(toggleDataChoicesGroup(rows, value, locks))
        }
        dataTestId={`${idPrefix}-group-usage-toggle`}
      />
      {activity !== undefined && (
        <GroupPoint
          icon={<SyncIcon size="md" aria-hidden />}
          switchId={`${idPrefix}-group-activity-switch`}
          name={DATA_CHOICES_COPY.activityLabel}
          status={welcomeActivityStatus(activity.value)}
          note={SYNC_NOTE}
          disabled={disabled}
          onToggle={(): void =>
            activity.onChange(toggleWelcomeActivity(activity.value))
          }
          dataTestId={`${idPrefix}-group-activity-toggle`}
        />
      )}
    </>
  );
}
