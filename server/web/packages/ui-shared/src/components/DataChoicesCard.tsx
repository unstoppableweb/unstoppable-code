import { useId, type JSX, type ReactNode } from 'react';
import { Badge } from '../primitives/Badge';
import { Button } from '../primitives/Button';
import { Heading } from '../primitives/Heading';
import { ToggleSwitch } from '../primitives/ToggleSwitch';
import {
  DATA_SHARING_PREREQUISITE_SCOPE,
  DATA_SHARING_SCOPE_LABELS,
  DATA_SHARING_SCOPE_ORDER,
  ONBOARDING_SYNC_FEATURE_IDS,
  dataSharingDependencyNote,
  dataSharingFeatureLabel,
  dataSharingScopeRowHint,
  type DataSharingScopeKey,
} from '../lib/data-sharing-features';
import { SettingsRowsGroup, SettingsRowsRow } from './settings/SettingsRows';
import {
  UsageDataRows,
  type UsageDataRow,
  type UsageDataRowLocks,
} from './UsageDataRows';

export type DataChoicesGroupState = 'on' | 'off' | 'mixed';

export interface DataChoicesGroupStatus {
  readonly state: DataChoicesGroupState;
  readonly disabled: boolean;
}

interface GroupEntry<K extends string> {
  readonly key: K;
  readonly parent: K | null;
}

function groupEntries<K extends string>(
  rows: readonly UsageDataRow<K>[],
  locks: UsageDataRowLocks<K> | undefined,
): GroupEntry<K>[] {
  const locked = (key: K): boolean => (locks?.[key] ?? null) !== null;
  const entries: GroupEntry<K>[] = [];
  for (const row of rows) {
    if (locked(row.key)) {
      continue;
    }
    entries.push({ key: row.key, parent: null });
    for (const child of row.children ?? []) {
      if (!locked(child.key)) {
        entries.push({ key: child.key, parent: row.key });
      }
    }
  }
  return entries;
}

export function resolveDataChoicesGroupStatus<K extends string>(
  rows: readonly UsageDataRow<K>[],
  value: Readonly<Record<K, boolean>>,
  locks?: UsageDataRowLocks<K>,
): DataChoicesGroupStatus {
  const entries = groupEntries(rows, locks);
  if (entries.length === 0) {
    return { state: 'off', disabled: true };
  }
  const onCount = entries.filter(
    (entry) =>
      value[entry.key] && (entry.parent === null || value[entry.parent]),
  ).length;
  const state: DataChoicesGroupState =
    onCount === entries.length ? 'on' : onCount === 0 ? 'off' : 'mixed';
  return { state, disabled: false };
}

export function toggleDataChoicesGroup<K extends string>(
  rows: readonly UsageDataRow<K>[],
  value: Readonly<Record<K, boolean>>,
  locks?: UsageDataRowLocks<K>,
): Readonly<Record<K, boolean>> {
  const status = resolveDataChoicesGroupStatus(rows, value, locks);
  if (status.disabled) {
    return value;
  }
  const nextOn = status.state === 'off';
  const next: Record<K, boolean> = { ...value };
  for (const entry of groupEntries(rows, locks)) {
    next[entry.key] = nextOn;
  }
  return next;
}

export const DATA_CHOICES_COPY = {
  heading: 'What you share',
  customize: 'Customize',
  done: 'Done',
  usageLabel: 'Help improve the app',
  activityLabel: 'Sync activity to your account',
  activityHint: 'Turn this on to use the features below.',
  activityDetailHint: 'Secrets are scrubbed and transcripts are encrypted.',
  someOn: 'Some on',
} as const;

