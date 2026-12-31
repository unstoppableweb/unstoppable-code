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
