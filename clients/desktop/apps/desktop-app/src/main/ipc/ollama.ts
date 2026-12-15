import { agentResourceContextEnabled } from '../agents/resource-lanes';
import { refreshAgentModelsFromStore } from '../lib/agent-models';
import {
  BrowserWindow,
  dialog,
  ipcMain,
  type IpcMainInvokeEvent,
  type OpenDialogOptions,
} from 'electron';
import { showRemoteOpenDialogForEvent } from '../lib/dialog-window';
import {
  IPC_CHANNELS,
  toOllamaModelId,
  type ModelRegistrySnapshot,
  type OllamaConfigurationUpdate,
  type OllamaDeleteResult,
  type OllamaInstallProgress,
  type OllamaPullProgress,
  type OllamaState,
} from '@canopy/desktop-shared/types';
import { isUuid } from '@canopy/protocol/uuid';
import {
  agentSessionRuntime,
  destroySessionsByProvider,
} from '@canopy/core-runtime/node/agent/session';
import { isRecord } from '../lib/type-guards';
import { getOllamaService, OllamaModelInUseError } from '../ollama';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  invalidateRendererRuntimePreferencesCache,
  setOllamaDiscoveryProbe,
} from '../lib/preferences-store';
import { registerIpcHandler } from './register';
import type { DesktopIpcCallerResolver } from './file-tree';
import {
  getModelRegistryThroughWorker,
  type WorkerAgentProviderDispatcher,
} from '../agent-providers/model-registry-projection';
import { retryAiGatewayModelCatalog } from '../ai-gateway-models/status';
import {
  broadcastModelRegistryUpdated as broadcastSharedModelRegistryUpdated,
  buildModelRegistrySnapshot,
  getSynchronousModelRegistrySnapshot,
  setModelRegistryBroadcastHandler,
} from '../models/model-registry';
import { sendToWebContents } from '../lib/web-contents-send';

function broadcast(
  getWindow: () => BrowserWindow | null,
  channel: string,
  data: unknown,
): void {
  const win = getWindow();
  if (win && !win.isDestroyed()) {
    sendToWebContents(win.webContents, channel, data);
  }
}

function extractModelName(req: unknown): string {
  if (typeof req === 'string') {
    return req;
  }

  if (isRecord(req) && typeof req.model === 'string') {
    return req.model;
  }

  throw new Error('Model name is required');
}

function broadcastOllamaStatus(
  getWindow: () => BrowserWindow | null,
  state: OllamaState,
): void {
  broadcast(getWindow, IPC_CHANNELS.ollamaStatus, state);
}

function broadcastOllamaPullProgress(
  getWindow: () => BrowserWindow | null,
  progress: OllamaPullProgress,
): void {
  broadcast(getWindow, IPC_CHANNELS.ollamaPullProgress, progress);
}

function broadcastOllamaInstallProgress(
  getWindow: () => BrowserWindow | null,
  progress: OllamaInstallProgress,
): void {
  broadcast(getWindow, IPC_CHANNELS.ollamaInstallProgress, progress);
}

function broadcastModelRegistryUpdated(
  getWindow: () => BrowserWindow | null,
  snapshot: ModelRegistrySnapshot,
): void {
  const windows =
    typeof BrowserWindow.getAllWindows === 'function'
      ? BrowserWindow.getAllWindows()
      : [getWindow()].filter((window): window is BrowserWindow =>
          Boolean(window),
        );
  for (const window of windows) {
    if (!window.isDestroyed()) {
      sendToWebContents(
        window.webContents,
        IPC_CHANNELS.modelRegistryUpdated,
        snapshot,
      );
    }
  }
}

function resolveBrowsedOllamaExecutablePath(filePath: string): string {
  if (process.platform === 'darwin' && filePath.endsWith('.app')) {
    return `${filePath}/Contents/Resources/ollama`;
  }
  if (
    process.platform === 'win32' &&
    !filePath.toLowerCase().endsWith('ollama.exe')
  ) {
    throw new Error('Select the Ollama executable named ollama.exe.');
  }
  return filePath;
}

