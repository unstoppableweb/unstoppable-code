'use client';

import type { JSX } from 'react';
import { PluginsSettingsSection } from './PluginsSettingsSection';

export function PluginsPage(): JSX.Element {
  return (
    <div className="flex flex-col gap-6" data-testid="account-plugins-page">
      <PluginsSettingsSection />
    </div>
  );
}
