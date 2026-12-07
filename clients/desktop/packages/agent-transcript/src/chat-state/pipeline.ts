import type { InstalledItemRef } from '@canopy/protocol/installed-items';
import type { PipelinePackageResource } from '@canopy/protocol/pipelines';

export interface PipelinePackageCapabilityOverlay {
  packageDigest: string;
  resources: Array<{
    installedItemRef?: InstalledItemRef;
    virtualSourceId: string;
    resourceId: string;
    provider: 'claude' | 'codex';
    rootPath: string;
    kind: PipelinePackageResource['kind'];
    displayName: string;
    invocationKeys: string[];
  }>;
}
