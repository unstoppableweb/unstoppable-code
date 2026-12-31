import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getLabsExperimentsService } from '../services/labs-experiments-runtime';
import { isBotsExperimentEnabled } from './gate';

export interface OrchestratorPrimaryProvisioningDeps {
  readonly isEnabled: () => boolean;
  readonly subscribe: (listener: () => void) => () => void;
  readonly subscribeRecovered?: (listener: () => void) => () => void;
  readonly ensure: () => Promise<void>;
  readonly log: (message: string, context: unknown) => void;
}

export function startOrchestratorPrimaryProvisioning(
  deps: OrchestratorPrimaryProvisioningDeps,
): () => void {
  let enabled = false;
  let failed = false;
  const run = (): void => {
    failed = true;
    void deps
      .ensure()
      .then((): void => {
        failed = false;
      })
      .catch((error: unknown): void => {
        failed = true;
        deps.log("Could not create the Orchestrator's Primary chat.", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  };
  const check = (): void => {
    const wasEnabled = enabled;
    enabled = deps.isEnabled();
    if (!enabled || wasEnabled) return;
    run();
  };
  const recovered = (): void => {
    if (failed && deps.isEnabled()) run();
  };
  const unsubscribe = deps.subscribe(check);
  const unsubscribeRecovered = deps.subscribeRecovered?.(recovered);
  check();
  return (): void => {
    unsubscribe();
    unsubscribeRecovered?.();
  };
}

export function installOrchestratorPrimaryProvisioning(): () => void {
  return startOrchestratorPrimaryProvisioning({
    isEnabled: isBotsExperimentEnabled,
    subscribe: (listener) =>
      getLabsExperimentsService().onSnapshotChanged(() => listener()),
    subscribeRecovered: (listener) =>
      getElectronDaemonHealth().onStatusChanged((status) => {
        if (status.state === 'ok') listener();
      }),
    ensure: async (): Promise<void> => {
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
