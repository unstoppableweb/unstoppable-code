import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import {
  isLabsExperimentEnabled,
  useLabsExperimentEnabled,
  useLabsExperimentsStore,
  whenLabsExperimentsHydrated,
} from '@/stores/labsExperimentsStore';

export type DesktopBotWorkGate = 'on' | 'off' | 'unavailable' | 'loading';

const COMMAND_WAIT_MS = 30_000;

function botWorkGate(
  labs: Pick<
    ReturnType<typeof useLabsExperimentsStore.getState>,
    'hydrated' | 'snapshot'
  >,
  flags: ReturnType<typeof useFeatureFlagsStore.getState>,
): DesktopBotWorkGate {
  if (
    isLabsExperimentEnabled(labs.snapshot, BOTS_EXPERIMENT_ID) &&
    flags.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopBotWork.key)
  )
    return 'on';
  if (
    !labs.hydrated ||
    flags.read === 'loading' ||
    flags.snapshot.status === 'initializing'
  )
    return 'loading';
  if (
    labs.snapshot === null ||
    flags.read === 'failed' ||
    flags.snapshot.status === 'error'
  )
    return 'unavailable';
  return labs.snapshot.ready ? 'off' : 'loading';
}

export function desktopBotWorkGate(): DesktopBotWorkGate {
  return botWorkGate(
    useLabsExperimentsStore.getState(),
    useFeatureFlagsStore.getState(),
  );
}

export function useDesktopBotWorkEnabled(): boolean {
  const botsOn = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const workOn = useFeatureFlagsStore((flags) =>
    flags.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopBotWork.key),
  );
  return botsOn && workOn;
}

export function useDesktopBotWorkOff(): boolean {
  const hydrated = useLabsExperimentsStore((labs) => labs.hydrated);
  const snapshot = useLabsExperimentsStore((labs) => labs.snapshot);
  return useFeatureFlagsStore(
    (flags) => botWorkGate({ hydrated, snapshot }, flags) === 'off',
  );
}

function waitForGate(
  settled: (gate: DesktopBotWorkGate) => boolean,
  limitMs?: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const stops: (() => void)[] = [];
    const finish = (): void => {
      for (const stop of stops.splice(0)) stop();
      resolve();
    };
    const check = (): void => {
      if (settled(desktopBotWorkGate())) finish();
    };
    stops.push(
      useLabsExperimentsStore.subscribe(check),
      useFeatureFlagsStore.subscribe(check),
    );
    if (limitMs !== undefined) {
      const timer = setTimeout(finish, limitMs);
      stops.push(() => clearTimeout(timer));
    }
    whenLabsExperimentsHydrated().then(check, reject);
    check();
  });
}

export function whenDesktopBotWorkKnown(): Promise<void> {
  return waitForGate((gate) => gate !== 'loading', COMMAND_WAIT_MS);
}

export function whenDesktopBotWorkConfirmed(): Promise<void> {
  return waitForGate((gate) => gate === 'on' || gate === 'off');
}

export function isDesktopBotWorkEnabled(): boolean {
  return desktopBotWorkGate() === 'on';
}
