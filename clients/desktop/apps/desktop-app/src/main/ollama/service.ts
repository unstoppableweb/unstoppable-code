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

// ---------------------------------------------------------------------------
// Electron main's view of the local Ollama server (CAN-9909 P1).
//
// core-daemon is the one writer of the managed `ollama serve` process, its
// port and the model cache (`core.ollama.*`). This module keeps the service
// API main's callers already use, and holds only a read mirror: the last
// state the daemon reported, which feeds the synchronous readers (the model
// registry, the Ollama-only default, billing readiness) and main's model
// list. It also keeps what only main can do: the build's Ollama gate, the
// window broadcasts, provider-connection analytics and Remote Control's deny
// registry for the managed server's port and process (CAN-7679).
// ---------------------------------------------------------------------------

/**
 * Where the daemon's installer downloads Ollama from, for the local-only
 * egress check main makes before it asks for an install.
 */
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
  /** The daemon's `providerModelsChanged` (CAN-9905): main ends sessions. */
  providerModelsChanged?: (removedModel: string | undefined) => void;
}

/** The daemon refused a delete: saved settings still use the model. */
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
  /**
   * Cache-only read of the installed models for billing readiness and the
   * Ollama-only default. `undefined` until the daemon's first answer; `[]`
   * when Ollama is unsupported, or in managed mode without a validated
   * executable. Never probes the server.
   */
  peekInstalledModels(): OllamaModelEntry[] | undefined;
  broadcastModelRegistryUpdated(): void;
  setBroadcastHandlers(handlers: OllamaBroadcastHandlers): void;
  refreshModels(opts?: { allowStart?: boolean }): Promise<OllamaState>;
  pullModel(rawModelId: unknown): Promise<OllamaState>;
  deleteModel(rawModelId: unknown): Promise<OllamaState>;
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
  shutdown(reason: 'port-changed' | 'app-quit'): Promise<void>;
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

/** The daemon's refusal as main's callers have always seen it. */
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

/** The daemon's state in main's types; the wire schema mirrors them. */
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
  private stopEvents: (() => void) | null = null;
  private initialization: Promise<void> | null = null;
  /** Remote Control's deny registry for the configured managed port. */
  private reservedPort: { port: number; release: () => void } | null = null;
  /**
   * Each managed server the daemon reported running, by process id: its
   * process and its port stay in the deny registry until the daemon reports
   * its exit, whatever the configured port is by then (CAN-7679).
   */
  private readonly managedProcesses = new Map<number, () => void>();
  /**
   * One set per state read in flight: the process ids a `managedProcess`
   * fact touched meanwhile, whose newer fact the read's snapshot must not
   * override.
   */
  private readonly processReads = new Set<Set<number>>();
  /** Whether `core.ollama.events` is attached, so the mirror is live. */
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
      // Startup waits here: a daemon that is not up yet leaves the mirror
      // empty (`peekInstalledModels()` stays undefined) until the events
      // stream attaches and reads the state.
      logMainProcessWarn('Ollama state is not available yet', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private followEvents(): void {
    if (this.stopEvents) return;
    this.stopEvents = followOllamaEventsOnDaemon({
      onItem: (item) => this.onEvent(item),
      // A (re)attached stream starts live: read the state it may have missed,
      // and tell the model registry when the model list changed meanwhile.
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

  /**
   * Brings the deny registry in line with the managed servers the daemon
   * reports live (CAN-7679), for start and exit facts missed while the
   * events stream was detached or the daemon restarted. A process a fact
   * touched during the read keeps what that newer fact said.
   */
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

  /** Remote Control denies this managed server's process and port. */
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

  /** Records a state the daemon reported; the stream's status also broadcasts. */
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

  /**
   * Remote Control never tunnels to the managed server (CAN-7679): main
   * holds the configured managed port from every state it reads, and the
   * daemon's process facts add the process.
   */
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
        this.broadcasts.pullProgress?.(item.progress);
        return;
      case 'installProgress':
        for (const listener of Array.from(this.installListeners)) {
          try {
            listener(item.progress);
          } catch {
            // A failing progress listener never stops the others.
          }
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
      // A read only: while the daemon can't answer, readiness checks see the
      // last state it reported. Nothing runs or is written in process.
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
    // Without the stream, this write's status and model-list events are
    // missed: read the whole state (installed models included) now.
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

  /**
   * Runs a call that may start the managed server (CAN-7679). Before it is
   * sent, main reserves the exact managed port it read from the daemon, for
   * the call's whole run, and sends that port; the daemon starts a server
   * only on it, so Remote Control denies the listener from before it binds.
   * Without a state read yet, main reads one first and sends nothing when it
   * can't. A daemon whose port moved refuses with nothing started; main then
   * reads the state, reserves the port it names and sends once more.
   */
  private async withReservedPort(
    operation: string,
    send: (reservedPort: number | null) => Promise<CoreOllamaSnapshot['state']>,
  ): Promise<CoreOllamaSnapshot['state']> {
    if (!this.snapshot) await this.readSnapshot();
    for (let attempt = 0; ; attempt += 1) {
      // After app quit began, neither the first send nor the retry after the
      // state re-read reserves a port or sends (Run 6 R6-E).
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

  pullModel(rawModelId: unknown): Promise<OllamaState> {
    const model = normalizeModelName(rawModelId);
    return this.write(() =>
      this.withReservedPort('core.ollama.model.install', (reservedPort) =>
        instructOllamaOnDaemon('core.ollama.model.install', {
          model,
          reservedPort,
        }),
      ),
    );
  }

  deleteModel(rawModelId: unknown): Promise<OllamaState> {
    const model = normalizeModelName(rawModelId);
    return this.write(() =>
      this.withReservedPort('core.ollama.model.remove', (reservedPort) =>
        instructOllamaOnDaemon('core.ollama.model.remove', {
          model,
          reservedPort,
        }),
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
    // The daemon does not run main's socket egress guard, so a local-only or
    // self-host build that doesn't allow the download host refuses here,
    // before anything is sent.
    const installerUrl = OLLAMA_INSTALLER_URLS[hostPlatformOperatingSystem()];
    const blocked = installerUrl
      ? await localOnlyBlockedHost(installerUrl)
      : null;
    if (blocked !== null)
      throw new Error(
        `This local-only build blocks ${blocked}. Add it to allowedHosts in local-only.json, then try again.`,
      );
    if (onProgress) this.installListeners.add(onProgress);
    try {
      return await this.write(() =>
        instructOllamaOnDaemon('core.ollama.install', {}),
      );
    } finally {
      if (onProgress) this.installListeners.delete(onProgress);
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

  /**
   * App quit stops the managed server, as before (Ruling 19:45 R6). A daemon
   * that can't take it has nothing main could stop in process.
   */
  async shutdown(reason: 'port-changed' | 'app-quit'): Promise<void> {
    if (reason !== 'app-quit') return;
    // Synchronous, before any await: a start-capable call in flight (a
    // port-not-reserved retry waiting on its state re-read) sends nothing
    // once quit began (Run 6 R6-E).
    markOllamaQuitting();
    if (!isOllamaSupportedOnPlatform()) return;
    this.stopEvents?.();
    this.stopEvents = null;
    this.eventsAttached = false;
    try {
      await instructOllamaOnDaemon('core.ollama.shutdown', {
        reason: 'app-quit',
      });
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
