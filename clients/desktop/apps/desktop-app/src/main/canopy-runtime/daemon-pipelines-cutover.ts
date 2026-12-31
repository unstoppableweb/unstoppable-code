/**
 * Lane 7 PR 7.6 (CAN-9913, CAN-9910): registers the pipelines domain in the
 * Lane 7 seam. The gate is DAEMON_PIPELINE_PLATFORMS — the same map
 * `daemon-pipeline-route.ts` uses inline. Importing this module activates the
 * registration as a side-effect without pulling `daemon-pipeline-route.ts` (and
 * `@canopy/execution-engine`) into `desktop-runtime.ts`'s static boot graph.
 *
 * Keep this file's scope narrow: selection gate + lazy gateway loader only.
 */

import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { DAEMON_PIPELINE_PLATFORMS } from '@canopy/desktop-shared/node/pipelines/daemon-launch';
import type { PipelineDaemonRoute } from '../pipelines/daemon-pipeline-route';
import {
  DAEMON_DOMAIN_IDS,
  registerDaemonDomainCutover,
} from './electron-daemon-runtime-client';

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

const lazyPipelineDaemonRoute: PipelineDaemonRoute = {
  load: async () =>
    (
      await import('../pipelines/daemon-pipeline-route')
    ).createPipelineDaemonRoute(),
};

/**
 * Returns the lazy pipeline daemon route handle when this platform routes
 * workflows through the daemon, or `null` on ineligible platforms.
 */
function pipelinesDomainFactory(): PipelineDaemonRoute | null {
  const platform = hostPlatform();
  if (platform === null || DAEMON_PIPELINE_PLATFORMS[platform] !== true)
    return null;
  return lazyPipelineDaemonRoute;
}

registerDaemonDomainCutover<PipelineDaemonRoute>(
  DAEMON_DOMAIN_IDS.pipelines,
  pipelinesDomainFactory,
);
