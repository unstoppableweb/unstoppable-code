import {
  DEFAULT_OLLAMA_SERVER_PORT,
  OLLAMA_SERVER_UNAVAILABLE_ERROR_CODE,
  OLLAMA_SERVER_UNAVAILABLE_ERROR_NAME,
  initOllamaModels,
  type OllamaConfigurationUpdate,
  type OllamaConnectionTestOptions,
  type OllamaConnectionTestResult,
  type OllamaInstallProgress,
  type OllamaInstallationStatus,
  type OllamaModelEntry,
  type OllamaPullProgress,
  type OllamaState,
} from '@canopy/desktop-shared/types';
import { isOllamaSupportedOnPlatform } from '@canopy/desktop-shared/platform-capabilities';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type {
  CoreOllamaEventsItem,
  CoreOllamaSnapshot,
} from '@canopy/protocol/canopy-core';
import {
  observeProviderConnection,
  recordProviderConnectionFailure,
} from '../lib/provider-connection-events';
import {
  registerCanopyProcess,
  reserveLoopbackPort,
} from '../lib/loopback-listeners';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { localOnlyBlockedHost } from '../local-only/egress-policy';
import {
  OllamaDaemonRefusal,
  OllamaDaemonUnavailableError,
  OllamaDaemonUnconfirmedError,
  OLLAMA_QUITTING_CODE,
  assertOllamaStartAllowed,
  followOllamaEventsOnDaemon,
  instructOllamaOnDaemon,
  markOllamaQuitting,
  queryOllamaOnDaemon,
} from './daemon-ollama-route';

const OLLAMA_INSTALLER_URLS: Partial<Record<PlatformOperatingSystem, string>> =
  {
    darwin: 'https://ollama.com/download/Ollama-darwin.zip',
    win32: 'https://ollama.com/download/OllamaSetup.exe',
  };

export const OLLAMA_UNSUPPORTED_PLATFORM_MESSAGE =
  "Ollama isn't available on this platform.";

export class OllamaServerUnavailableError extends Error {
  public readonly code = OLLAMA_SERVER_UNAVAILABLE_ERROR_CODE;

  public constructor(message: string) {
    super(message);
    this.name = OLLAMA_SERVER_UNAVAILABLE_ERROR_NAME;
  }
}

type EnsureReason =
  | 'chat'
  | 'helper'
  | 'pipeline'
  | 'settings-refresh'
  | 'pull'
  | 'delete';

interface OllamaBroadcastHandlers {
  status?: (state: OllamaState) => void;
  pullProgress?: (progress: OllamaPullProgress) => void;
  installProgress?: (progress: OllamaInstallProgress) => void;
  modelRegistryUpdated?: () => void;
  providerModelsChanged?: (removedModel: string | undefined) => void;
}

export class OllamaModelInUseError extends Error {
  constructor(
    message: string,
    readonly blockedByPreferences: string[],
  ) {
    super(message);
    this.name = 'OllamaModelInUseError';
  }
}

function blockedByPreferences(details: unknown): string[] {
  const uses =
    typeof details === 'object' && details !== null
      ? (details as { blockedByPreferences?: unknown }).blockedByPreferences
      : undefined;
  return Array.isArray(uses)
    ? uses.filter((use): use is string => typeof use === 'string')
    : [];
}

export interface OllamaService {
  initialize(): Promise<void>;
  getState(): Promise<OllamaState>;
  getCachedModels(): OllamaModelEntry[];
  peekInstalledModels(): OllamaModelEntry[] | undefined;
  broadcastModelRegistryUpdated(): void;
  setBroadcastHandlers(handlers: OllamaBroadcastHandlers): void;
  refreshModels(opts?: { allowStart?: boolean }): Promise<OllamaState>;
  pullModel(rawModelId: unknown): Promise<OllamaState>;
  deleteModel(
    rawModelId: unknown,
    assertCanRemove?: () => void,
  ): Promise<OllamaState>;
  setConfiguration(update: OllamaConfigurationUpdate): Promise<OllamaState>;
  redetectInstallation(options?: { force?: boolean }): Promise<OllamaState>;
  setExecutablePath(path: string): Promise<OllamaState>;
  install(
    onProgress?: (progress: OllamaInstallProgress) => void,
  ): Promise<OllamaState>;
  testConnection(
    port?: number,
    options?: OllamaConnectionTestOptions,
  ): Promise<OllamaConnectionTestResult>;
  handleUserEnvironmentChanged(): Promise<void>;
  ensureServerRunning(reason: EnsureReason): Promise<void>;
  shutdown(reason: 'app-quit'): Promise<void>;
  assertInstalled(rawModelId: unknown): Promise<void>;
  assertAnthropicCompatibleApi(): Promise<void>;
  assertResponsesCompatibleApi(): Promise<void>;
}