async function publishRegistryProbe(recheck: boolean): Promise<void> {
  const { notifyModelCatalogChanged } =
    await import('../remote-projection/agent-catalog-compatibility');
  const {
    isProviderSetupWatched,
    publishProviderSetupProjections,
    refreshProviderSetupFacts,
  } = await import('../remote-projection/provider-setup-status');
  // Only a controller's explicit Check again forces a new setup read.
  if (!recheck || !isProviderSetupWatched()) {
    broadcastSharedModelRegistryUpdated();
    await notifyModelCatalogChanged();
    return;
  }
  await notifyModelCatalogChanged();
  if (!(await refreshProviderSetupFacts({ fresh: true })))
    publishProviderSetupProjections();
}

export function registerModelRegistryHandlers(
  getWindow: (() => BrowserWindow | null) | undefined,
  runtime: {
    dispatcher: WorkerAgentProviderDispatcher;
    resolveCaller: DesktopIpcCallerResolver;
  },
): void {
  setOllamaDiscoveryProbe(
    () => getOllamaService().peekInstalledModels() !== undefined,
  );
  setModelRegistryBroadcastHandler((snapshot: ModelRegistrySnapshot) => {
    if (getWindow) {
      invalidateRendererRuntimePreferencesCache();
      broadcastModelRegistryUpdated(getWindow, snapshot);
    }
  });

  ipcMain.on(IPC_CHANNELS.modelRegistryGet, (event) => {
    event.returnValue = getSynchronousModelRegistrySnapshot();
    void buildModelRegistrySnapshot();
  });

  registerIpcHandler(
    IPC_CHANNELS.modelRegistryGet,
    async (
      event,
      request?: {
        probe?: boolean;
        recheck?: boolean;
        antigravityConnectId?: string;
      },
    ) => {
      if (agentResourceContextEnabled()) await refreshAgentModelsFromStore();
      // worker.agent.provider.list; the synchronous bootstrap listener above
      // keeps the direct snapshot (CAN-4121 D13).
      const recheck = request?.recheck === true;
      const connectId = request?.antigravityConnectId;
      return getModelRegistryThroughWorker(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        request?.probe === true,
        recheck,
        () => publishRegistryProbe(recheck),
        request?.probe === true &&
          recheck &&
          typeof connectId === 'string' &&
          isUuid(connectId)
          ? (snapshot): void => {
              if (!event.sender.isDestroyed())
                sendToWebContents(
                  event.sender,
                  IPC_CHANNELS.modelRegistryUpdated,
                  {
                    ...snapshot,
                    antigravityConnectId: connectId,
                  },
                );
            }
          : undefined,
      );
    },
  );

  // The outcome reaches the renderer through the registry broadcast that the
  // catalog status change triggers; this resolves once the attempt finishes.
  registerIpcHandler(
    IPC_CHANNELS.aiGatewayModelCatalogRetry,
    async (): Promise<void> => {
      await retryAiGatewayModelCatalog();
    },
  );
}

/**
 * The Settings Ollama install, shared with App Advisor (CAN-6008). The daemon
 * installs; a moved executable reaches main as `providerModelsChanged`.
 */
export function installOllamaForWindow(
  getWindow: () => BrowserWindow | null,
): Promise<OllamaState> {
  return getOllamaService().install((progress) =>
    broadcastOllamaInstallProgress(getWindow, progress),
  );
}

/**
 * Ends the Ollama sessions the daemon's `providerModelsChanged` names
 * (CAN-9905): those on the model it is about to delete, or every Ollama
 * session after an install moved the executable.
 */
