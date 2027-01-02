import { randomUUID } from 'node:crypto';
import { totalmem } from 'node:os';
import {
  createCoreExecutionHandlers,
  defineRuntimeModule,
  ExecutionAccounting,
  type ExecutionAccountingLimits,
  type ExecutionChatTurnCount,
  type ExecutionFamily,
  type ExecutionResourceGroupId,
  type ExecutionResourceKind,
  type ExecutionWakeLock,
  type GenericResourceMetadata,
  type PlatformSupervisionServices,
  type RuntimeHealthCheck,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { ExecutionHostProcess } from '@canopy/core-platform/execution-host';
import {
  CORE_EXECUTION_CHAT_TURNS_REVISION,
  CORE_EXECUTION_GRANTS,
  CORE_EXECUTION_QUERIES,
  CORE_EXECUTION_STREAMS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { DaemonWakeLock } from './wake-lock';

export type DaemonExecutionAccounting =
  ExecutionAccounting<GenericResourceMetadata>;

export const DAEMON_EXECUTION_CALLER_GRANTS: CanopyCallerDescriptor['grants'] =
  [CORE_EXECUTION_GRANTS.read];

const GIB = 1024 * 1024 * 1024;

export const DAEMON_EXECUTION_SAMPLE_INTERVAL_MS = 5_000;

export const DAEMON_EXECUTION_CHANGE_SAMPLE_MIN_MS = 500;

const GROUP_LABELS: Readonly<Record<ExecutionResourceGroupId, string>> = {
  app: 'Background service',
  browser: 'Browser',
  codex: 'Codex',
  claude: 'Claude',
  chat: 'Chat',
  pipelines: 'Pipelines',
  terminal: 'Terminals',
  scripts: 'Script',
  other: 'Other',
};

export function daemonExecutionLimits(
  totalMemoryBytes: number,
): ExecutionAccountingLimits {
  return {
    maxActive: {},
    memoryGuardEnabled: false,
    warningMemoryBytes: Math.min(2 * GIB, Math.floor(totalMemoryBytes * 0.5)),
    criticalMemoryBytes: Math.min(4 * GIB, Math.floor(totalMemoryBytes * 0.7)),
  };
}

export function createDaemonExecutionAccounting(options: {
  readonly supervision: Pick<PlatformSupervisionServices, 'readProcessTable'>;
  readonly rootPid?: number;
  readonly totalMemoryBytes?: number;
  readonly wakeLock?: ExecutionWakeLock;
  readonly onSampleFailure?: (error: unknown) => void;
}): DaemonExecutionAccounting {
  const limits = daemonExecutionLimits(options.totalMemoryBytes ?? totalmem());
  return new ExecutionAccounting<GenericResourceMetadata>({
    rootPid: options.rootPid ?? process.pid,
    readProcessTable: (request) =>
      options.supervision.readProcessTable(request),
    limits: () => limits,
    productName: GROUP_LABELS.app,
    groupLabel: (id) => GROUP_LABELS[id],
    executionIdOf: () => undefined,
    ...(options.wakeLock && { wakeLock: options.wakeLock }),
    ...(options.onSampleFailure && {
      onSampleFailure: options.onSampleFailure,
    }),
  });
}

export interface DaemonExecutionHostAccount {
  readonly family: ExecutionFamily;
  readonly label: string;
  readonly groupId: ExecutionResourceGroupId;
  readonly kind: ExecutionResourceKind;
}

export function accountExecutionHost<Host extends ExecutionHostProcess>(
  accounting: DaemonExecutionAccounting | undefined,
  host: Host,
  account: DaemonExecutionHostAccount,
): Host {
  if (!accounting) return host;
  const id = `${account.family}-host:${randomUUID()}`;
  const lease = accounting.track(account.family, id);
  let registration: { unregister(): void } | undefined;
  host.once('spawn', () => {
    if (host.pid === undefined) return;
    registration = accounting.register({
      id,
      groupId: account.groupId,
      kind: account.kind,
      label: account.label,
      pid: host.pid,
      metadata: { type: 'generic' },
    });
  });
  host.once('exit', () => {
    registration?.unregister();
    lease.release();
  });
  return host;
}

function hasActive(
  families: ReturnType<DaemonExecutionAccounting['familyStatus']>,
): boolean {
  return Object.values(families).some(({ active }) => active > 0);
}

export function createDaemonExecutionModule(
  accounting: DaemonExecutionAccounting,
  options: {
    readonly sampleIntervalMs?: number;
    readonly changeSampleMinIntervalMs?: number;
    readonly wakeLock?: DaemonWakeLock;
    readonly health?: () => RuntimeHealthCheck;
    readonly chatTurns?: ExecutionChatTurnCount;
  } = {},
): RuntimeModule {
  const intervalMs =
    options.sampleIntervalMs ?? DAEMON_EXECUTION_SAMPLE_INTERVAL_MS;
  const changeMinMs =
    options.changeSampleMinIntervalMs ?? DAEMON_EXECUTION_CHANGE_SAMPLE_MIN_MS;
  const handlers = createCoreExecutionHandlers(accounting, {
    ...(options.chatTurns && { chatTurns: options.chatTurns }),
  });
  let timer: ReturnType<typeof setInterval> | undefined;
  let changeTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeRegistrations = (): void => undefined;
  let watchingChanges = false;
  let lastSampledAt: number | null = null;
  let publishedWork = false;
  const changeWait = (): number =>
    lastSampledAt === null
      ? 0
      : Math.max(0, lastSampledAt + changeMinMs - Date.now());
  const sampleSoon = (): void => {
    if (!watchingChanges || changeTimer !== undefined) return;
    changeTimer = setTimeout(sampleChanges, changeWait());
    changeTimer.unref();
  };
  function sampleChanges(): void {
    changeTimer = undefined;
    if (!accounting.hasUnsampledRegistrationChanges()) return;
    if (changeWait() > 0) {
      sampleSoon();
      return;
    }
    void accounting.sample().catch(() => undefined);
  }
  accounting.subscribe((snapshot) => {
    lastSampledAt = Date.now();
    publishedWork = hasActive(snapshot.families);
    if (accounting.hasUnsampledRegistrationChanges()) sampleSoon();
  });
  const sampleIfStale = async (): Promise<void> => {
    if (lastSampledAt === null || Date.now() - lastSampledAt >= intervalMs)
      await accounting.sample();
  };
  return defineRuntimeModule({
    name: 'core.execution',
    plane: 'core',
    services: [
      {
        name: 'core.execution.accounting',
        plane: 'core',
        ...(options.health && { health: options.health }),
        start: (): void => {
          timer = setInterval(() => {
            if (hasActive(accounting.familyStatus()) || publishedWork)
              void accounting.sample().catch(() => undefined);
          }, intervalMs);
          timer.unref();
          watchingChanges = true;
          unsubscribeRegistrations =
            accounting.subscribeRegistrations(sampleSoon);
        },
        stop: {
          5: async (): Promise<void> => {
            clearInterval(timer);
            watchingChanges = false;
            unsubscribeRegistrations();
            clearTimeout(changeTimer);
            changeTimer = undefined;
            accounting.dispose();
            await options.wakeLock?.shutdown();
          },
        },
      },
    ],
    definitions: {
      queries: CORE_EXECUTION_QUERIES,
      instructions: {},
      streams: CORE_EXECUTION_STREAMS,
    },
    schemaRevisions: {
      'core.execution.status.get': CORE_EXECUTION_CHAT_TURNS_REVISION,
      'core.execution.status.events': CORE_EXECUTION_CHAT_TURNS_REVISION,
    },
    handlers: {
      queries: {
        'core.execution.status.get': async (params, context) => {
          await sampleIfStale();
          return handlers.queries['core.execution.status.get'](params, context);
        },
      },
      instructions: {},
      streams: handlers.streams,
    },
  });
}
