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

export const DAEMON_PROCESS_PIDS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export type DaemonProcessPidRegistry =
  CoreAgentProcessPidsReplaceParams['registry'];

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

export function processPidText(result: CoreAgentProcessPidsListResult): string {
  return JSON.stringify(
    result.registry === 'claude_cli'
      ? { version: 1, processes: result.processes }
      : { version: 1, pids: result.pids },
  );
}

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

export function daemonProcessPidStore(registry: DaemonProcessPidRegistry): {
  read(): Promise<string>;
  write(text: string): Promise<void>;
} {
  let carried: CoreAgentProcessPidsListResult | null | undefined = null;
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
