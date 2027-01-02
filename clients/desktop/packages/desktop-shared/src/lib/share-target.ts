import type { PipelineRepairShareTarget } from '@canopy/protocol/capability-package-repair';
import type { InvocableInventoryEnableRef } from '@canopy/execution-engine/types/invocable-inventory';
import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';

export type SkillShareTarget =
  | { kind: 'skill'; sourceId: string; name: string }
  | { kind: 'plugin'; marketplaceId: string; pluginName: string };

export interface ArtifactShareTarget {
  kind: 'artifact';
  source: SharedArtifactSource;
  title: string;
  titleSuggested?: true;
  agentShareId?: string;
}

export type ShareTarget =
  | SkillShareTarget
  | PipelineRepairShareTarget
  | ArtifactShareTarget;

export type ShareRequestSource =
  | 'artifact_card'
  | 'mention_detail'
  | 'activity_panel'
  | 'agent'
  | 'chat_visual'
  | 'file_viewer'
  | 'browser_preview'
  | 'file_tree';

export function shareTargetFromEnableRef(
  ref: InvocableInventoryEnableRef,
): SkillShareTarget | null {
  if (ref.kind === 'none') return null;
  return ref.kind === 'skill'
    ? { kind: 'skill', sourceId: ref.sourceId, name: ref.skillName }
    : {
        kind: 'plugin',
        marketplaceId: ref.marketplaceId,
        pluginName: ref.pluginName,
      };
}
