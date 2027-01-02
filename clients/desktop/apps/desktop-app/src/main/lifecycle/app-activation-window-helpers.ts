import type {
  AppActivationTarget,
  AppActivationWindows,
} from './app-activation';

export interface AppActivationWindowHelpersDeps<TWindow> {
  getMainWindow: () => TWindow | null;
  getRemoteWindows: () => readonly TWindow[];
  lastFocusedAt: (window: TWindow) => number | undefined;
  focusWindow: (window: TWindow) => void;
  ensureMainWindow: () => Promise<void>;
}

export interface AppActivationWindowHelpers<TWindow> {
  appActivationWindows: () => AppActivationWindows<TWindow>;
  bringAppWindowForward: (target: AppActivationTarget<TWindow>) => void;
}

export function reportMainWindowRecreationFailure(error: unknown): void {
  // eslint-disable-next-line no-console
  console.error('Failed to recreate the main window:', error);
}

export function collectAppActivationWindows<TWindow>(
  deps: Pick<
    AppActivationWindowHelpersDeps<TWindow>,
    'getMainWindow' | 'getRemoteWindows' | 'lastFocusedAt'
  >,
): AppActivationWindows<TWindow> {
  return {
    mainWindow: deps.getMainWindow(),
    remoteWindows: deps.getRemoteWindows(),
    lastFocusedAt: (window) => deps.lastFocusedAt(window),
  };
}

export function bringAppWindowForwardWithDeps<TWindow>(
  target: AppActivationTarget<TWindow>,
  deps: Pick<
    AppActivationWindowHelpersDeps<TWindow>,
    'focusWindow' | 'ensureMainWindow'
  >,
): void {
  if (target.kind === 'focus') {
    deps.focusWindow(target.window);
    return;
  }
  deps.ensureMainWindow().catch(reportMainWindowRecreationFailure);
}

export function createAppActivationWindowHelpers<TWindow>(
  deps: AppActivationWindowHelpersDeps<TWindow>,
): AppActivationWindowHelpers<TWindow> {
  return {
    appActivationWindows: (): AppActivationWindows<TWindow> =>
      collectAppActivationWindows(deps),
    bringAppWindowForward: (target: AppActivationTarget<TWindow>): void => {
      bringAppWindowForwardWithDeps(target, deps);
    },
  };
}
