import type { ProviderKeyStatus } from '@canopy/protocol/canopy-core';
import type { PersonalAiGatewayConfig } from '@canopy/protocol/model-gateway';

/**
 * What the `/chat` first-visit "Connect your subscriptions" card shows, resolved
 * on the server. `keys` is set when the provider-keys flag is on, `gateway`
 * when the cloud AI gateway flag is on; the card shows only with one of them.
 */
export interface ConnectProvidersOnboarding {
  readonly keys: readonly ProviderKeyStatus[] | null;
  readonly gateway: {
    /** The Personal organization a gateway saves under. */
    readonly organizationId: string;
    readonly config: PersonalAiGatewayConfig | null;
  } | null;
}
