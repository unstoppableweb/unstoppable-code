import type { IPCResult } from '@canopy/execution-engine/types/pipeline';
import {
  SKILL_SUGGESTION_MODAL_SOURCE,
  type PendingSkillSuggestion,
  type ResolveSkillSuggestionRequest,
  type SkillSuggestion,
  type SkillSuggestionChangedEvent,
  type SkillSuggestionOrigin,
  type SkillSuggestionResolution,
} from '@canopy/protocol/canopy-core';

/**
 * Repeat-task skill suggestions (CAN-385). Main detects requests a user keeps
 * making across chats, confirms them in an idle scan, and offers to turn them
 * into a custom skill. These are the portable shapes shared by main, preload
 * and renderer; they never carry host paths or raw private-workspace text.
 */
// The portable shapes live with their core-daemon operations (CAN-9911).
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

/** Field limits the scan validator enforces on model output. */
export const SKILL_SUGGESTION_LIMITS = {
  titleMax: 60,
  summaryMax: 240,
  descriptionMax: 240,
  parametersMax: 5,
  parameterMax: 40,
  examplesMax: 3,
} as const;

export const SKILL_SUGGESTION_SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{1,48}$/;

/** First line of the drafting prompt for a prompt suggestion. */
export const SKILL_SUGGESTION_DRAFT_PROMPT_LEAD =
  'I keep asking for the same kind of task. Help me turn it into a custom skill.';

const CHAIN_DRAFT_LEAD_PREFIX = 'I keep running these skills in this order: ';
const CHAIN_DRAFT_LEAD_SUFFIX = ' Help me combine them into one custom skill.';

/** First line of the drafting prompt for a chain suggestion. */
export function skillSuggestionChainDraftLead(
  skills: readonly string[],
): string {
  return `${CHAIN_DRAFT_LEAD_PREFIX}${skills.join(' → ')}.${CHAIN_DRAFT_LEAD_SUFFIX}`;
}

/**
 * Whether a prompt is a sent drafting prompt. Every draft shares a long fixed
 * template, so recording them would make drafts cluster into a suggestion of
 * their own.
 */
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

function boundedId(value: unknown): value is string {
  return (
    typeof value === 'string' && value.trim().length > 0 && value.length <= 4096
  );
}

export function isSkillSuggestionOrigin(
  value: unknown,
): value is SkillSuggestionOrigin {
  return (
    !!value &&
    typeof value === 'object' &&
    'projectId' in value &&
    'worktreeId' in value &&
    'chatId' in value &&
    boundedId(value.projectId) &&
    boundedId(value.worktreeId) &&
    boundedId(value.chatId)
  );
}

export function isSkillSuggestionResolveRequest(
  value: unknown,
): value is ResolveSkillSuggestionRequest {
  if (!value || typeof value !== 'object') return false;
  if (!('source' in value && 'suggestionId' in value && 'resolution' in value))
    return false;
  if (!boundedId(value.suggestionId)) return false;
  if (value.source === SKILL_SUGGESTION_MODAL_SOURCE) {
    return value.resolution === 'dismissed' || value.resolution === 'accepted';
  }
  return (
    value.source === 'banner' &&
    'pendingId' in value &&
    boundedId(value.pendingId) &&
    isSkillSuggestionResolution(value.resolution) &&
    isSkillSuggestionOrigin(value)
  );
}
