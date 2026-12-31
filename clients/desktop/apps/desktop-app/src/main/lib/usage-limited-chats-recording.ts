import type {
  AccountChangeResumeReason,
  AgentProviderType,
  UsageLimitedChatEntry,
  WorkspaceType,
} from '@canopy/desktop-shared/types';
import {
  classifyAgentFailure,
  type AgentFailureAccountScope,
} from '@canopy/execution-engine/agent-failures';
import { normalizeEpochMs } from '@canopy/desktop-shared/ai-credits-routing-state';

export interface BuildUsageLimitedEntryInput {
  projectId: string;
  worktreeId: string;
  chatId: string;
  provider: AgentProviderType;
  detectedAt: number;
  interruptedUserMessageId?: string;
  usageResumeAccountEmail?: string;
  resetsAt?: number;
  accountProxyConnectionId?: string;
  resumeReason?: AccountChangeResumeReason;
  workspaceName?: string;
  chatTitle?: string;
  workspaceType?: WorkspaceType;
}

export function buildUsageLimitedEntry(
  input: BuildUsageLimitedEntryInput,
): UsageLimitedChatEntry {
  return {
    projectId: input.projectId,
    worktreeId: input.worktreeId,
    chatId: input.chatId,
    provider: input.provider,
    ...(input.accountProxyConnectionId
      ? { accountProxyConnectionId: input.accountProxyConnectionId }
      : {}),
    detectedAt: input.detectedAt,
    ...(input.usageResumeAccountEmail
      ? { usageResumeAccountEmail: input.usageResumeAccountEmail }
      : {}),
    ...(input.interruptedUserMessageId
      ? { interruptedUserMessageId: input.interruptedUserMessageId }
      : {}),
    ...(typeof input.resetsAt === 'number' ? { resetsAt: input.resetsAt } : {}),
    ...(input.resumeReason ? { resumeReason: input.resumeReason } : {}),
    workspaceName: input.workspaceName ?? '',
    chatTitle: input.chatTitle ?? '',
    ...(input.workspaceType ? { workspaceType: input.workspaceType } : {}),
  };
}

export function withPausedAccount<T extends UsageLimitedChatEntry>(
  entry: T,
  accountOf: (provider: 'claude' | 'codex') => string | undefined,
): T {
  const { provider } = entry;
  if (
    entry.resumeReason !== 'provider_sign_in' ||
    entry.usageResumeAccountEmail !== undefined ||
    (provider !== 'claude' && provider !== 'codex')
  )
    return entry;
  const account = accountOf(provider);
  return account === undefined
    ? entry
    : { ...entry, usageResumeAccountEmail: account };
}

export function classifyAccountChangeResume(
  provider: AgentProviderType,
  event: unknown,
  accountScope: AgentFailureAccountScope,
): { reason: AccountChangeResumeReason; resetsAt?: number } | null {
  if (accountScope !== 'native') {
    return null;
  }
  const classification = classifyAgentFailure({
    provider,
    accountScope,
    events: [event],
    error: event,
  });
  if (classification?.kind === 'provider_authentication_required') {
    return { reason: 'authentication' };
  }
  if (classification?.kind === 'provider_usage_limit') {
    const parsed = classification.resets_at
      ? Date.parse(classification.resets_at)
      : NaN;
    const resetsAt = normalizeEpochMs(parsed);
    return {
      reason: 'usage_limit',
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    };
  }
  return null;
}

export function classifyAccountChangeResumeReason(
  provider: AgentProviderType,
  event: unknown,
  accountScope: AgentFailureAccountScope,
): AccountChangeResumeReason | null {
  return (
    classifyAccountChangeResume(provider, event, accountScope)?.reason ?? null
  );
}

export function buildAccountProxyUsageLimitedEntry(
  input: BuildUsageLimitedEntryInput,
  event: unknown,
): UsageLimitedChatEntry | null {
  if (!input.accountProxyConnectionId) return null;
  const failure = classifyAgentFailure({
    provider: input.provider,
    accountScope: 'native',
    events: [event],
    error: event,
  });
  if (failure?.kind !== 'provider_usage_limit') return null;
  const resetsAt = failure.resets_at ? Date.parse(failure.resets_at) : NaN;
  return buildUsageLimitedEntry({
    ...input,
    resumeReason: 'usage_limit',
    ...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
  });
}
