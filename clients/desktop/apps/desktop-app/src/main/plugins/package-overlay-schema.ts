import type { PipelinePackageCapabilityOverlay } from '@canopy/execution-engine/types/pipeline';
import { InstalledItemRefSchema } from '@canopy/protocol/installed-items';
import { z } from 'zod';

export const PipelinePackageCapabilityOverlaySchema: z.ZodType<PipelinePackageCapabilityOverlay> =
  z.object({
    packageDigest: z.string(),
    resources: z.array(
      z.object({
        installedItemRef: InstalledItemRefSchema.optional(),
        virtualSourceId: z.string(),
        resourceId: z.string(),
        provider: z.enum(['claude', 'codex']),
        rootPath: z.string().min(1),
        kind: z.enum([
          'standalone_skill',
          'plugin_skill',
          'plugin_command',
          'plugin_agent',
          'pipeline_action',
          'child_pipeline',
          'automation_pipeline',
          'file_asset',
          'pipeline_definition',
        ]),
        displayName: z.string(),
        invocationKeys: z.array(z.string()),
      }),
    ),
  });
