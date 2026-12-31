import { agentResourceContextEnabled } from '../agents/resource-lanes';
import {
  noteWindowsTold,
  refreshAgentModelsOrRecover,
  withCurrentAgents,
} from '../lib/agent-models';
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
import { remoteBridgeRemovalCheck } from '../remote-control/host/removal-authorization';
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
  let failure: Error | undefined;
  for (const window of windows) {
    try {
      if (!window.isDestroyed())
        sendToWebContents(
          window.webContents,
          IPC_CHANNELS.modelRegistryUpdated,
          snapshot,
        );
    } catch (thrown) {
      failure ??= thrown instanceof Error ? thrown : new Error(String(thrown));
    }
  }
  if (failure) throw failure;
}

async function publishRegistryProbe(recheck: boolean): Promise<void> {
  const { notifyModelCatalogChanged } =
    await import('../remote-projection/agent-catalog-compatibility');
  const {
    isProviderSetupWatched,
    publishProviderSetupProjections,
    refreshProviderSetupFacts,
  } = await import('../remote-projection/provider-setup-status');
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
      noteWindowsTold();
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
      if (agentResourceContextEnabled()) {
        const refreshed = await refreshAgentModelsOrRecover(
          broadcastSharedModelRegistryUpdated,
        );
        if (!refreshed.ok) throw refreshed.error;
      }
      const recheck = request?.recheck === true;
      const connectId = request?.antigravityConnectId;
      return withCurrentAgents(
        await getModelRegistryThroughWorker(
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
        ),
      );
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.aiGatewayModelCatalogRetry,
    async (): Promise<void> => {
      await retryAiGatewayModelCatalog();
    },
  );
}

export function installOllamaForWindow(
  getWindow: () => BrowserWindow | null,
): Promise<OllamaState> {
  return getOllamaService().install((progress) =>
    broadcastOllamaInstallProgress(getWindow, progress),
  );
}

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
      event: IpcMainInvokeEvent,
      req: unknown,
    ): Promise<OllamaDeleteResult> => {
      const assertCanRemove = remoteBridgeRemovalCheck(event.sender);
      assertCanRemove?.();
      try {
        const state = await ollamaService.deleteModel(
          extractModelName(req),
          assertCanRemove,
        );
        return { ok: true, state };
      } catch (error) {
        if (!(error instanceof OllamaModelInUseError)) throw error;
        return { ok: false, blockedByPreferences: error.blockedByPreferences };
      }
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.ollamaSetConfiguration,
    (_event: IpcMainInvokeEvent, update: OllamaConfigurationUpdate) =>
      ollamaService.setConfiguration(update),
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

  registerIpcHandler(IPC_CHANNELS.ollamaRedetectInstallation, () =>
    ollamaService.redetectInstallation({ force: true }),
  );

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
    return ollamaService.setExecutablePath(result.filePaths[0]);
  });

  registerIpcHandler(IPC_CHANNELS.ollamaInstall, () =>
    installOllamaForWindow(getWindow),
  );
}
