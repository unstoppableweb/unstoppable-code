'use client';

import type { JSX, ReactNode } from 'react';
import { Heading } from '@canopy/ui-shared/components';
import { SETTINGS_CARD_SUBTITLE_CLASS } from '@canopy/ui-shared/components/settings/SettingsCard';

/**
 * A settings card's heading and subtitle with an optional status at the trailing
 * edge. The loaded card and its route skeleton both draw it, so they stand
 * the same height.
 */
export function SettingsCardHeader({
  title,
  subtitle,
  trailing,
}: {
  readonly title: string;
  readonly subtitle: string;
  readonly trailing?: ReactNode;
}): JSX.Element {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <Heading level={2} variant="section">
          {title}
        </Heading>
        <p className={SETTINGS_CARD_SUBTITLE_CLASS}>{subtitle}</p>
      </div>
      {trailing}
    </div>
  );
}
