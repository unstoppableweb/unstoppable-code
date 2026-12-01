'use client';

import type { JSX } from 'react';
import type { RemoteControlPipelineDefinitionViewModel } from '@canopy/protocol/remote-control/shell';
import { PipelineReadDetail } from '@canopy/ui-app';

/**
 * Client boundary for the shared `PipelineReadDetail` core: a server
 * component must not import the hook-bearing ui-app barrel directly.
 */
export function PipelineReadDetailView({
  definition,
}: {
  definition: RemoteControlPipelineDefinitionViewModel;
}): JSX.Element {
  return <PipelineReadDetail definition={definition} />;
}
