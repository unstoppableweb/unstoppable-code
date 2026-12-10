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

/**
 * The AI gateway card's loading state (Policies, without AI gateway setup),
 * light so the organization Settings route skeleton can draw it before the
 * page's sections load.
 */

export const MODEL_GATEWAY_TITLE = 'AI gateway';
export const MODEL_GATEWAY_SUBTITLE =
  'Specify a custom AI gateway available to your members';

const noop = (): void => undefined;

/**
 * The card body while the gateway loads: the loaded panels for a gateway not
 * set up yet, the usual case, inside `Skeleton`. A gateway with models lists
 * them below once loaded.
 */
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

/** The whole card before the page loads. */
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
