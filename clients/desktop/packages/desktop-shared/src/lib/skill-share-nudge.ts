import type { PipelineRepairShareTarget } from '@canopy/protocol/capability-package-repair';
import type { InvocableInventoryEnableRef } from '@canopy/execution-engine/types/invocable-inventory';
import type { IPCResult } from '@canopy/execution-engine/types/pipeline';
import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';
import type {
  PendingSkillShareNudge,
  ResolveSkillShareNudgeRequest,
  SkillShareNudgeOrigin,
  SkillShareTarget,
} from '@canopy/protocol/canopy-core';

export {
  SKILL_SHARE_NUDGE_USE_THRESHOLD,
  isShareTarget,
  isShareTargetKey,
  isSkillShareNudgeResolution,
  shareTargetKey,
  type PendingSkillShareNudge,
  type ResolveSkillShareNudgeRequest,
  type SkillShareNudgeOrigin,
  type SkillShareNudgeResolution,
  type SkillShareTarget,
} from '@canopy/protocol/canopy-core';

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
  | 'usage_nudge'
  | 'agent'
  | 'chat_visual'
  | 'file_viewer'
  | 'browser_preview'
  | 'file_tree';
export const SKILL_SHARE_NUDGE_CHANNELS = {
  getPending: 'skill-share-nudge:get-pending',
  resolve: 'skill-share-nudge:resolve',
  changed: 'skill-share-nudge:changed',
} as const;
export interface SkillShareNudgeAPI {
  getPending(
    origin: SkillShareNudgeOrigin,
  ): Promise<IPCResult<PendingSkillShareNudge | null>>;
  resolve(request: ResolveSkillShareNudgeRequest): Promise<IPCResult<boolean>>;
  onChanged(callback: (origin: SkillShareNudgeOrigin) => void): () => void;
}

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
