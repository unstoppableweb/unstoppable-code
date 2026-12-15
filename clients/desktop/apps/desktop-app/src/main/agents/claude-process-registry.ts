import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { configureClaudeProcessRegistry } from '@canopy/execution-engine/node/agent-host/process/claude-process-registry';
import {
  CORE_AGENT_PROCESS_PIDS_GRANTS,
  CORE_AGENT_PROCESS_PIDS_MAX,
  CoreAgentProcessPidsReplaceParamsSchema,
  type CanopyCallerDescriptor,
  type CoreAgentProcessPidsListResult,
  type CoreAgentProcessPidsReplaceParams,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { getDataDir, isSameDataRoot } from '../lib/paths';

/*
 * Electron main's PID records for the Claude CLIs and Codex app-servers it
 * spawns (CAN-9909) live on core-daemon, the files' single writer. Main lists
 * its previous run's records and replaces its own slice with typed records;
 * it never opens the files. The execution engine's registries keep their
 * text store, so this adapter reads and writes their version 1 text locally.
 *
 * Unavailable daemon: the read rejects, so the registry treats the previous
 * run as empty and reaps nothing; a write fails and the next registration
 * writes the newest set. There is no direct-file fallback.
 */

/** Every desktop platform routes; nothing here is POSIX-only. */
export const DAEMON_PROCESS_PIDS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export type DaemonProcessPidRegistry =
  CoreAgentProcessPidsReplaceParams['registry'];

/**
 * Bounds each call, launch included, so a stalled daemon never holds startup
 * recovery for long; a cold daemon start fits inside it, so the startup reap
 * still runs.
 */
export const DAEMON_PROCESS_PIDS_CALL_TIMEOUT_MS = 30_000;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonProcessPids(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null &&
    DAEMON_PROCESS_PIDS_PLATFORMS[platform] &&
    !getElectronDaemonHealth().isLatched()
  );
}

/**
 * One owner for every PID call: the connection service reuses a caller's
 * session only for the same owner signal and closes it for another, so a
 * per-call owner would cancel the other registry's call in flight.
 */
const owner = new AbortController();

function withinCallBound<T>(
  pending: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void =>
      reject(new Error('core-daemon did not answer the PID call in time.'));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

async function onDaemon<T>(
  run: (
    client: Awaited<
      ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
    >['client'],
    signal: AbortSignal,
  ) => Promise<T>,
): Promise<T> {
  if (!selectDaemonProcessPids())
    throw new Error('PID records are not routed to core-daemon on this host.');
  const context = await getElectronDaemonFilesContext();
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir())))
    throw new Error('core-daemon serves another data root.');
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:process-pids',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_AGENT_PROCESS_PIDS_GRANTS.host],
  };
  // The bound applies to this call alone, never to the shared session.
  const signal = AbortSignal.any([
    owner.signal,
    AbortSignal.timeout(DAEMON_PROCESS_PIDS_CALL_TIMEOUT_MS),
  ]);
  const { client } = await withinCallBound(
    getElectronDaemonConnections().get(caller, owner.signal),
    signal,
  );
  return run(client, signal);
}

/** The registries' version 1 text for main's slice. */
export function processPidText(result: CoreAgentProcessPidsListResult): string {
  return JSON.stringify(
    result.registry === 'claude_cli'
      ? { version: 1, processes: result.processes }
      : { version: 1, pids: result.pids },
  );
}

/**
 * The typed records in a registry's version 1 text. The registries write
 * only valid records; anything else is refused here, before any send.
 */
export function processPidReplaceParams(
  registry: DaemonProcessPidRegistry,
  text: string,
): CoreAgentProcessPidsReplaceParams {
  const parsed: unknown = JSON.parse(text);
  const body =
    typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : {};
  return CoreAgentProcessPidsReplaceParamsSchema.parse(
    registry === 'claude_cli'
      ? { registry, processes: body.processes }
      : { registry, pids: body.pids },
  );
}

function listPrevious(
  registry: DaemonProcessPidRegistry,
): Promise<CoreAgentProcessPidsListResult> {
  return onDaemon((client, signal) =>
    client.query('core.agent.processPids.list', { registry }, { signal }),
  );
}

/**
 * Adds the previous run's records this run could not reap to a replacement,
 * this run's own records first; a PID this run recorded again keeps its new
 * record. The bound is the protocol's.
 */
function withCarried(
  params: CoreAgentProcessPidsReplaceParams,
  carried: CoreAgentProcessPidsListResult,
): CoreAgentProcessPidsReplaceParams {
  if (params.registry === 'claude_cli' && carried.registry === 'claude_cli') {
    const own = new Set(params.processes.map(({ pid }) => pid));
    return {
      ...params,
      processes: [
        ...params.processes,
        ...carried.processes.filter(({ pid }) => !own.has(pid)),
      ].slice(0, CORE_AGENT_PROCESS_PIDS_MAX),
    };
  }
  if (
    params.registry === 'codex_app_server' &&
    carried.registry === 'codex_app_server'
  ) {
    const own = new Set(params.pids);
    return {
      ...params,
      pids: [
        ...params.pids,
        ...carried.pids.filter((pid) => !own.has(pid)),
      ].slice(0, CORE_AGENT_PROCESS_PIDS_MAX),
    };
  }
  return params;
}

/**
 * A registry store over core-daemon's `core.agent.processPids.*`.
 *
 * The registry reads the previous run once, reaps it and then replaces the
 * slice with this run's processes. A replacement can come first (a process
 * registered before or during that lookup) or after a failed lookup, which
 * reaps nothing: those records were never reaped and must survive. So a
 * replacement waits for the lookup in flight, then, unless the registry's
 * lookup succeeded, lists the previous run itself and sends nothing if it
 * cannot; once listed, every replacement of this run keeps those records for
 * the next start's reap.
 */
export function daemonProcessPidStore(registry: DaemonProcessPidRegistry): {
  read(): Promise<string>;
  write(text: string): Promise<void>;
} {
  /**
   * The previous run as far as this store knows it: `null` until a lookup
   * succeeds (before the first lookup, or after a failed one); `undefined`
   * once the registry's own lookup succeeded, since it reaps and rewrites;
   * a list once a replacement had to recover it, carried into every
   * replacement of this run.
   */
  let carried: CoreAgentProcessPidsListResult | null | undefined = null;
  /** The registry's own lookup while it is in flight. */
  let lookup: Promise<unknown> | undefined;
  return {
    read: () => {
      const pending = listPrevious(registry).then(
        (result) => {
          if (carried === null) carried = undefined;
          return processPidText(result);
        },
        (error: unknown) => {
          throw error instanceof Error ? error : new Error(String(error));
        },
      );
      lookup = pending.catch(() => undefined);
      return pending;
    },
    write: async (text) => {
      let params = processPidReplaceParams(registry, text);
      // A replacement never runs ahead of the lookup in flight: until the
      // previous run is known it is listed here, or nothing is sent.
      await lookup;
      if (carried === null) carried = await listPrevious(registry);
      if (carried) params = withCarried(params, carried);
      await onDaemon((client, signal) =>
        client.instruction('core.agent.processPids.replace', params, {
          signal,
        }),
      );
    },
  };
}

configureClaudeProcessRegistry({ store: daemonProcessPidStore('claude_cli') });

export * from '@canopy/execution-engine/node/agent-host/process/claude-process-registry';
