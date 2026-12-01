import type {
  SurfacedErrorInput,
  SurfacedErrorRecorder,
} from '@canopy/protocol/app-errors';
import { setStorePersistenceErrorReporter } from '@canopy/app-state/client-store-lifecycle';
import {
  recordSurfacedError,
  setSurfacedErrorRecorder,
} from '@canopy/ui-shared/lib';

/** Sightings kept while the recorder loads; the oldest go first past this. */
const MAX_PENDING_SIGHTINGS = 50;

/**
 * The recorder and the web app-error handler pull Zod and the app-error
 * schemas, so they load on demand instead of with every page.
 */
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

/**
 * Connects shared toasts, notices and banners to the web app-error handler.
 *
 * Display text never reaches telemetry: `recordsMessageText` is always false,
 * whatever a sighting's sensitivity or the visitor's consent, so text
 * sightings report the catalog `app.unexpected` message. The text stays only
 * in the recorder's bounded dedupe cache until it expires or the cleanup runs.
 *
 * The registration is synchronous, so it still precedes the passive effects
 * in which notices and banners record. Until the recorder has loaded, a
 * sighting is kept (the newest 50) and recorded once it has, and returns no
 * report, so its banner shows no reference yet.
 *
 * The cleanup removes this registration and disposes its recorder. It leaves
 * the shared handler alone: direct `captureWebAppError` callers and pending
 * repeat summaries outlive the recorder.
 */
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
  // Shared stores swallow failed best-effort saves; only the caught value and
  // a fixed identifier leave them.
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
      // Recording is best effort: without a recorder, sightings go unrecorded.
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
