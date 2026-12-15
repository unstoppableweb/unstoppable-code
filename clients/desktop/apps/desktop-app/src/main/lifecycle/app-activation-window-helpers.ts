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
  onRecreationFailure?: (error: unknown) => void;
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

/**
 * Bring forward the window a Dock click or the tray chose (CAN-4247). No
 * `steal`: the user already activated the app.
 */
export function bringAppWindowForwardWithDeps<TWindow>(
  target: AppActivationTarget<TWindow>,
  deps: Pick<
    AppActivationWindowHelpersDeps<TWindow>,
    'focusWindow' | 'ensureMainWindow' | 'onRecreationFailure'
  >,
): void {
  if (target.kind === 'focus') {
    deps.focusWindow(target.window);
    return;
  }
  const onRecreationFailure =
    deps.onRecreationFailure ?? reportMainWindowRecreationFailure;
  deps.ensureMainWindow().catch(onRecreationFailure);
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
