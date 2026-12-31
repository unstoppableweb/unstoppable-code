import type {
  SurfacedErrorInput,
  SurfacedErrorRecorder,
} from '@canopy/protocol/app-errors';
import { setStorePersistenceErrorReporter } from '@canopy/app-state/client-store-lifecycle';
import {
  recordSurfacedError,
  setSurfacedErrorRecorder,
} from '@canopy/ui-shared/lib';

const MAX_PENDING_SIGHTINGS = 50;

async function loadWebSurfacedErrorRecorder(): Promise<SurfacedErrorRecorder> {
  const [{ createSurfacedErrorRecorder }, { reportWebAppError }] =
    await Promise.all([
      import('@canopy/protocol/app-errors'),
      import('./web-app-error'),
    ]);
  return createSurfacedErrorRecorder({
    report: reportWebAppError,
    recordsMessageText: false,
  });
}

export function installWebSurfacedErrorRecording(
  loadRecorder: () => Promise<SurfacedErrorRecorder> = loadWebSurfacedErrorRecorder,
): () => void {
  let recorder: SurfacedErrorRecorder | null = null;
  let disposed = false;
  const pending: SurfacedErrorInput[] = [];
  const uninstall = setSurfacedErrorRecorder((input) => {
    if (recorder) return recorder.record(input);
    if (pending.length >= MAX_PENDING_SIGHTINGS) pending.shift();
    pending.push(input);
    return undefined;
  });
  const uninstallStorePort = setStorePersistenceErrorReporter(
    (identifier, error) => {
      recordSurfacedError({ chokePoint: 'notice', identifier, error });
    },
  );
  void loadRecorder().then(
    (loaded): void => {
      if (disposed) {
        loaded.dispose();
        return;
      }
      recorder = loaded;
      for (const input of pending.splice(0)) loaded.record(input);
    },
    (): void => {
      pending.length = 0;
    },
  );
  return (): void => {
    disposed = true;
    uninstallStorePort();
    uninstall();
    recorder?.dispose();
    recorder = null;
    pending.length = 0;
  };
}
