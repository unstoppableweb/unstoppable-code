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

/**
 * Said under each switch whatever its state, so people know what they
 * choose before they choose it (CAN-9588). A few words each: the full
 * account of what each covers is in Settings → Privacy.
 */
const USAGE_NOTE = 'Usage analytics and error reports';
// What sync gets the person, without naming pages they haven't seen yet.
const SYNC_NOTE =
  'Track your agents’ work and costs, and get alerts when they finish';

/**
 * What the welcome step's sync switch turns on: activity, plans and
 * summaries. Full transcripts are never turned on from first run: shared,
 * an organization's owners can read and download those of its work, which
 * a switch with no description can't say. They are set in Settings →
 * Privacy, where that is explained. Off turns every type off, transcripts
 * included.
 */
const WELCOME_ACTIVITY_ROWS = DATA_CHOICES_ACTIVITY_ROWS.filter(
  (row) => row.key !== 'transcripts',
);

function welcomeActivityStatus(
  value: DataChoicesActivityValue,
): DataChoicesGroupStatus {
  const status = resolveDataChoicesGroupStatus(WELCOME_ACTIVITY_ROWS, value);
  // Transcripts on alone (set in Settings) still reads as something on.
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

/**
 * The first-run data choices (`DataChoicesCard`'s two groups, with its
 * names) as points of the welcome step's list: the same glyph, line and
 * spacing as the points above them, each with its switch at the trailing
 * edge. Place inside `OnboardingPoints`.
 *
 * Only the two group switches and their names: first run asks one question
 * per group, and what each group covers, flow by flow, is in Settings →
 * Privacy. The host seeds the values, resolves locks and saves.
 */
export interface OnboardingDataChoicesProps<K extends string> {
  /** The rows the "Help improve the app" switch covers. */
  readonly rows: readonly UsageDataRow<K>[];
  readonly value: Readonly<Record<K, boolean>>;
  readonly locks?: UsageDataRowLocks<K>;
  readonly onChange: (next: Readonly<Record<K, boolean>>) => void;
  /** The activity sync choice. */
  readonly activity?: {
    readonly value: DataChoicesActivityValue;
    readonly onChange: (next: DataChoicesActivityValue) => void;
  };
  /** Disables every switch, for example while the choices save. */
  readonly disabled?: boolean;
  /**
   * Prefix for DOM ids and test ids, as `DataChoicesCard`'s:
   * `${idPrefix}-group-usage-toggle` and `${idPrefix}-group-activity-toggle`.
   */
  readonly idPrefix: string;
}

/** One group as a point: its glyph, its name, and the switch for all of it. */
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
  /** A line under the name, also read with the switch. */
  readonly note?: string;
  readonly dataTestId: string;
}): JSX.Element {
  const noteId = `${switchId}-note`;
  return (
    <OnboardingPoint
      icon={icon}
      // The whole line flips the switch, as a label would.
      onPress={status.disabled || disabled ? undefined : onToggle}
      // A yes/no per group: a group partly on (only from choices saved in
      // Settings → Privacy, never from this step) reads as on, with no
      // "Some on" here, and a press turns it all off.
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
      {/* The switch carries the name itself (`label`), so this is text. */}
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
