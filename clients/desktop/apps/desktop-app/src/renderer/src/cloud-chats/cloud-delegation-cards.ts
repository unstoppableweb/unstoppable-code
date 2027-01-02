import type { AgentDelegationSnapshot } from '@canopy/protocol/delegation';
import type { ChatMessage } from '@/stores/chat/types';

const latestRunsByMessages = new WeakMap<
  readonly ChatMessage[],
  Readonly<Record<string, number>>
>();

export function chatsOwnLatestRuns(
  messages: readonly ChatMessage[],
): Readonly<Record<string, number>> {
  const cached = latestRunsByMessages.get(messages);
  if (cached !== undefined) return cached;
  const runs: Record<string, number> = {};
  for (const message of messages)
    for (const block of message.blocks)
      if (block.type === 'delegated_agent_call')
        runs[block.delegationId] = Math.max(
          runs[block.delegationId] ?? 0,
          block.runGeneration,
        );
  latestRunsByMessages.set(messages, runs);
  return runs;
}

export function currentLiveSnapshot(
  latestCardRun: number | undefined,
  snapshot: AgentDelegationSnapshot | undefined,
): AgentDelegationSnapshot | undefined {
  if (latestCardRun === undefined || snapshot === undefined) return undefined;
  return (snapshot.runGeneration ?? 1) >= latestCardRun ? snapshot : undefined;
}
