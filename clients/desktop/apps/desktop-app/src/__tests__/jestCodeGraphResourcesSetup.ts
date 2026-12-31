import type * as ConfigPaths from '@canopy/execution-engine/pipelines/config-paths';
import { installCodeGraphResourcesDirResolver } from '@canopy/code-graph/resources';

installCodeGraphResourcesDirResolver(() =>
  jest
    .requireActual<typeof ConfigPaths>(
      '@canopy/execution-engine/pipelines/config-paths',
    )
    .getBundledCodeGraphDir(),
);
