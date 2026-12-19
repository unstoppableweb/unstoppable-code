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

// The usage nudge's identities and checks live with its core-daemon
// operations (CAN-9911).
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

/**
 * Something to share as an artifact (CAN-8018): a portable source locator
 * main resolves, and the title the dialog proposes. Never counted by the
 * usage nudge, and never sent in telemetry.
 */
export interface ArtifactShareTarget {
  kind: 'artifact';
  source: SharedArtifactSource;
  title: string;
  /**
   * `title` is an agent's suggestion (CAN-8230): a new artifact takes it
   * over the page's `<title>`.
   */
  titleSuggested?: true;
  /**
   * The agent share main is waiting on (CAN-8230): once the person changes
   * the share and closes the panel, the window reports it so main posts the
   * outcome and link back into the asking chat. Agent requests only.
   */
  agentShareId?: string;
}

/** Canonical chat-side sharing identity, including saved pipeline locators. */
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
  // Share as artifact (CAN-8018).
  | 'chat_visual'
  | 'file_viewer'
  // The in-app browser showing a workspace HTML file (CAN-8230).
  | 'browser_preview'
  // A folder shared as a site from the file tree (CAN-8079).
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

/**
 * The share target behind an inventory row, or `null` for a row with nothing
 * to enable (a Cursor chat's inherited home-folder skill or command): it is
 * not a Canopy resource and cannot be shared.
 */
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
