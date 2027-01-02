import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { RuntimeHealthCheck } from '@canopy/core-runtime';
import type { ExecutionHostProcess } from '@canopy/core-platform/execution-host';

export interface DaemonExecutionHostHealth {
  readonly observe: <Host extends ExecutionHostProcess>(host: Host) => Host;
  readonly health: () => RuntimeHealthCheck;
}

function isRefusal(message: unknown): boolean {
  return (
    typeof message === 'object' &&
    message !== null &&
    Reflect.get(message, 'kind') === 'response' &&
    Reflect.get(message, 'ok') === false
  );
}

export function createDaemonExecutionHostHealth(options: {
  readonly service: string;
  readonly entry: string;
  readonly work: string;
  readonly directory?: string;
}): DaemonExecutionHostHealth {
  const { service: name, entry, work, directory } = options;
  let startFailure: RuntimeHealthCheck['details'];
  const missing = (): boolean =>
    directory !== undefined &&
    statSync(join(directory, entry), { throwIfNoEntry: false })?.isFile() !==
      true;
  return {
    observe: (host) => {
      let answered = false;
      host.once('message', (message) => {
        answered = true;
        startFailure = isRefusal(message) ? { refused: true } : undefined;
      });
      host.once('exit', (code) => {
        if (answered) return;
        startFailure = {
          exitCode: code,
          ...(host.startFailure && { startFailure: { ...host.startFailure } }),
        };
      });
      return host;
    },
    health: (): RuntimeHealthCheck => {
      if (missing())
        return {
          name,
          status: 'fail',
          message: `Couldn't find ${entry}, which runs ${work}. Reinstall to restore it.`,
          reason: 'missing',
        };
      if (startFailure)
        return {
          name,
          status: 'warn',
          message: `Couldn't start ${entry}, which runs ${work}, the last time it was needed.`,
          reason: 'start_failed',
          details: startFailure,
        };
      return { name, status: 'pass', message: null };
    },
  };
}