function endOllamaSessions(removedModel: string | undefined): void {
  const ended =
    removedModel === undefined
      ? destroySessionsByProvider('ollama')
      : agentSessionRuntime().destroySessionsByModel(
          toOllamaModelId(removedModel),
        );
  void ended.catch((error: unknown) => {
    logMainProcessWarn('Ending Ollama sessions failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

export function registerOllamaHandlers(
  getWindow: () => BrowserWindow | null,
): void {
  const ollamaService = getOllamaService();
  ollamaService.setBroadcastHandlers({
    status: (state: OllamaState): void =>
      broadcastOllamaStatus(getWindow, state),
    pullProgress: (progress: OllamaPullProgress): void =>
      broadcastOllamaPullProgress(getWindow, progress),
    installProgress: (progress: OllamaInstallProgress): void =>
      broadcastOllamaInstallProgress(getWindow, progress),
    modelRegistryUpdated: (): void => {
      void broadcastSharedModelRegistryUpdated();
    },
    providerModelsChanged: endOllamaSessions,
  });

  registerIpcHandler(IPC_CHANNELS.ollamaGetState, () =>
    ollamaService.getState(),
  );

  registerIpcHandler(IPC_CHANNELS.ollamaRefreshModels, async () => {
    return ollamaService.refreshModels({ allowStart: true });
  });

  registerIpcHandler(
    IPC_CHANNELS.ollamaPullModel,
    async (_event: IpcMainInvokeEvent, req: unknown) => {
      return ollamaService.pullModel(extractModelName(req));
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.ollamaDeleteModel,
    async (
      _event: IpcMainInvokeEvent,
      req: unknown,
    ): Promise<OllamaDeleteResult> => {
      // The daemon checks the saved settings and asks main to end the
      // model's sessions before it deletes it (CAN-9905).
      try {
        const state = await ollamaService.deleteModel(extractModelName(req));
        return { ok: true, state };
      } catch (error) {
        if (!(error instanceof OllamaModelInUseError)) throw error;
        return { ok: false, blockedByPreferences: error.blockedByPreferences };
      }
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.ollamaSetConfiguration,
    async (_event: IpcMainInvokeEvent, update: OllamaConfigurationUpdate) => {
      const state = await ollamaService.setConfiguration(update);
      await destroySessionsByProvider('ollama');
      return state;
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.ollamaTestConnection,
    async (_event: IpcMainInvokeEvent, req?: unknown) => {
      const port =
        isRecord(req) && typeof req.port === 'number' ? req.port : undefined;
      return ollamaService.testConnection(port, {
        background: isRecord(req) && req.background === true,
        includeInstalledModels:
          isRecord(req) && req.includeInstalledModels === true,
      });
    },
  );

  registerIpcHandler(IPC_CHANNELS.ollamaRedetectInstallation, async () => {
    const before = await ollamaService.getState();
    const state = await ollamaService.redetectInstallation({ force: true });
    if (
      state.installation.ready !== before.installation.ready ||
      state.installation.path !== before.installation.path ||
      state.installation.version !== before.installation.version
    ) {
      await destroySessionsByProvider('ollama');
    }
    return state;
  });

  registerIpcHandler(IPC_CHANNELS.ollamaBrowseInstallation, async (event) => {
    const win = getWindow();
    const dialogOptions: OpenDialogOptions = {
      title: 'Select Ollama',
      properties:
        process.platform === 'darwin'
          ? ['openFile', 'openDirectory']
          : ['openFile'],
      filters:
        process.platform === 'win32'
          ? [{ name: 'Ollama executable', extensions: ['exe'] }]
          : [],
    };
    const result =
      (await showRemoteOpenDialogForEvent(event, dialogOptions)) ??
      (win
        ? await dialog.showOpenDialog(win, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions));
    if (result.canceled || result.filePaths.length === 0) {
      return ollamaService.getState();
    }
    const executablePath = resolveBrowsedOllamaExecutablePath(
      result.filePaths[0],
    );
    const state = await ollamaService.setExecutablePath(executablePath);
    if (
      state.installation.ready &&
      state.installation.path === executablePath
    ) {
      await destroySessionsByProvider('ollama');
    }
    return state;
  });

  registerIpcHandler(IPC_CHANNELS.ollamaInstall, () =>
    installOllamaForWindow(getWindow),
  );
}
