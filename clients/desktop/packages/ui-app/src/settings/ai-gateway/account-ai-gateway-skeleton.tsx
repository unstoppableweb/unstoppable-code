'use client';

import type { JSX } from 'react';
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_CARD_GROUP_CLASS,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import { Skeleton } from '@canopy/ui-shared/components';
import { joinClassNames } from '../organization/settings/join-class-names';
import { AiGatewayPresetPicker } from './AiGatewayPresetPicker';

const noop = (): void => undefined;

/**
 * `/account/ai-gateway` before its page data arrives. Whether a gateway is
 * set up isn't known yet, and most accounts have none, so this is the setup
 * card's first step: the list of gateways to choose from, in the editor's
 * box (`AiGatewayEditor` unconfigured, `AiGatewaySetup` choosing). A
 * configured gateway replaces it with its own cards.
 */
export function accountAiGatewayLoadingBody(): JSX.Element {
  return (
    <Skeleton loading label="Loading AI gateway">
      <section className={SETTINGS_CARD_CLASS}>
        <div className={joinClassNames(SETTINGS_CARD_GROUP_CLASS, 'px-4')}>
          <div className="flex flex-col gap-3">
            <AiGatewayPresetPicker
              layout="page"
              onChoose={noop}
              onCustom={noop}
            />
          </div>
        </div>
      </section>
    </Skeleton>
  );
}
