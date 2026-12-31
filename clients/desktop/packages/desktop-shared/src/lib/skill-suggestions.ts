import type { IPCResult } from '@canopy/execution-engine/types/pipeline';
import {
  type PendingSkillSuggestion,
  type ResolveSkillSuggestionRequest,
  type SkillSuggestion,
  type SkillSuggestionChangedEvent,
  type SkillSuggestionOrigin,
  type SkillSuggestionResolution,
} from '@canopy/protocol/canopy-core';

export {
  SKILL_SUGGESTION_MODAL_SOURCE,
  type OpenSkillSuggestionState,
  type PendingSkillSuggestion,
  type ResolveSkillSuggestionRequest,
  type SkillSuggestion,
  type SkillSuggestionChangedEvent,
  type SkillSuggestionKind,
  type SkillSuggestionOrigin,
  type SkillSuggestionOwner,
  type SkillSuggestionResolution,
  type SkillSuggestionState,
} from '@canopy/protocol/canopy-core';

export const SKILL_SUGGESTION_CHANNELS = {
  getPending: 'skill-suggestion:get-pending',
  list: 'skill-suggestion:list',
  resolve: 'skill-suggestion:resolve',
  changed: 'skill-suggestion:changed',
} as const;

export interface SkillSuggestionsAPI {
  getPending(
    origin: SkillSuggestionOrigin,
  ): Promise<IPCResult<PendingSkillSuggestion | null>>;
  list(): Promise<IPCResult<SkillSuggestion[]>>;
  resolve(request: ResolveSkillSuggestionRequest): Promise<IPCResult<boolean>>;
  onChanged(callback: (event: SkillSuggestionChangedEvent) => void): () => void;
}

export const SKILL_SUGGESTION_LIMITS = {
  titleMax: 60,
  summaryMax: 240,
  descriptionMax: 240,
  parametersMax: 5,
  parameterMax: 40,
  examplesMax: 3,
} as const;

export const SKILL_SUGGESTION_SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{1,48}$/;

export const SKILL_SUGGESTION_DRAFT_PROMPT_LEAD =
  'I keep asking for the same kind of task. Help me turn it into a custom skill.';

const CHAIN_DRAFT_LEAD_PREFIX = 'I keep running these skills in this order: ';
const CHAIN_DRAFT_LEAD_SUFFIX = ' Help me combine them into one custom skill.';

export function skillSuggestionChainDraftLead(
  skills: readonly string[],
): string {
  return `${CHAIN_DRAFT_LEAD_PREFIX}${skills.join(' → ')}.${CHAIN_DRAFT_LEAD_SUFFIX}`;
}

export function isSkillSuggestionDraftPrompt(text: string): boolean {
  const lead = (text.trimStart().split('\n', 1)[0] ?? '').trim();
  return (
    lead === SKILL_SUGGESTION_DRAFT_PROMPT_LEAD ||
    (lead.startsWith(CHAIN_DRAFT_LEAD_PREFIX) &&
      lead.endsWith(CHAIN_DRAFT_LEAD_SUFFIX))
  );
}

export function isSkillSuggestionResolution(
  value: unknown,
): value is SkillSuggestionResolution {
  return value === 'shown' || value === 'dismissed' || value === 'accepted';
}
