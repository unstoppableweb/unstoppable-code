'use client';

import { useId, type JSX } from 'react';
import {
  CLOUD_DELEGATION_MAX_CONCURRENT,
  CLOUD_DELEGATION_MAX_DEPTH,
  type AccountDelegationSettings,
} from '@canopy/protocol/settings/account-delegation';
import {
  ErrorBanner,
  SettingsSelect,
  type SettingsSelectOption,
} from '@canopy/ui-shared/components';
import {
  SETTINGS_CARD_ROW_CLASS,
  SettingsCard,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import type { SettingsFailure } from '../errors';

// The Delegation section's card, apart from the page so its loading skeleton
// can draw it without loading the page.

const ROW_LABEL_CLASS = 'text-s font-medium fg-primary';
const ROW_DESCRIPTION_CLASS = 'text-s text-pretty fg-secondary';

const CONCURRENCY_OPTIONS: readonly SettingsSelectOption[] = Array.from(
  { length: CLOUD_DELEGATION_MAX_CONCURRENT },
  (_, index) => ({ value: String(index + 1), label: String(index + 1) }),
);

const DEPTH_OPTIONS: readonly SettingsSelectOption[] = Array.from(
  { length: CLOUD_DELEGATION_MAX_DEPTH },
  (_, index) => ({
    value: String(index + 1),
    label: index === 0 ? '1 (no, only the main agent)' : String(index + 1),
  }),
);

export type DelegationField = 'maxDepth' | 'maxConcurrent';

/** The Helper agents card: the two limits and their pickers. */
export function DelegationCard({
  value,
  onChange,
  error,
  saving,
}: {
  readonly value: AccountDelegationSettings;
  readonly onChange: (field: DelegationField, value: number) => void;
  readonly error: SettingsFailure | null;
  /** The field whose save is running; both pickers wait for it. */
  readonly saving: DelegationField | null;
}): JSX.Element {
  const concurrencyLabelId = useId();
  const depthLabelId = useId();
  return (
    <SettingsCard
      title="Helper agents"
      // Plain words for delegation: what a helper is, why there are limits,
      // and when a change takes effect.
      subtitle="In a cloud chat, the agent can split a big task and hand parts to helper agents that work alongside it. These limits keep that in check. Changes apply the next time a helper starts. Chats that run on your computer have their own setting in the desktop app."
      testId="account-delegation-cloud-chats"
    >
      {error !== null && (
        <ErrorBanner
          errorSource="delegation-card"
          className=""
          error={error.copy}
          details={error.details}
        />
      )}
      <div
        className={SETTINGS_CARD_ROW_CLASS}
        data-testid="settings-delegation-concurrency-row"
      >
        <div className="min-w-0">
          <p id={concurrencyLabelId} className={ROW_LABEL_CLASS}>
            Helpers at once
          </p>
          <p className={ROW_DESCRIPTION_CLASS}>
            How many helpers can work at the same time in one chat. Any extra
            wait their turn.
          </p>
        </div>
        <SettingsSelect
          options={CONCURRENCY_OPTIONS}
          value={String(value.maxConcurrent)}
          onValueChange={(next) =>
            onChange('maxConcurrent', Number.parseInt(next, 10))
          }
          aria-labelledby={concurrencyLabelId}
          disabled={saving !== null}
          busy={saving === 'maxConcurrent'}
          data-testid="settings-delegation-concurrency"
        />
      </div>
      <div
        className={SETTINGS_CARD_ROW_CLASS}
        data-testid="settings-delegation-depth-row"
      >
        <div className="min-w-0">
          <p id={depthLabelId} className={ROW_LABEL_CLASS}>
            Helpers can hire helpers
          </p>
          <p className={ROW_DESCRIPTION_CLASS}>
            Whether helpers can hand work to helpers of their own, and how many
            layers deep that can go.
          </p>
        </div>
        <SettingsSelect
          options={DEPTH_OPTIONS}
          value={String(value.maxDepth)}
          onValueChange={(next) =>
            onChange('maxDepth', Number.parseInt(next, 10))
          }
          aria-labelledby={depthLabelId}
          disabled={saving !== null}
          busy={saving === 'maxDepth'}
          data-testid="settings-delegation-depth"
        />
      </div>
    </SettingsCard>
  );
}
