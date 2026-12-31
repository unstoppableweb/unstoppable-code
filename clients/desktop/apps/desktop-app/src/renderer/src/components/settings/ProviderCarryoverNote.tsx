import type { JSX } from 'react';
import type { ProviderCarryoverProvider } from '@canopy/desktop-shared/types';
import { ReadyStatusLine } from '@canopy/ui-shared/components/ReadyStatusLine';
import { useProviderCarryover } from '@/hooks/useProviderCarryover';
import {
  providerCarryoverAttention,
  providerCarryoverLine,
} from '@/lib/providerCarryoverCopy';

interface ProviderCarryoverNoteProps {
  provider: ProviderCarryoverProvider;
  enabled: boolean;
  refreshKey?: number;
}

export function ProviderCarryoverNote({
  provider,
  enabled,
  refreshKey,
}: ProviderCarryoverNoteProps): JSX.Element | null {
  const summary = useProviderCarryover(provider, enabled, refreshKey);
  if (!summary) return null;
  const attention = providerCarryoverAttention(summary);
  return (
    <span
      data-testid={`provider-carryover-${provider}`}
      className="block text-xs fg-secondary"
    >
      <ReadyStatusLine>{providerCarryoverLine(summary)}</ReadyStatusLine>
      {attention && (
        <span
          data-testid={`provider-carryover-${provider}-attention`}
          className="block fg-warning"
        >
          {attention}
        </span>
      )}
    </span>
  );
}
