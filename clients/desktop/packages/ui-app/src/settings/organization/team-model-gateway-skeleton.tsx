'use client';

import type { JSX } from 'react';
import { Skeleton } from '@canopy/ui-shared/components';
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_CARD_GROUP_CLASS,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import { SettingsCardHeader } from './settings-card-header';
import {
  EMPTY_MODEL_GATEWAY,
  ModelGatewayPanels,
} from './team-model-gateway-panels';

export const MODEL_GATEWAY_TITLE = 'AI gateway';
export const MODEL_GATEWAY_SUBTITLE =
  'Specify a custom AI gateway available to your members';

const noop = (): void => undefined;

export function ModelGatewaySkeleton(): JSX.Element {
  return (
    <Skeleton
      loading
      label="Loading AI gateway"
      testId="settings-skeleton-form"
      className="w-full"
    >
      <ModelGatewayPanels
        gateway={EMPTY_MODEL_GATEWAY}
        baseUrlDraft=""
        baseUrlChanged={false}
        saving={false}
        canAddModel
        addOpen={false}
        onEnabledChange={noop}
        onEnforcedChange={noop}
        onPromptCacheChange={noop}
        onBaseUrlDraftChange={noop}
        onBaseUrlSave={noop}
        onAddOpen={noop}
      />
    </Skeleton>
  );
}

export function ModelGatewayCardSkeleton(): JSX.Element {
  return (
    <section className={SETTINGS_CARD_CLASS}>
      <SettingsCardHeader
        title={MODEL_GATEWAY_TITLE}
        subtitle={MODEL_GATEWAY_SUBTITLE}
      />
      <div className={SETTINGS_CARD_GROUP_CLASS}>
        <div className="flex flex-col gap-4">
          <ModelGatewaySkeleton />
        </div>
      </div>
    </section>
  );
}
