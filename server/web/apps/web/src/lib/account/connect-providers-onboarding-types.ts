import type { ProviderKeyStatus } from '@canopy/protocol/canopy-core';
import type { PersonalAiGatewayConfig } from '@canopy/protocol/model-gateway';

export interface ConnectProvidersOnboarding {
  readonly keys: readonly ProviderKeyStatus[] | null;
  readonly gateway: {
    readonly organizationId: string;
    readonly config: PersonalAiGatewayConfig | null;
  } | null;
}
