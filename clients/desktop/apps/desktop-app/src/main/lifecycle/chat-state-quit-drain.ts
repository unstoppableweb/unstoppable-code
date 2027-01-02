import { session } from 'electron';
import { drainChatStateBeforeRuntimeShutdown } from '../canopy-runtime/chat-state-shutdown';
import { settleChatCommandsInFlight } from '../canopy-runtime/chat-commands-in-flight';
import { shortenSendWaits } from '../canopy-runtime/chat-send-order';
import { getAdmittedChatStateService } from '../services/chat-state-service';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type { RuntimeCleanupStages } from './runtime-cleanup';

function writeWindowDraftsToDisk(): void {
  try {
    session.defaultSession.flushStorageData();
  } catch (error) {
    logMainProcessWarn('[shutdown] Could not flush window storage', error);
  }
}

export function settleQueuedChatCommands(
  stages: Pick<RuntimeCleanupStages, 'bestEffort'>,
): Promise<void> {
  writeWindowDraftsToDisk();
  shortenSendWaits();
  return stages.bestEffort('daemon-chat-commands', settleChatCommandsInFlight);
}

export function drainChatStateThenShutdown(
  stages: Pick<RuntimeCleanupStages, 'run' | 'bestEffort'>,
  shutdown: () => Promise<unknown>,
): Promise<void> {
  return drainChatStateBeforeRuntimeShutdown(
    () =>
      stages.run('chat-state', async (): Promise<void> => {
        const service = getAdmittedChatStateService();
        if (service) await service.drain();
        else await settleQueuedChatCommands(stages);
      }),
    shutdown,
  );
}
