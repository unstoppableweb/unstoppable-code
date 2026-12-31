import type { PipelineReadPort } from '@canopy/desktop-shared/lib/automation-share/port';

export function rendererPipelineReadPort(): PipelineReadPort {
  return { pipelines: window.pipelines, api: window.api };
}
