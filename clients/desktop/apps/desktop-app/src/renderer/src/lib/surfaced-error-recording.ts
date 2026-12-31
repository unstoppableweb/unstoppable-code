import {
  reportClientAppError,
  resolveClientAppError,
  setClientAppErrorResolver,
} from '@canopy/desktop-instrumentation/client';
import {
  createSurfacedErrorRecorder,
  showsRawErrorDetail,
  type AppError,
  type AppErrorReport,
  type AppErrorSurface,
  type AppErrorThrownType,
  type SurfacedErrorInput,
  type SurfacedErrorRecorder,
} from '@canopy/protocol/app-errors';
import { setStorePersistenceErrorReporter } from '@canopy/app-state/client-store-lifecycle';
import {
  recordSurfacedError,
  setSurfacedErrorRecorder,
} from '@canopy/ui-shared/lib';
import { resolveIpcAppError } from './ipc-app-error';

export type RendererErrorBoundaryId = 'root' | 'panel' | 'chart' | 'lazy-load';

let activeRecorder: SurfacedErrorRecorder | null = null;

function recordCaughtValue(
  recorder: SurfacedErrorRecorder,
  input: SurfacedErrorInput,
): AppErrorReport | undefined {
  return recorder.record(
    Object.prototype.hasOwnProperty.call(input, 'error')
      ? { ...input, error: resolveClientAppError(input.error) }
      : input,
  );
}

export function installSurfacedErrorRecording(): () => void {
  const uninstallResolver = setClientAppErrorResolver(resolveIpcAppError);
  const recorder = createSurfacedErrorRecorder({
    report: reportClientAppError,
    recordsMessageText: showsRawErrorDetail({
      releaseFlavor: __CANOPY_RELEASE_FLAVOR__,
      isDevelopment: process.env.NODE_ENV === 'development',
    }),
  });
  activeRecorder = recorder;
  const uninstallPort = setSurfacedErrorRecorder((input) =>
    recordCaughtValue(recorder, input),
  );
  const uninstallStorePort = setStorePersistenceErrorReporter(
    (identifier, error) => {
      recordSurfacedError({ chokePoint: 'notice', identifier, error });
    },
  );
  return (): void => {
    uninstallStorePort();
    uninstallPort();
    uninstallResolver();
    if (activeRecorder === recorder) activeRecorder = null;
    recorder.dispose();
  };
}

export function recordToastError(
  identifier: string,
  shown: boolean,
  error: AppError,
): AppErrorReport | undefined {
  return activeRecorder?.record({
    chokePoint: 'toast',
    identifier,
    ...(shown ? { surface: 'toast' as const } : {}),
    error,
  });
}

export function recordBoundaryError(
  identifier: RendererErrorBoundaryId,
  surface: AppErrorSurface,
  error: unknown,
  thrownType?: AppErrorThrownType,
): AppErrorReport | undefined {
  if (!activeRecorder) return undefined;
  return recordCaughtValue(activeRecorder, {
    chokePoint: 'boundary',
    identifier,
    surface,
    error,
    thrownType,
  });
}
