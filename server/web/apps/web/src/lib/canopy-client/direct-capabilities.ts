/**
 * Capabilities of a direct Remote Control client (CAN-5985). Kept apart from
 * `web-capabilities.ts`, which every signed-in page loads: narrowing by a
 * channel allowlist reads the portable adapter's operation manifest, which
 * only the direct browser child and the hosted tool client need.
 */
import type { CanopyCapabilities } from '@canopy/app-core';
import {
  capabilityLimitForChannels,
  intersectCanopyCapabilities,
  type CapabilityLimit,
} from '@canopy/ipc-canopy-client';
import { WEB_CAPABILITIES } from '@/lib/canopy-client/web-capabilities';

/**
 * What a direct Remote Control client may report: the web baseline (or a
 * paired-desktop variant) narrowed by what the controlled host supports and
 * by the controller's channel allowlist. Each input can only lower a
 * capability; see `intersectCanopyCapabilities`.
 */
export function effectiveDirectCapabilities(input: {
  readonly base?: CanopyCapabilities;
  /** Features the controlled host advertised; omitted fields do not limit. */
  readonly hostSupported?: CapabilityLimit;
  /** The controller's channel allowlist. */
  readonly authorizedChannels: ReadonlySet<string>;
}): CanopyCapabilities {
  return intersectCanopyCapabilities(
    input.base ?? WEB_CAPABILITIES,
    input.hostSupported ?? {},
    capabilityLimitForChannels(input.authorizedChannels),
  );
}