function buildOllamaHost(port: number): string {
  return `http://127.0.0.1:${String(port)}`;
}

export function buildClaudeCompatibleOllamaEnv(
  port: number,
): Record<string, string> {
  return {
    ANTHROPIC_AUTH_TOKEN: 'ollama',
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_BASE_URL: buildOllamaHost(port),
  };
}

function assertOllamaEnabled(): void {
  if (!isOllamaSupportedOnPlatform()) {
    throw new Error(OLLAMA_UNSUPPORTED_PLATFORM_MESSAGE);
  }
}

function normalizeModelName(rawModelId: unknown): string {
  if (typeof rawModelId !== 'string') throw new Error('Model name is required');
  const model = rawModelId.trim();
  if (model.length === 0) throw new Error('Model name is required');
  return model;
}

function rethrow(error: unknown): never {
  if (error instanceof OllamaDaemonRefusal) {
    if (
      error.refusalCode === 'core.ollama.serverUnavailable' ||
      error.refusalCode === 'core.ollama.portNotReserved' ||
      error.refusalCode === OLLAMA_QUITTING_CODE
    )
      throw new OllamaServerUnavailableError(error.message);
    if (error.refusalCode === 'core.ollama.modelInUse')
      throw new OllamaModelInUseError(
        error.message,
        blockedByPreferences(error.details),
      );
    throw new Error(error.message);
  }
  throw error;
}

function unsupportedState(): OllamaState {
  const installation: OllamaInstallationStatus = {
    platform: hostPlatformOperatingSystem(),
    ready: false,
    path: null,
    version: null,
    source: 'not-found',
    checkedAt: new Date().toISOString(),
    automaticInstallSupported: false,
    error: OLLAMA_UNSUPPORTED_PLATFORM_MESSAGE,
  };
  return {
    port: DEFAULT_OLLAMA_SERVER_PORT,
    status: 'stopped',
    models: [],
    mode: 'managed',
    installation,
  };
}

function cloneModels(models: readonly OllamaModelEntry[]): OllamaModelEntry[] {
  return structuredClone([...models]);
}

function fromWire(state: CoreOllamaSnapshot['state']): OllamaState {
  return state as OllamaState;
}

class DaemonOllamaService implements OllamaService {
  private snapshot: {
    state: OllamaState;
    installedModels: OllamaModelEntry[] | null;
  } | null = null;
  private broadcasts: OllamaBroadcastHandlers = {};
  private readonly installListeners = new Set<
    (progress: OllamaInstallProgress) => void
  >();
  private readonly pullListeners = new Set<
    (progress: OllamaPullProgress) => void
  >();
  private stopEvents: (() => void) | null = null;
  private initialization: Promise<void> | null = null;
  private reservedPort: { port: number; release: () => void } | null = null;
  private readonly managedProcesses = new Map<number, () => void>();
  private readonly processReads = new Set<Set<number>>();
  private eventsAttached = false;

  initialize(): Promise<void> {
    if (!this.initialization) {
      const pending = this.initializeImpl();
      this.initialization = pending;
      void pending.catch((): void => {
        if (this.initialization === pending) this.initialization = null;
      });
    }
    return this.initialization;
  }

