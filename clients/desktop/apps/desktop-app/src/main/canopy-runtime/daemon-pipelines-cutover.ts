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
