import { installCodeGraphResourcesDirResolver } from '@canopy/code-graph/resources';
import { getBundledCodeGraphDir } from '@canopy/execution-engine/pipelines/config-paths';

export function installDesktopCodeGraphResources(): void {
  installCodeGraphResourcesDirResolver(getBundledCodeGraphDir);
}