  private async initializeImpl(): Promise<void> {
    if (!isOllamaSupportedOnPlatform()) {
      this.apply({ state: unsupportedState(), installedModels: [] }, false);
      return;
    }
    this.followEvents();
    try {
      await this.readSnapshot();
    } catch (error) {
      logMainProcessWarn('Ollama state is not available yet', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private followEvents(): void {
    if (this.stopEvents) return;
    this.stopEvents = followOllamaEventsOnDaemon({
      onItem: (item) => this.onEvent(item),
      onAttached: () => {
        this.eventsAttached = true;
        const before = JSON.stringify(this.snapshot?.state.models ?? null);
        void this.readSnapshot(true)
          .then((state) => {
            if (JSON.stringify(state.models) !== before)
              this.broadcastModelRegistryUpdated();
          })
          .catch((error: unknown) => {
            logMainProcessWarn('Ollama state read failed after reattach', {
              error: error instanceof Error ? error.message : String(error),
            });
          });
      },
      onDetached: () => {
        this.eventsAttached = false;
      },
    });
  }

  private async readSnapshot(broadcast = false): Promise<OllamaState> {
    const touched = new Set<number>();
    this.processReads.add(touched);
    try {
      const snapshot = await queryOllamaOnDaemon('core.ollama.state.get', {});
      this.processReads.delete(touched);
      if (snapshot.managedProcesses)
        this.reconcileManagedProcesses(snapshot.managedProcesses, touched);
      return this.apply(
        {
          state: fromWire(snapshot.state),
          installedModels: snapshot.installedModels,
        },
        broadcast,
      );
    } catch (error) {
      rethrow(error);
    } finally {
      this.processReads.delete(touched);
    }
  }

  private reconcileManagedProcesses(
    live: readonly { pid: number; port: number }[],
    touched: ReadonlySet<number>,
  ): void {
    const ports = new Map(live.map(({ pid, port }) => [pid, port]));
    for (const [pid, port] of ports)
      if (!touched.has(pid)) this.holdManagedProcess(pid, port);
    for (const pid of Array.from(this.managedProcesses.keys()))
      if (!touched.has(pid) && !ports.has(pid)) this.releaseManagedProcess(pid);
  }

  private holdManagedProcess(pid: number, port: number): void {
    if (this.managedProcesses.has(pid)) return;
    const forgetProcess = registerCanopyProcess(pid);
    const releasePort = reserveLoopbackPort(port);
    this.managedProcesses.set(pid, () => {
      forgetProcess();
      releasePort();
    });
  }

  private releaseManagedProcess(pid: number): void {
    this.managedProcesses.get(pid)?.();
    this.managedProcesses.delete(pid);
  }

  private apply(
    snapshot: {
      state: OllamaState;
      installedModels: OllamaModelEntry[] | null;
    },
    broadcast: boolean,
  ): OllamaState {
    this.snapshot = {
      state: structuredClone(snapshot.state),
      installedModels: snapshot.installedModels
        ? cloneModels(snapshot.installedModels)
        : null,
    };
    initOllamaModels(cloneModels(snapshot.state.models));
    this.holdManagedPort(snapshot.state);
    if (broadcast) this.broadcasts.status?.(structuredClone(snapshot.state));
    return structuredClone(snapshot.state);
  }

  private applyState(state: CoreOllamaSnapshot['state']): OllamaState {
    return this.apply(
      {
        state: fromWire(state),
        installedModels: this.snapshot?.installedModels ?? null,
      },
      false,
    );
  }

  private holdManagedPort(state: OllamaState): void {
    const port = state.mode === 'managed' ? state.port : null;
    if (this.reservedPort?.port === port) return;
    this.reservedPort?.release();
    this.reservedPort =
      port === null ? null : { port, release: reserveLoopbackPort(port) };
  }

  private onEvent(item: CoreOllamaEventsItem): void {
    switch (item.kind) {
      case 'status':
        this.apply(
          {
            state: fromWire(item.snapshot.state),
            installedModels: item.snapshot.installedModels,
          },
          true,
        );
        return;
      case 'pullProgress':
        for (const listener of Array.from(this.pullListeners))
          listener(item.progress);
        this.broadcasts.pullProgress?.(item.progress);
        return;
      case 'installProgress':
        for (const listener of Array.from(this.installListeners)) {
          try {
            listener(item.progress);
          } catch {}
        }
        return;
      case 'modelRegistryUpdated':
        this.broadcastModelRegistryUpdated();
        return;
      case 'connectionObserved':
        observeProviderConnection({
          provider: 'ollama',
          connectionMethod: item.connectionMethod,
          fingerprint: item.fingerprint,
          via: item.via,
          baselineOnly: item.baselineOnly,
        });
        return;
      case 'connectionFailed':
        recordProviderConnectionFailure(
          'ollama',
          item.connectionMethod,
          item.failureReason,
        );
        return;
      case 'providerModelsChanged':
        this.broadcasts.providerModelsChanged?.(item.removedModel);
        return;
      case 'managedProcess': {
        if (item.pid === null) return;
        for (const touched of this.processReads) touched.add(item.pid);
        if (item.running) this.holdManagedProcess(item.pid, item.port);
        else this.releaseManagedProcess(item.pid);
        return;
      }
    }
  }

  setBroadcastHandlers(handlers: OllamaBroadcastHandlers): void {
    this.broadcasts = handlers;
  }

  async getState(): Promise<OllamaState> {
    if (!isOllamaSupportedOnPlatform()) {
      await this.initialize();
      return structuredClone(this.snapshot?.state ?? unsupportedState());
    }
    this.followEvents();
    try {
      return await this.readSnapshot();
    } catch (error) {
      if (
        this.snapshot &&
        (error instanceof OllamaDaemonUnavailableError ||
          error instanceof OllamaDaemonUnconfirmedError)
      )
        return structuredClone(this.snapshot.state);
      throw error;
    }
  }

  getCachedModels(): OllamaModelEntry[] {
    return cloneModels(this.snapshot?.state.models ?? []);
  }

  peekInstalledModels(): OllamaModelEntry[] | undefined {
    const installed = this.snapshot?.installedModels;
    return installed ? cloneModels(installed) : undefined;
  }

  broadcastModelRegistryUpdated(): void {
    this.broadcasts.modelRegistryUpdated?.();
  }

  private async write(
    run: () => Promise<CoreOllamaSnapshot['state']>,
  ): Promise<OllamaState> {
    assertOllamaEnabled();
    this.followEvents();
    const before = JSON.stringify(this.snapshot?.state.models ?? null);
    let state: OllamaState;
    try {
      state = this.applyState(await run());
    } catch (error) {
      rethrow(error);
    }
    if (this.eventsAttached) return state;
    try {
      state = await this.readSnapshot(true);
      if (JSON.stringify(state.models) !== before)
        this.broadcastModelRegistryUpdated();
    } catch (error) {
      logMainProcessWarn('Ollama state read failed after a change', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return state;
  }

  private async withReservedPort(
    operation: string,
    send: (reservedPort: number | null) => Promise<CoreOllamaSnapshot['state']>,
  ): Promise<CoreOllamaSnapshot['state']> {
    if (!this.snapshot) await this.readSnapshot();
    for (let attempt = 0; ; attempt += 1) {
      assertOllamaStartAllowed(operation);
      const port = this.reservedPort?.port ?? null;
      const release = port === null ? undefined : reserveLoopbackPort(port);
      try {
        return await send(port);
      } catch (error) {
        if (
          attempt > 0 ||
          !(error instanceof OllamaDaemonRefusal) ||
          error.refusalCode !== 'core.ollama.portNotReserved'
        )
          throw error;
      } finally {
        release?.();
      }
      await this.readSnapshot();
    }
  }

  refreshModels(opts?: { allowStart?: boolean }): Promise<OllamaState> {
    return this.write(() =>
      this.withReservedPort('core.ollama.models.refresh', (reservedPort) =>
        instructOllamaOnDaemon('core.ollama.models.refresh', {
          allowStart: opts?.allowStart === true,
          reservedPort,
        }),
      ),
    );
  }

  async pullModel(rawModelId: unknown): Promise<OllamaState> {
    const model = normalizeModelName(rawModelId);
    let last: OllamaPullProgress | null = null;
    const watch = (progress: OllamaPullProgress): void => {
      if (progress.model === model) last = progress;
    };
    const end = (error?: string): void => {
      const shown = ((): OllamaPullProgress | null => last)();
      if (shown && !shown.done)
        this.broadcasts.pullProgress?.({
          ...shown,
          done: true,
          ...(error !== undefined ? { error } : {}),
        });
    };
    this.pullListeners.add(watch);
    try {
      const state = await this.write(() =>
        this.withReservedPort('core.ollama.model.install', (reservedPort) =>
          instructOllamaOnDaemon('core.ollama.model.install', {
            model,
            reservedPort,
          }),
        ),
      );
      end();
      return state;
    } catch (error) {
      end(error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.pullListeners.delete(watch);
    }
  }

  deleteModel(
    rawModelId: unknown,
    assertCanRemove?: () => void,
  ): Promise<OllamaState> {
    const model = normalizeModelName(rawModelId);
    return this.write(() =>
      this.withReservedPort('core.ollama.model.remove', (reservedPort) =>
        instructOllamaOnDaemon(
          'core.ollama.model.remove',
          { model, reservedPort },
          assertCanRemove,
        ),
      ),
    );
  }

  setConfiguration(update: OllamaConfigurationUpdate): Promise<OllamaState> {
    return this.write(() =>
      instructOllamaOnDaemon('core.ollama.configuration.set', {
        mode: update.mode,
        port: update.port,
      }),
    );
  }

  redetectInstallation(options?: { force?: boolean }): Promise<OllamaState> {
    return this.write(() =>
      instructOllamaOnDaemon('core.ollama.installation.detect', {
        force: options?.force === true,
      }),
    );
  }

  setExecutablePath(path: string): Promise<OllamaState> {
    return this.write(() =>
      instructOllamaOnDaemon('core.ollama.executablePath.set', { path }),
    );
  }

  async install(
    onProgress?: (progress: OllamaInstallProgress) => void,
  ): Promise<OllamaState> {
    const installerUrl = OLLAMA_INSTALLER_URLS[hostPlatformOperatingSystem()];
    const blocked = installerUrl
      ? await localOnlyBlockedHost(installerUrl)
      : null;
    if (blocked !== null)
      throw new Error(
        `This local-only build blocks ${blocked}. Add it to allowedHosts in local-only.json, then try again.`,
      );
    let running = false;
    const watch = (progress: OllamaInstallProgress): void => {
      running = progress.phase !== 'success' && progress.phase !== 'failure';
      onProgress?.(progress);
    };
    const end = (error: string | undefined): void => {
      if (!running) return;
      watch(
        error === undefined
          ? { phase: 'success', message: 'Ollama was installed successfully.' }
          : {
              phase: 'failure',
              message: 'Ollama installation could not be completed.',
              error,
            },
      );
    };
    this.installListeners.add(watch);
    try {
      const state = await this.write(() =>
        instructOllamaOnDaemon('core.ollama.install', {}),
      );
      end(
        state.installation.ready
          ? undefined
          : (state.installation.error ?? 'Ollama is not installed.'),
      );
      return state;
    } catch (error) {
      end(error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.installListeners.delete(watch);
    }
  }

  async testConnection(
    port?: number,
    options?: OllamaConnectionTestOptions,
  ): Promise<OllamaConnectionTestResult> {
    assertOllamaEnabled();
    try {
      return await queryOllamaOnDaemon('core.ollama.connection.test', {
        ...(port !== undefined ? { port } : {}),
        background: options?.background === true,
        includeInstalledModels: options?.includeInstalledModels === true,
      });
    } catch (error) {
      rethrow(error);
    }
  }

  async handleUserEnvironmentChanged(): Promise<void> {
    if (!isOllamaSupportedOnPlatform()) return;
    await this.write(() =>
      instructOllamaOnDaemon('core.ollama.environment.refresh', {}),
    );
  }

  private async prepare(params: {
    ensureRunning: EnsureReason | null;
    api: 'anthropic' | 'responses' | null;
    installedModel: string | null;
  }): Promise<void> {
    await this.write(() =>
      this.withReservedPort('core.ollama.server.prepare', (reservedPort) =>
        instructOllamaOnDaemon('core.ollama.server.prepare', {
          ...params,
          reservedPort,
        }),
      ),
    );
  }

  ensureServerRunning(reason: EnsureReason): Promise<void> {
    return this.prepare({
      ensureRunning: reason,
      api: null,
      installedModel: null,
    });
  }

  assertInstalled(rawModelId: unknown): Promise<void> {
    return this.prepare({
      ensureRunning: null,
      api: null,
      installedModel: normalizeModelName(rawModelId),
    });
  }

  assertAnthropicCompatibleApi(): Promise<void> {
    return this.prepare({
      ensureRunning: null,
      api: 'anthropic',
      installedModel: null,
    });
  }

  assertResponsesCompatibleApi(): Promise<void> {
    return this.prepare({
      ensureRunning: null,
      api: 'responses',
      installedModel: null,
    });
  }

  async shutdown(reason: 'app-quit'): Promise<void> {
    markOllamaQuitting();
    if (!isOllamaSupportedOnPlatform()) return;
    this.stopEvents?.();
    this.stopEvents = null;
    this.eventsAttached = false;
    if (this.snapshot === null) return;
    try {
      await instructOllamaOnDaemon('core.ollama.shutdown', { reason });
    } catch (error) {
      logMainProcessWarn('Ollama shutdown was not confirmed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

const ollamaServiceSingleton = new DaemonOllamaService();

export function getOllamaService(): OllamaService {
  return ollamaServiceSingleton;
}
