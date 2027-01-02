import type { UsageInitiationSource } from '@canopy/protocol/observability';
import { isDefaultWorktreeBranchName } from '@canopy/protocol/worktree-branch-names';

export function isTrivialMemoryInput(userText: string): boolean {
  const trimmed = userText.trim();
  return trimmed.length < 20 || trimmed.startsWith('/');
}

export function isMachineGeneratedMemoryText(userText: string): boolean {
  const trimmed = userText.trim();
  if (/^\$builtin-[a-z0-9-]+:[a-z0-9-]+\b/i.test(trimmed)) return true;
  return (
    /^[^\r\n]+ watcher (fired|deleted)\.\r?\n[^\r\n]+$/i.test(trimmed) ||
    /^GitHub workflow watcher update: (?:a job completed with [^\r\n.]+|a workflow run [^\r\n]+|\d+ changes observed; \d+ of \d+ runs remain active)\.$/i.test(
      trimmed,
    )
  );
}

export function shouldFetchMemory(options: {
  userText: string;
  memoryInjectionEnabled: boolean;
  capabilityPresent: boolean;
  hiddenContextKind?: string;
  initiationSource?: UsageInitiationSource;
}): boolean {
  return (
    options.memoryInjectionEnabled &&
    options.capabilityPresent &&
    options.hiddenContextKind !== 'canopy-watcher-event' &&
    options.hiddenContextKind !== 'agent-sender-context' &&
    options.initiationSource !== 'automation' &&
    options.initiationSource !== 'hook' &&
    !isTrivialMemoryInput(options.userText) &&
    !isMachineGeneratedMemoryText(options.userText)
  );
}

export const MEMORY_QUERY_MAX_CHARS = 2_000;
export const MEMORY_CONTEXT_MAX_RECENT_MESSAGES = 3;
const CONTEXT_MESSAGE_EXCERPT_CHARS = 200;
const CONTEXT_SUMMARY_EXCERPT_CHARS = 240;

export interface MemoryQueryContext {
  recentUserMessages: string[];
  summaryDescription: string | null;
}

export function getMemoryQueryBranchName(
  worktreeName: string,
  branchName: string | null | undefined,
): string | undefined {
  const normalized = branchName?.trim();
  if (!normalized || isDefaultWorktreeBranchName(normalized, worktreeName)) {
    return undefined;
  }
  return normalized;
}

function contextExcerpt(text: string, maxChars: number): string {
  return text.trim().replace(/\s+/g, ' ').slice(0, maxChars);
}

export function buildMemoryQuery(
  userText: string,
  branchName?: string,
  repoName?: string,
  context?: MemoryQueryContext,
): string {
  const base = [repoName, branchName, userText]
    .filter((part): part is string => Boolean(part))
    .join(' — ')
    .slice(0, MEMORY_QUERY_MAX_CHARS);
  if (!context) return base;
  const lines: string[] = [];
  const recent = context.recentUserMessages
    .slice(-MEMORY_CONTEXT_MAX_RECENT_MESSAGES)
    .reverse()
    .map((text) => contextExcerpt(text, CONTEXT_MESSAGE_EXCERPT_CHARS))
    .filter((text) => text.length > 0);
  if (recent.length > 0) {
    lines.push(`Earlier requests: ${recent.join(' | ')}`);
  }
  const summary = context.summaryDescription
    ? contextExcerpt(context.summaryDescription, CONTEXT_SUMMARY_EXCERPT_CHARS)
    : '';
  if (summary) lines.push(`Task: ${summary}`);
  let query = base;
  for (const line of lines) {
    const next = `${query}\n${line}`;
    if (next.length > MEMORY_QUERY_MAX_CHARS) continue;
    query = next;
  }
  return query;
}

export function composeSubmittedText(
  visibleSubmittedText: string,
  hiddenContextText?: string,
  renderedMemoryBlocks?: string,
): string {
  const hiddenParts = [hiddenContextText, renderedMemoryBlocks].filter(
    (part): part is string => Boolean(part),
  );
  return hiddenParts.length > 0
    ? [hiddenParts.join('\n\n'), '', visibleSubmittedText].join('\n')
    : visibleSubmittedText;
}

export function joinHiddenBlocks(
  ...blocks: (string | null | undefined)[]
): string | undefined {
  const present = blocks.filter(
    (block): block is string => typeof block === 'string' && block.length > 0,
  );
  return present.length > 0 ? present.join('\n\n') : undefined;
}
