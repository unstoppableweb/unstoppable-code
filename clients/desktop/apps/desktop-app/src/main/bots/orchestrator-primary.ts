/**
 * BOTS-20 slice 1 (CAN-7420): the Orchestrator, the default Bot, gets one
 * protected Primary chat in its Bot-level scope `(app-advisor, home)` while
 * the Bots experiment is on (owner decisions D15 and N1).
 *
 * - Created through the same host repair as a custom Bot's Primary
 *   (`ensureBotPrimaryReady`): the registry names a fresh chat ID under the
 *   primary-revision fence, then the chat tab is written with its role
 *   mirror. A restart, a retry or a crash between the two steps finishes the
 *   same Primary; it never makes a second one.
 * - It starts fresh: no earlier Orchestrator chat is promoted or summarized.
 *   The Orchestrator's Work Entries stay its Tasks, and their chats,
 *   watchers and automations keep their IDs: nothing here reads or writes
 *   them, and no first Task is created.
 * - Runs once at startup when Bots are on and again each time Bots turn on.
 *   Bots off writes nothing; a Primary made earlier is kept and protected.
 *
 * Slice 1 only makes the Primary exist. Showing it on the Orchestrator page,
 * sending to it and the `primary` alias for the default Bot come later.
 */
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getLabsExperimentsService } from '../services/labs-experiments-runtime';
import { isBotsExperimentEnabled } from './gate';

export interface OrchestratorPrimaryProvisioningDeps {
  readonly isEnabled: () => boolean;
  /** Calls `listener` after each Labs snapshot change; returns unsubscribe. */
  readonly subscribe: (listener: () => void) => () => void;
  /** Idempotent: creates the Primary once, else finds it and returns. */
  readonly ensure: () => Promise<void>;
  readonly log: (message: string, context: unknown) => void;
}

/**
 * Ensures the Orchestrator's Primary now if Bots are on, and each time Bots
 * turn on. A failure is logged and retried on the next start or turn-on.
 * Returns the unsubscribe function.
 */
export function startOrchestratorPrimaryProvisioning(
  deps: OrchestratorPrimaryProvisioningDeps,
): () => void {
  let enabled = false;
  const check = (): void => {
    const wasEnabled = enabled;
    enabled = deps.isEnabled();
    if (!enabled || wasEnabled) return;
    void deps.ensure().catch((error: unknown): void => {
      deps.log("Could not create the Orchestrator's Primary chat.", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };
  const unsubscribe = deps.subscribe(check);
  check();
  return unsubscribe;
}

/** Main's wiring: the Labs snapshot and the host Primary repair. */
export function installOrchestratorPrimaryProvisioning(): () => void {
  return startOrchestratorPrimaryProvisioning({
    isEnabled: isBotsExperimentEnabled,
    subscribe: (listener) =>
      getLabsExperimentsService().onSnapshotChanged(() => listener()),
    ensure: async (): Promise<void> => {
      // Provisioning reaches chat state, which imports Bot discovery; load it
      // lazily so startup does not pull that graph in early.
      const [{ ensureBotPrimaryReady }, { captureLocalBotEffectAdmission }] =
        await Promise.all([
          import('./primary-provisioning'),
          import('./bot-effect-admission'),
        ]);
      await ensureBotPrimaryReady(
        APP_ADVISOR_BOT_ID,
        captureLocalBotEffectAdmission(APP_ADVISOR_BOT_ID),
      );
    },
    log: logMainProcessWarn,
  });
}
