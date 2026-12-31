import type { JSX, ReactNode } from 'react';
import { ToggleSwitch } from '../primitives/ToggleSwitch';
import { SettingsMarkLabel } from './settings/SettingsMarkLabel';
import { SettingsRowsRow, SettingsRowsSubRow } from './settings/SettingsRows';
import { SettingsLockedLabel } from './SettingsLockedLabel';

export interface UsageDataRow<K extends string> {
  readonly key: K;
  readonly label: string;
  readonly description: string;
  readonly children?: readonly UsageDataRow<K>[];
}

export type UsageDataRowLocks<K extends string> = Partial<
  Readonly<Record<K, string | null>>
>;

export interface UsageDataRowsProps<K extends string> {
  readonly rows: readonly UsageDataRow<K>[];
  readonly value: Readonly<Record<K, boolean>> | null;
  readonly locks?: UsageDataRowLocks<K>;
  readonly marks?: Partial<Readonly<Record<K, ReactNode>>>;
  readonly ready?: boolean;
  readonly onToggle: (key: K, checked: boolean) => void;
  readonly idPrefix: string;
  readonly testIdPrefix: string;
}

export function UsageDataRows<K extends string>({
  rows,
  value,
  locks,
  marks,
  ready = true,
  onToggle,
  idPrefix,
  testIdPrefix,
}: UsageDataRowsProps<K>): JSX.Element {
  const lockFor = (key: K): string | null => locks?.[key] ?? null;

  function renderToggle(
    row: UsageDataRow<K>,
    dependsOnOff: boolean,
  ): JSX.Element {
    const lock = lockFor(row.key);
    return (
      <ToggleSwitch
        id={`${idPrefix}-${row.key}`}
        checked={lock ? false : (value?.[row.key] ?? true)}
        label={row.label}
        disabled={!ready || lock !== null || dependsOnOff}
        dataTestId={`${testIdPrefix}-toggle-${row.key}`}
        onChange={(checked): void => onToggle(row.key, checked)}
      />
    );
  }

  function rowText(row: UsageDataRow<K>): {
    readonly label: JSX.Element;
    readonly description?: string;
  } {
    const label = (
      <SettingsLockedLabel
        label={row.label}
        reason={lockFor(row.key)}
        dataTestId={`${testIdPrefix}-lock-badge-${row.key}`}
      />
    );
    const mark = marks?.[row.key];
    return mark
      ? {
          label: (
            <SettingsMarkLabel
              mark={mark}
              title={label}
              subtitle={row.description}
            />
          ),
        }
      : { label, description: row.description };
  }

  return (
    <>
      {rows.map((row) => {
        const lock = lockFor(row.key);
        const parentOff = lock !== null || value?.[row.key] === false;
        return (
          <div
            key={row.key}
            data-testid={`${testIdPrefix}-row-${row.key}`}
            data-locked={lock ? 'true' : undefined}
          >
            <SettingsRowsRow
              {...rowText(row)}
              htmlFor={`${idPrefix}-${row.key}`}
              control={renderToggle(row, false)}
            >
              {row.children?.map((child) => (
                <div
                  key={child.key}
                  data-testid={`${testIdPrefix}-row-${child.key}`}
                  data-locked={lockFor(child.key) ? 'true' : undefined}
                >
                  <SettingsRowsSubRow
                    {...rowText(child)}
                    htmlFor={`${idPrefix}-${child.key}`}
                    control={renderToggle(child, parentOff)}
                  />
                </div>
              ))}
            </SettingsRowsRow>
          </div>
        );
      })}
    </>
  );
}

export type UsageDataRowKey =
  | 'productAnalytics'
  | 'sessionReplay'
  | 'errorReports'
  | 'activeUseSignal'
  | 'featureFlagIdentity'
  | 'skillSafetyCheck';

const PRODUCT_ANALYTICS_ROW = {
  key: 'productAnalytics',
  label: 'Usage analytics',
  description: 'Which features you use and how the app performs',
  children: [
    {
      key: 'sessionReplay',
      label: 'Session recordings',
      description:
        'Replays of how you move through the app, with your content hidden',
    },
  ],
} as const satisfies UsageDataRow<UsageDataRowKey>;

const ERROR_REPORTS_ROW = {
  key: 'errorReports',
  label: 'Error reports',
  description: 'Details of crashes and errors so they can be fixed',
} as const satisfies UsageDataRow<UsageDataRowKey>;

const ACTIVE_USE_SIGNAL_ROW = {
  key: 'activeUseSignal',
  label: 'Active use count',
  description: 'A count of the messages you send, never their content',
} as const satisfies UsageDataRow<UsageDataRowKey>;

const FEATURE_FLAG_IDENTITY_ROW = {
  key: 'featureFlagIdentity',
  label: 'Personalized feature rollouts',
  description:
    'Use your account to decide which new features you get. When off, only your app version and organizations are used',
} as const satisfies UsageDataRow<UsageDataRowKey>;

export const SKILL_SAFETY_CHECK_ROW = {
  key: 'skillSafetyCheck',
  label: 'Skill safety check',
  description:
    'Look up installed skills with a safety service to show their risk',
} as const satisfies UsageDataRow<UsageDataRowKey>;

export const USAGE_DATA_GROUP_ROWS: readonly UsageDataRow<UsageDataRowKey>[] = [
  PRODUCT_ANALYTICS_ROW,
  ERROR_REPORTS_ROW,
  ACTIVE_USE_SIGNAL_ROW,
  FEATURE_FLAG_IDENTITY_ROW,
];

export const USAGE_DATA_ROWS: readonly UsageDataRow<UsageDataRowKey>[] = [
  ...USAGE_DATA_GROUP_ROWS,
  SKILL_SAFETY_CHECK_ROW,
];
