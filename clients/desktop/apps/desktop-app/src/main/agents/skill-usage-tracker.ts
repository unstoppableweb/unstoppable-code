import {
  SkillUsageTracker as SharedSkillUsageTracker,
  type SkillUseRecorder,
} from '@canopy/desktop-shared/lib/skill-usage-tracker';
import type { SkillShareNudgeOrigin } from '@canopy/desktop-shared/lib/skill-share-nudge';
import { skillShareNudgeState } from './skill-share-nudge-state';

export type { SkillUsageTurn } from '@canopy/desktop-shared/lib/skill-usage-tracker';

export class SkillUsageTracker extends SharedSkillUsageTracker {
  constructor(
    origin: SkillShareNudgeOrigin,
    state: SkillUseRecorder = skillShareNudgeState,
  ) {
    super(origin, state);
  }
}
