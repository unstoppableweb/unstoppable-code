import { createHash } from 'node:crypto';
import type {
  AgentAuditTranscriptRequest,
  AgentAuditTranscriptResponse,
  AgentAuditProvider as AgentProviderType,
  AgentTranscriptInjectedPrompt,
} from '@canopy/protocol/observability';
import { readString, safeJsonParse } from '../observability/record-readers';
import {
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';

export function worktreeTranscriptScope(
  request: AgentAuditTranscriptRequest,
): { projectId: string; worktreeId: string; chatId: string } | undefined {
  if (
    request.eventType !== 'worktree_chat' ||
    !Number.isFinite(Date.parse(request.startedAt)) ||
    !/^\d{4}-\d{2}-\d{2}T[\d:.Z+-]+$/.test(request.startedAt)
  )
    return;
  const match = /^chat:([a-z0-9-]+)\/([a-z0-9-]+)\/([a-z0-9-]+):(.+)$/.exec(
    request.id,
  );
  if (!match) return;
  const [, projectId, worktreeId, chatId, stamp] = match;
  if (
    (stamp !== request.startedAt &&
      !stamp.startsWith(request.startedAt + ':')) ||
    projectId === PIPELINE_EDITOR_PROJECT_ID ||
    isWorkflowAssistantScopeId(worktreeId) ||
    isLegacyWorkflowArchiveScopeId(worktreeId)
  )
    return;
  return { projectId, worktreeId, chatId };
}

function sanitizeTranscriptKeySegment(value: string): string {
  const sanitized = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return sanitized.length > 0 ? sanitized : 'na';
}

export function buildAgentAuditTranscriptStorageKey(
  request: AgentAuditTranscriptRequest,
): string {
  const digest = createHash('sha256')
    .update([request.eventType, request.startedAt, request.id].join('\n'))
    .digest('hex')
    .slice(0, 12);
  return [
    sanitizeTranscriptKeySegment(request.eventType),
    sanitizeTranscriptKeySegment(request.startedAt),
    digest,
  ].join('__');
}

// Typed as a full record so a new provider must be listed before it compiles.
const TRACKED_PIPELINE_PROVIDERS: Readonly<Record<AgentProviderType, true>> = {
  claude: true,
  codex: true,
  ollama: true,
  cursor: true,
  opencode: true,
  copilot: true,
  antigravity: true,
};

// Persisted execution state can carry a provider from a newer app version.
export function isTrackedPipelineProvider(
  value: string,
): value is AgentProviderType {
  return Object.prototype.hasOwnProperty.call(
    TRACKED_PIPELINE_PROVIDERS,
    value,
  );
}

export function projectAuditTranscript(
  contents: string,
  maxBytes: number,
  fallbackProvider?: AgentProviderType,
  fallbackPrompts: AgentTranscriptInjectedPrompt[] = [],
): AgentAuditTranscriptResponse {
  const rawLines = contents.split('\n');
  const lines: string[] = [];
  let providerHint: AgentProviderType | undefined;
  let truncated = false;
  let storedBytes = Buffer.byteLength(contents, 'utf8');
  const injectedPrompts: AgentTranscriptInjectedPrompt[] = [];

  for (let index = 0; index < rawLines.length; index += 1) {
    const line = rawLines[index];
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }

    const parsed = safeJsonParse(trimmed);
    if (!parsed) {
      continue;
    }

    if (parsed.type === 'canopy_transcript_truncated') {
      truncated = true;
      storedBytes -= Buffer.byteLength(`${trimmed}\n`, 'utf8');
      continue;
    }

    if (parsed.type === 'canopy_injected_prompt') {
      const provider = readString(parsed, 'provider');
      const kind = readString(parsed, 'kind');
      const applicationCondition = readString(parsed, 'application_condition');
      const text = readString(parsed, 'text');
      const validKind =
        kind === 'system_prompt_append' ||
        kind === 'plan_mode_developer_instructions' ||
        kind === 'org_memory' ||
        kind === 'local_memory';
      const validCondition =
        applicationCondition === 'claude_system_prompt_append_each_turn' ||
        applicationCondition === 'codex_first_turn_without_session_id' ||
        applicationCondition === 'helper_task_system_prompt' ||
        applicationCondition === 'pipeline_step_system_prompt' ||
        applicationCondition === 'plan_mode_enabled' ||
        applicationCondition === 'org_memory_enabled_for_turn' ||
        applicationCondition === 'local_memory_enabled_for_turn' ||
        applicationCondition === 'local_memory_withheld_for_turn';
      if (
        provider !== undefined &&
        isTrackedPipelineProvider(provider) &&
        validKind &&
        validCondition &&
        (text || (kind === 'local_memory' && text === ''))
      ) {
        injectedPrompts.push({
          kind,
          provider,
          applicationCondition,
          text,
        });
      }
      storedBytes -= Buffer.byteLength(`${trimmed}\n`, 'utf8');
      continue;
    }

    if (parsed.type === 'canopy_user_prompt') {
      const provider = readString(parsed, 'provider');
      if (provider && isTrackedPipelineProvider(provider)) {
        providerHint = provider;
      }
    }

    lines.push(trimmed);
  }

  if (lines.length === 0) {
    return { type: 'not_available' };
  }

  const dedupedInjectedPrompts = injectedPrompts.filter(
    (prompt, index, prompts) =>
      prompts.findIndex(
        (candidate) =>
          candidate.kind === prompt.kind &&
          candidate.provider === prompt.provider &&
          candidate.applicationCondition === prompt.applicationCondition &&
          candidate.text === prompt.text,
      ) === index,
  );
  return {
    type: 'success',
    lines,
    providerHint: providerHint ?? fallbackProvider,
    truncation: {
      truncated,
      maxBytes: maxBytes,
      storedBytes: Math.max(0, storedBytes),
    },
    // A sealed workflow transcript shows only what was authenticated from the
    // sealed file; an in-memory prompt whose sealed write failed never shows.
    injectedPrompts:
      dedupedInjectedPrompts.length > 0
        ? dedupedInjectedPrompts
        : fallbackPrompts,
  };
}
