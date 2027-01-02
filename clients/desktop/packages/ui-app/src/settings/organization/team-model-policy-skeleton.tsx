'use client';

import type { JSX } from 'react';
import {
  SettingsRowsRow,
  Skeleton,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_CARD_GROUP_CLASS,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import { SettingsCardHeader } from './settings-card-header';

export const MODEL_POLICY_TITLE = 'Model access';
export const MODEL_POLICY_SUBTITLE =
  'Choose which AI models your members may use.';
export const MODEL_POLICY_ENFORCE_LABEL = 'Enforce member model access policy';
export const MODEL_POLICY_ENFORCE_DESCRIPTION =
  'Members can only use the models you choose from an enabled policy.';

const noop = (): void => undefined;

export function ModelPolicySkeleton(): JSX.Element {
  return (
    <Skeleton
      loading
      label="Loading model policy"
      testId="settings-skeleton-form"
      className="w-full"
    >
      <SettingsRowsRow
        label={MODEL_POLICY_ENFORCE_LABEL}
        description={MODEL_POLICY_ENFORCE_DESCRIPTION}
        control={
          <ToggleSwitch
            label={MODEL_POLICY_ENFORCE_LABEL}
            checked={false}
            onChange={noop}
          />
        }
      />
    </Skeleton>
  );
}

export function ModelPolicyCardSkeleton(): JSX.Element {
  return (
    <section className={SETTINGS_CARD_CLASS}>
      <SettingsCardHeader
        title={MODEL_POLICY_TITLE}
        subtitle={MODEL_POLICY_SUBTITLE}
      />
      <div className={`${SETTINGS_CARD_GROUP_CLASS} flex flex-col gap-4`}>
        <ModelPolicySkeleton />
      </div>
    </section>
  );
}
