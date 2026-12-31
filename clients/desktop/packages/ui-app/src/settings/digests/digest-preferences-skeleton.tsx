'use client';

import type { JSX, ReactNode } from 'react';
import {
  Divider,
  SettingsSelect,
  Skeleton,
} from '@canopy/ui-shared/components';
import {
  DIGEST_WEEKDAY_LABELS,
  digestOrdinalDay,
} from '@canopy/protocol/digests';
import {
  SETTINGS_CARD_ROW_CLASS,
  SettingsCard,
  SettingsCardSwitch,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import {
  DEFAULT_DIGEST_PREFERENCES,
  DIGEST_CADENCES,
  type DigestPreferencesValue,
} from './digest-format';

const WEEKLY_ANCHOR_OPTIONS = [1, 2, 3, 4, 5, 6, 7].map((day) => ({
  value: String(day),
  label: DIGEST_WEEKDAY_LABELS[day - 1],
}));
const MONTHLY_ANCHOR_OPTIONS = Array.from({ length: 31 }, (_, index) => ({
  value: String(index + 1),
  label: digestOrdinalDay(index + 1),
}));

export type DigestCadenceField = 'daily' | 'weekly' | 'monthly';
export type DigestAnchorField = 'weeklyAnchorDay' | 'monthlyAnchorDay';

export interface DigestCadenceListProps {
  readonly preferences: DigestPreferencesValue;
  readonly resolved: boolean;
  readonly saving: boolean;
  readonly testIdPrefix: string;
  readonly onToggle: (field: DigestCadenceField) => void;
  readonly onAnchorChange: (field: DigestAnchorField, value: string) => void;
}

export function DigestCadenceList({
  preferences,
  resolved,
  saving,
  testIdPrefix,
  onToggle,
  onAnchorChange,
}: DigestCadenceListProps): JSX.Element {
  return (
    <ul className="flex flex-col">
      {DIGEST_CADENCES.map((cadence) => {
        const anchorField: DigestAnchorField | null =
          cadence.field === 'weekly'
            ? 'weeklyAnchorDay'
            : cadence.field === 'monthly'
              ? 'monthlyAnchorDay'
              : null;
        return (
          <li key={cadence.key} className={SETTINGS_CARD_ROW_CLASS}>
            <div className="min-w-0 flex flex-col gap-2">
              <div>
                <p className="text-s font-medium fg-primary">{cadence.label}</p>
                <p className="text-xs fg-secondary">
                  {cadence.describe(preferences)}
                </p>
              </div>
              {anchorField && (
                <div className="flex items-center gap-2 text-xs fg-secondary">
                  <span aria-hidden="true">
                    {anchorField === 'weeklyAnchorDay'
                      ? 'Send on'
                      : 'Send on day'}
                  </span>
                  <SettingsSelect
                    value={String(preferences[anchorField])}
                    disabled={saving || !resolved}
                    aria-label={`${cadence.label} digest anchor`}
                    data-testid={`${testIdPrefix}-digest-anchor-${cadence.field}`}
                    onValueChange={(value) =>
                      onAnchorChange(anchorField, value)
                    }
                    options={
                      anchorField === 'weeklyAnchorDay'
                        ? WEEKLY_ANCHOR_OPTIONS
                        : MONTHLY_ANCHOR_OPTIONS
                    }
                  />
                </div>
              )}
            </div>
            <SettingsCardSwitch
              checked={preferences[cadence.field] && resolved}
              busy={!resolved}
              label={`${cadence.label} digest`}
              disabled={saving || !resolved}
              dataTestId={`${testIdPrefix}-digest-toggle-${cadence.field}`}
              onChange={() => onToggle(cadence.field)}
            />
          </li>
        );
      })}
    </ul>
  );
}

export function DigestPreferencesFooter({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <div>
      <Divider />
      <div className="py-3">{children}</div>
    </div>
  );
}

const noop = (): void => undefined;

export interface DigestPreferencesCardSkeletonProps {
  readonly title: string;
  readonly description: string;
  readonly testIdPrefix: string;
  readonly footer?: ReactNode;
}

export function DigestPreferencesCardSkeleton({
  title,
  description,
  testIdPrefix,
  footer,
}: DigestPreferencesCardSkeletonProps): JSX.Element {
  return (
    <SettingsCard title={title} subtitle={description}>
      <Skeleton
        loading
        label="Loading digest settings"
        testId="settings-skeleton-form"
        className="w-full"
      >
        <DigestCadenceList
          preferences={DEFAULT_DIGEST_PREFERENCES}
          resolved={false}
          saving={false}
          testIdPrefix={testIdPrefix}
          onToggle={noop}
          onAnchorChange={noop}
        />
        {footer ? (
          <DigestPreferencesFooter>{footer}</DigestPreferencesFooter>
        ) : null}
      </Skeleton>
    </SettingsCard>
  );
}