function GroupSwitch({
  id,
  label,
  status,
  onToggle,
  dataTestId,
}: {
  readonly id: string;
  readonly label: string;
  readonly status: DataChoicesGroupStatus;
  readonly onToggle: () => void;
  readonly dataTestId: string;
}): JSX.Element {
  const mixedId = `${id}-mixed`;
  const mixed = status.state === 'mixed';
  return (
    <>
      {mixed ? (
        <span
          id={mixedId}
          className="text-xs fg-secondary"
          data-testid={`${dataTestId}-mixed`}
        >
          {DATA_CHOICES_COPY.someOn}
        </span>
      ) : null}
      <ToggleSwitch
        id={id}
        checked={status.state !== 'off'}
        label={label}
        describedBy={mixed ? mixedId : undefined}
        disabled={status.disabled}
        dataTestId={dataTestId}
        onChange={onToggle}
      />
    </>
  );
}

export type DataChoicesActivityValue = Readonly<
  Record<DataSharingScopeKey, boolean>
>;

export const DATA_CHOICES_ACTIVITY_ROWS: readonly UsageDataRow<DataSharingScopeKey>[] =
  DATA_SHARING_SCOPE_ORDER.map((scope) => ({
    key: scope,
    label: DATA_SHARING_SCOPE_LABELS[scope],
    description: dataSharingScopeRowHint(scope),
  }));

export interface DataChoicesCardProps<K extends string> {
  readonly rows: readonly UsageDataRow<K>[];
  readonly usageDescription: string;
  readonly extraRows?: readonly UsageDataRow<K>[];
  readonly value: Readonly<Record<K, boolean>>;
  readonly locks?: UsageDataRowLocks<K>;
  readonly onChange: (next: Readonly<Record<K, boolean>>) => void;
  readonly activity?: {
    readonly value: DataChoicesActivityValue;
    readonly onChange: (next: DataChoicesActivityValue) => void;
  };
  readonly expanded: boolean;
  readonly onExpandedChange: (next: boolean) => void;
  readonly footnote?: ReactNode;
  readonly disabled?: boolean;
  readonly idPrefix: string;
}

