import type { CanopyCapabilities } from '@canopy/app-core';
import {
  capabilityLimitForChannels,
  intersectCanopyCapabilities,
  type CapabilityLimit,
} from '@canopy/ipc-canopy-client';
import { WEB_CAPABILITIES } from '@/lib/canopy-client/web-capabilities';

export function effectiveDirectCapabilities(input: {
  readonly base?: CanopyCapabilities;
  readonly hostSupported?: CapabilityLimit;
  readonly authorizedChannels: ReadonlySet<string>;
}): CanopyCapabilities {
  return intersectCanopyCapabilities(
    input.base ?? WEB_CAPABILITIES,
    input.hostSupported ?? {},
    capabilityLimitForChannels(input.authorizedChannels),
  );
}
