import { drainChatStateBeforeRuntimeShutdown } from '../canopy-runtime/chat-state-shutdown';
import { getAdmittedChatStateService } from '../services/chat-state-service';
import type { RuntimeCleanupStages } from './runtime-cleanup';

/**
 * Main's quit: drain the admitted chat state service (none on a full flip,
 * CAN-9909), resolved inside the guarded stage, then shut the runtime down.
 */
export function drainChatStateThenShutdown(
  stages: Pick<RuntimeCleanupStages, 'run'>,
  shutdown: () => Promise<unknown>,
): Promise<void> {
  return drainChatStateBeforeRuntimeShutdown(
    () =>
      stages.run('chat-state', async (): Promise<void> => {
        await getAdmittedChatStateService()?.drain();
      }),
    shutdown,
  );
}
