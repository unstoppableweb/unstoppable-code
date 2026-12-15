import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { dialog, type BrowserWindow, type OpenDialogOptions } from 'electron';
import { showRemoteOpenDialogForEvent } from '../lib/dialog-window';
import {
  IPC_CHANNELS,
  type GitExecutableInstallProgress,
} from '@canopy/desktop-shared/types';
import type { WorkerGitDispatcher } from '../canopy-runtime/worker-git-adapter';
import {
  getGitExecutableStatus,
  windowGitReadRouting,
} from '../canopy-runtime/worker-git-dispatch';
import type { DaemonGitRoute } from '../canopy-runtime/daemon-git-route';
import type { DesktopIpcCallerResolver } from './file-tree';
import {
  detectGitExecutable,
  detectWinget,
  getGitExecutablePlatformStatus,
  installGitWithWinget,
  installGitWithXcode,
  selectGitExecutableInOrder,
} from '../lib/git-executable';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { DaemonGitExecutableSelect } from '../canopy-runtime/daemon-git-executable-select-route';
import { registerIpcHandler } from './register';
import { sendToWebContents } from '../lib/web-contents-send';

// The route loads with its daemon modules on the first Browse only.
const selectGitExecutableInDaemon: DaemonGitExecutableSelect = async (
  candidate,
  signal,
) =>
  (
    await import('../canopy-runtime/daemon-git-executable-select-route')
  ).selectGitExecutableInDaemon(candidate, signal);

/** The daemon's refusal of the chosen file itself (CAN-9912). */
function isRejection(error: unknown): error is CanopyOperationError {
  return (
    error instanceof CanopyOperationError &&
    error.payload.kind === 'invalid_argument' &&
    error.payload.code === 'core.config.gitExecutable.rejected'
  );
}

function sendInstallProgress(
  getWindow: () => BrowserWindow | null,
  progress: GitExecutableInstallProgress,
): void {
  const win = getWindow();
  if (!win || win.isDestroyed()) {
    return;
  }
  sendToWebContents(
    win.webContents,
    IPC_CHANNELS.gitExecutableInstallProgress,
    progress,
  );
}

export function registerGitExecutableHandlers(
  getWindow: () => BrowserWindow | null,
  runtime: {
    dispatcher: WorkerGitDispatcher;
    resolveCaller: DesktopIpcCallerResolver;
    daemonGitRoute?: () => DaemonGitRoute;
    /** Test seam; production sends Browse's choice to the daemon. */
    selectGitExecutable?: DaemonGitExecutableSelect;
  },
): void {
  const selectGitExecutable =
    runtime.selectGitExecutable ?? selectGitExecutableInDaemon;
  // worker.git.executable.get, from the daemon for a local window (CAN-9905);
  // the installers and spawn-time resolution keep the direct detection
  // (CAN-5137), as UI and main's own spawns. Browse shows the dialog here and
  // the daemon validates and saves the choice (CAN-9912).
  registerIpcHandler(IPC_CHANNELS.gitExecutableStatus, async (event) =>
    getGitExecutableStatus(
      runtime.dispatcher,
      runtime.resolveCaller(event),
      { recheck: false },
      windowGitReadRouting(runtime.daemonGitRoute?.(), event.sender),
    ),
  );

  registerIpcHandler(IPC_CHANNELS.gitExecutableRedetect, async (event) =>
    getGitExecutableStatus(
      runtime.dispatcher,
      runtime.resolveCaller(event),
      { recheck: true },
      windowGitReadRouting(runtime.daemonGitRoute?.(), event.sender),
    ),
  );

  registerIpcHandler(IPC_CHANNELS.gitExecutableBrowse, async (event) => {
    const win = getWindow();
    const options: OpenDialogOptions = {
      properties: ['openFile'],
      filters:
        hostPlatformOperatingSystem() === 'win32'
          ? [{ name: 'Git executable', extensions: ['exe'] }]
          : undefined,
    };
    const result =
      (await showRemoteOpenDialogForEvent(event, options)) ??
      (win && !win.isDestroyed()
        ? await dialog.showOpenDialog(win, options)
        : await dialog.showOpenDialog(options));
    if (result.canceled || result.filePaths.length === 0) {
      return detectGitExecutable();
    }
    const selected = result.filePaths[0];
    const winget = await detectWinget();
    try {
      // No fallback: an outage or a daemon that can't save rejects, typed.
      const validated = await selectGitExecutableInOrder(() =>
        selectGitExecutable(selected),
      );
      return {
        ...getGitExecutablePlatformStatus(),
        ready: true,
        path: validated.path,
        version: validated.version,
        source: 'browse' as const,
        wingetAvailable: winget.available,
        checkedAt: new Date().toISOString(),
      };
    } catch (error) {
      if (!isRejection(error)) throw error;
      return {
        ...getGitExecutablePlatformStatus(),
        ready: false,
        path: null,
        version: null,
        source: 'not-found' as const,
        wingetAvailable: winget.available,
        checkedAt: new Date().toISOString(),
        error: error.payload.message,
      };
    }
  });

  registerIpcHandler(IPC_CHANNELS.gitExecutableInstallXcode, () =>
    installGitWithXcode(),
  );

  registerIpcHandler(IPC_CHANNELS.gitExecutableInstallWinget, () =>
    installGitWithWinget((progress) =>
      sendInstallProgress(getWindow, progress),
    ),
  );
}
