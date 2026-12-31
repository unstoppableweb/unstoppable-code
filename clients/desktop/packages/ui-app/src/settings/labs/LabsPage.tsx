'use client';

import type { JSX } from 'react';
import { AccountLabsSection } from './account-labs-section';
import { LabsSettingsSection } from './LabsSettingsSection';
import { useLabsSettingsPort } from './labs-settings-port';

export function LabsPage(): JSX.Element {
  const hostPort = useLabsSettingsPort();
  return (
    <div className="flex flex-col gap-6" data-testid="account-labs-page">
      {hostPort === null ? <AccountLabsSection /> : <LabsSettingsSection />}
    </div>
  );
}
