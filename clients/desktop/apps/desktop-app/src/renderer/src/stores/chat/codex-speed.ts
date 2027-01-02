import {
  DEFAULT_CODEX_SPEED,
  codexSpeedFastMode,
  isCodexSpeed,
  readCodexSpeedRecord,
  type CodexSpeed,
} from '@canopy/execution-engine/lib/codex-speed';
import type {
  AgentModelConfig,
  ResolvedAgentModelConfig,
} from '@canopy/desktop-shared/types';
import type { ChatTab } from './types';

export function tabRequestedCodexSpeed(
  tab: Pick<ChatTab, 'modelConfig' | 'codexFastModeEnabled'>,
): CodexSpeed {
  return (
    readCodexSpeedRecord(tab.modelConfig, tab.codexFastModeEnabled) ??
    DEFAULT_CODEX_SPEED
  );
}

export function codexSpeedFields(
  speed: CodexSpeed,
): Pick<ResolvedAgentModelConfig, 'speed' | 'fastMode'> {
  return { speed, fastMode: codexSpeedFastMode(speed) };
}

export function withoutCodexSpeed(
  config: AgentModelConfig | undefined,
): AgentModelConfig {
  const next: AgentModelConfig = { ...config };
  delete next.speed;
  delete next.fastMode;
  return next;
}

interface PendingSpeedWrites {
  count: number;
  generation: number;
  canonical: CodexSpeed;
  newestFailed: boolean;
}

const pendingSpeedWrites = new Map<string, PendingSpeedWrites>();

function pendingSpeedWriteKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return JSON.stringify([projectId, worktreeId, chatId]);
}

export function beginLocalCodexSpeedWrite(
  projectId: string,
  worktreeId: string,
  chatId: string,
  previous: CodexSpeed,
): (failed: boolean) => CodexSpeed | undefined {
  const key = pendingSpeedWriteKey(projectId, worktreeId, chatId);
  const entry = pendingSpeedWrites.get(key) ?? {
    count: 0,
    generation: 0,
    canonical: previous,
    newestFailed: false,
  };
  entry.count += 1;
  entry.generation += 1;
  entry.newestFailed = false;
  const generation = entry.generation;
  pendingSpeedWrites.set(key, entry);
  let released = false;
  return (failed: boolean): CodexSpeed | undefined => {
    if (released) return undefined;
    released = true;
    if (failed && generation === entry.generation) entry.newestFailed = true;
    entry.count -= 1;
    if (entry.count > 0) return undefined;
    pendingSpeedWrites.delete(key);
    return entry.newestFailed ? entry.canonical : undefined;
  };
}

export function recordCanonicalCodexSpeedWhilePending(
  projectId: string,
  worktreeId: string,
  chatId: string,
  speed: CodexSpeed,
): void {
  const entry = pendingSpeedWrites.get(
    pendingSpeedWriteKey(projectId, worktreeId, chatId),
  );
  if (entry) entry.canonical = speed;
}

export function hasPendingLocalCodexSpeedWrite(
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean {
  return pendingSpeedWrites.has(
    pendingSpeedWriteKey(projectId, worktreeId, chatId),
  );
}

export function retainedCodexSpeedFields(
  value: unknown,
): Pick<ChatTab, 'retainedCodexSpeed'> {
  return isCodexSpeed(value) ? { retainedCodexSpeed: value } : {};
}
