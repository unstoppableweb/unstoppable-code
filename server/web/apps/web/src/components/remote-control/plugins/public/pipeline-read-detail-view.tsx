'use client';

import type { JSX } from 'react';
import type { RemoteControlPipelineDefinitionViewModel } from '@canopy/protocol/remote-control/shell';
import { PipelineReadDetail } from '@canopy/ui-app';

export function PipelineReadDetailView({
  definition,
}: {
  definition: RemoteControlPipelineDefinitionViewModel;
}): JSX.Element {
  return <PipelineReadDetail definition={definition} />;
}
