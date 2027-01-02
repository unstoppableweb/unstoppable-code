'use client';

import type { JSX, ReactNode } from 'react';
import { Heading } from '@canopy/ui-shared/components';
import {
  SETTINGS_CARD_ROW_CLASS,
  SETTINGS_CARD_SUBTITLE_CLASS,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import { Github } from '@canopy/ui-shared/icons/AppIcons';

export function GitHubCardHeader(): JSX.Element {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <Heading level={2} variant="section">
        GitHub
      </Heading>
      <p className={SETTINGS_CARD_SUBTITLE_CLASS}>
        Pulls merge state and diff stats for the timeline straight from GitHub.
      </p>
    </div>
  );
}

export function GitHubAppRow({
  brandName,
  status,
  statusTestId,
  action,
}: {
  readonly brandName: string;
  readonly status: string;
  readonly statusTestId?: string;
  readonly action: ReactNode;
}): JSX.Element {
  return (
    <div className={SETTINGS_CARD_ROW_CLASS}>
      <div className="flex min-w-0 items-center gap-3">
        <Github size={16} className="shrink-0 fg-secondary" />
        <div className="min-w-0">
          <div className="text-s font-medium fg-primary">
            {brandName} GitHub App
          </div>
          <p
            className="text-xs text-pretty fg-secondary"
            data-testid={statusTestId}
          >
            {status}
          </p>
        </div>
      </div>
      {action}
    </div>
  );
}