export function DataChoicesCard<K extends string>({
  rows,
  usageDescription,
  extraRows,
  value,
  locks,
  onChange,
  activity,
  expanded,
  onExpandedChange,
  footnote,
  disabled = false,
  idPrefix,
}: DataChoicesCardProps<K>): JSX.Element {
  const headingId = useId();
  const bodyId = useId();
  const usageStatus = resolveDataChoicesGroupStatus(rows, value, locks);
  const activityStatus = activity
    ? resolveDataChoicesGroupStatus(DATA_CHOICES_ACTIVITY_ROWS, activity.value)
    : null;
  const rowsPrefix = `${idPrefix}-usage-data`;

  const usageGroupRow = (
    <SettingsRowsRow
      dataTestId={`${idPrefix}-group-usage`}
      label={DATA_CHOICES_COPY.usageLabel}
      description={usageDescription}
      htmlFor={`${idPrefix}-group-usage-switch`}
      control={
        <GroupSwitch
          id={`${idPrefix}-group-usage-switch`}
          label={DATA_CHOICES_COPY.usageLabel}
          status={usageStatus}
          dataTestId={`${idPrefix}-group-usage-toggle`}
          onToggle={(): void =>
            onChange(toggleDataChoicesGroup(rows, value, locks))
          }
        />
      }
    />
  );

  const activityGroupRow =
    activity && activityStatus ? (
      <SettingsRowsRow
        dataTestId={`${idPrefix}-group-activity`}
        label={DATA_CHOICES_COPY.activityLabel}
        description={
          expanded
            ? DATA_CHOICES_COPY.activityDetailHint
            : DATA_CHOICES_COPY.activityHint
        }
        htmlFor={`${idPrefix}-group-activity-switch`}
        control={
          <GroupSwitch
            id={`${idPrefix}-group-activity-switch`}
            label={DATA_CHOICES_COPY.activityLabel}
            status={activityStatus}
            dataTestId={`${idPrefix}-group-activity-toggle`}
            onToggle={(): void =>
              activity.onChange(
                toggleDataChoicesGroup(
                  DATA_CHOICES_ACTIVITY_ROWS,
                  activity.value,
                ),
              )
            }
          />
        }
      >
        {expanded ? null : (
          <div
            className="flex flex-wrap items-center gap-1.5"
            data-testid={`${idPrefix}-activity-features`}
          >
            {ONBOARDING_SYNC_FEATURE_IDS.map((id) => (
              <Badge key={id} muted={activityStatus.state === 'off'}>
                {dataSharingFeatureLabel(id)}
              </Badge>
            ))}
          </div>
        )}
      </SettingsRowsRow>
    ) : null;

  return (
    <section
      className="flex flex-col gap-2"
      aria-labelledby={headingId}
      data-testid={`${idPrefix}-data-choices`}
      data-expanded={expanded ? 'true' : 'false'}
    >
      <div className="flex items-center justify-between gap-3">
        <Heading level={2} variant="section" id={headingId}>
          {DATA_CHOICES_COPY.heading}
        </Heading>
        <Button
          aria-expanded={expanded}
          aria-controls={bodyId}
          data-testid={`${idPrefix}-customize`}
          onClick={(): void => onExpandedChange(!expanded)}
          variant="link"
          data-settings-control="link"
        >
          {expanded ? DATA_CHOICES_COPY.done : DATA_CHOICES_COPY.customize}
        </Button>
      </div>
      <div
        id={bodyId}
        className="flex flex-col gap-2"
        inert={disabled}
        aria-disabled={disabled || undefined}
      >
        {expanded ? (
          <>
            <SettingsRowsGroup ariaLabel={DATA_CHOICES_COPY.usageLabel}>
              {usageGroupRow}
              <UsageDataRows
                rows={extraRows ? [...rows, ...extraRows] : rows}
                value={value}
                locks={locks}
                ready={!disabled}
                idPrefix={rowsPrefix}
                testIdPrefix={rowsPrefix}
                onToggle={(key, checked): void =>
                  onChange({ ...value, [key]: checked })
                }
              />
            </SettingsRowsGroup>
            {activity && activityGroupRow ? (
              <SettingsRowsGroup ariaLabel={DATA_CHOICES_COPY.activityLabel}>
                {activityGroupRow}
                {DATA_SHARING_SCOPE_ORDER.map((scope) => {
                  const switchId = `${idPrefix}-activity-${scope}`;
                  const needsPrerequisite =
                    scope !== DATA_SHARING_PREREQUISITE_SCOPE &&
                    activity.value[scope] &&
                    !activity.value[DATA_SHARING_PREREQUISITE_SCOPE];
                  return (
                    <div
                      key={scope}
                      data-testid={`${idPrefix}-activity-row-${scope}`}
                    >
                      <SettingsRowsRow
                        label={DATA_SHARING_SCOPE_LABELS[scope]}
                        description={dataSharingScopeRowHint(scope)}
                        htmlFor={switchId}
                        control={
                          <ToggleSwitch
                            id={switchId}
                            checked={activity.value[scope]}
                            label={DATA_SHARING_SCOPE_LABELS[scope]}
                            disabled={disabled}
                            dataTestId={`${idPrefix}-activity-toggle-${scope}`}
                            onChange={(checked): void =>
                              activity.onChange({
                                ...activity.value,
                                [scope]: checked,
                              })
                            }
                          />
                        }
                      >
                        {needsPrerequisite ? (
                          <div
                            className="text-xs text-pretty fg-secondary"
                            data-testid={`${idPrefix}-activity-note-${scope}`}
                          >
                            {dataSharingDependencyNote(scope)}
                          </div>
                        ) : null}
                      </SettingsRowsRow>
                    </div>
                  );
                })}
              </SettingsRowsGroup>
            ) : null}
          </>
        ) : (
          <SettingsRowsGroup>
            {usageGroupRow}
            {activityGroupRow}
          </SettingsRowsGroup>
        )}
      </div>
      {footnote ? (
        <div className="text-xs text-pretty fg-secondary">{footnote}</div>
      ) : null}
    </section>
  );
}
