'use client';

import type { JSX } from 'react';
import { McpSettingsSection } from './McpSettingsSection';

export function McpPage(): JSX.Element {
  return (
    <div className="flex flex-col gap-6" data-testid="account-mcp-page">
      <McpSettingsSection />
    </div>
  );
}
