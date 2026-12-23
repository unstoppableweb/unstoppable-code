import { CanopyOperationError } from '@canopy/core-runtime';
import type { LocalMemoryScopeRequest } from '@canopy/desktop-shared/types';
import type { BotUsageChange } from '@canopy/protocol/canopy-core';
import {
  DAEMON_MEMORY_TOOLS_PLATFORMS,
  memoryToolsDaemonSession,
} from './daemon-memory-tools-route';
import {
  selectDaemonMemoryRoute,
  toMemoryOperationError,
} from './daemon-memory-session';
import {
  syncEffectiveBotsGateForDaemon,
  isCurrentBotsGateGeneration,
} from './daemon-bots-route';
import {
  assertBotMemoryAdmitted,
  BotMemoryUnavailableError,
} from '../memory/local/policy';

/** One attempt only. A lost reply can follow an increment on disk. */
export async function writeBotUsageInDaemon(
  target: Extract<LocalMemoryScopeRequest, { scope: 'bot' }>,
  change: BotUsageChange,
): Promise<void> {
  const session = selectDaemonMemoryRoute(DAEMON_MEMORY_TOOLS_PLATFORMS)
    ? await memoryToolsDaemonSession().catch(() => null)
    : null;
  if (!session?.manifest.has('operations', 'core.memory.entry.recordBotUsage'))
    throw new CanopyOperationError({
      kind: 'unavailable',
      message: 'Bot memory usage is unavailable.',
      retry: { kind: 'never' },
    });
  const botGateGeneration = await syncEffectiveBotsGateForDaemon();
  await assertBotMemoryAdmitted(target.botId);
  if (!botGateGeneration || !isCurrentBotsGateGeneration(botGateGeneration))
    throw new BotMemoryUnavailableError();
  try {
    await session.instruction('core.memory.entry.recordBotUsage', {
      target,
      botGateGeneration,
      change,
    });
  } catch (error) {
    throw toMemoryOperationError(error);
  }
}
