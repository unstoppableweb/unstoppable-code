'use client';

import { ControlButton } from '@canopy/ui-shared/components';

import type { JSX } from 'react';
import Image from 'next/image';
import {
  MARKETING_IMAGES_UNOPTIMIZED,
  MARKETING_INTEGRATION_ASSETS,
} from '@/content/marketing-assets';
import styles from './unstoppable-code-landing.module.css';

export {
  WORK_PLUGIN_PROMPTS,
  type MarketingComposerPrompt,
} from './marketing-composer-data';
import type { MarketingComposerPrompt } from './marketing-composer-data';

const INTEGRATION_ASSETS = {
  drive: {
    src: MARKETING_INTEGRATION_ASSETS.drive,
    width: 28,
    height: 28,
  },
  gmail: { src: MARKETING_INTEGRATION_ASSETS.gmail, width: 28, height: 28 },
  linear: {
    src: MARKETING_INTEGRATION_ASSETS.linear,
    width: 28,
    height: 28,
  },
  notion: {
    src: MARKETING_INTEGRATION_ASSETS.notion,
    width: 62,
    height: 28,
  },
} as const;

/** Same prompt tiles for the live /work composer and product-page handoff. */
export function MarketingComposerPrompts({
  prompts,
  onSelect,
  disabled = false,
}: {
  prompts: readonly MarketingComposerPrompt[];
  onSelect: (prompt: string) => void;
  disabled?: boolean;
}): JSX.Element {
  return (
    <div
      className={styles.workUseCases}
      data-testid="marketing-composer-prompts"
    >
      {prompts.map(({ title, placeholder, Icon, integration }) => (
        <ControlButton
          presentation="marketing-prompt"
          disabled={disabled}
          key={title}
          onClick={() => onSelect(placeholder)}
          type="button"
        >
          {integration ? (
            <Image
              alt=""
              {...INTEGRATION_ASSETS[integration]}
              unoptimized={MARKETING_IMAGES_UNOPTIMIZED}
            />
          ) : Icon ? (
            <Icon aria-hidden size={24} />
          ) : null}
          <strong>{title}</strong>
        </ControlButton>
      ))}
    </div>
  );
}
