import type { LinearStatus } from '@canopy/desktop-shared/types';

export type ProviderConnectionState =
  | 'checking'
  | 'connected'
  | 'not-connected'
  | 'needs-attention';

export const PROVIDER_CONNECTION_STATE_LABELS: Record<
  ProviderConnectionState,
  string
> = {
  checking: 'Checking',
  connected: 'Connected',
  'not-connected': 'Not connected',
  'needs-attention': 'Needs attention',
};

export function linearConnectionState(availability: {
  status: LinearStatus | null;
  available: boolean;
  tokenLoaded: boolean;
  tokenPresent: boolean;
}): ProviderConnectionState {
  if (availability.available) {
    return 'connected';
  }
  if (!availability.tokenLoaded) {
    return 'checking';
  }
  if (!availability.tokenPresent) {
    return 'not-connected';
  }
  if (availability.status === null) {
    return 'checking';
  }
  if (availability.status.error !== null) {
    return 'needs-attention';
  }
  return 'not-connected';
}
