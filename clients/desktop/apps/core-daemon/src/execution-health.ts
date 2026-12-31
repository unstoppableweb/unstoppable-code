import type { RuntimeHealthCheck } from '@canopy/core-runtime';
import {
  canopyErrorDiagnostic,
  type CanopyErrorDiagnostic,
} from '@canopy/protocol/canopy-core';

const DAEMON_EXECUTION_ACCOUNTING_SERVICE = 'core.execution.accounting';

export interface DaemonExecutionSampleFailures {
  readonly record: (error: unknown) => void;
  readonly health: () => RuntimeHealthCheck;
}

export function createDaemonExecutionSampleFailures(): DaemonExecutionSampleFailures {
  let failures = 0;
  let last: CanopyErrorDiagnostic | undefined;
  return {
    record: (error): void => {
      failures += 1;
      last = canopyErrorDiagnostic(error);
    },
    health: (): RuntimeHealthCheck =>
      last === undefined
        ? {
            name: DAEMON_EXECUTION_ACCOUNTING_SERVICE,
            status: 'pass',
            message: null,
          }
        : {
            name: DAEMON_EXECUTION_ACCOUNTING_SERVICE,
            status: 'warn',
            message: 'A resource sample failed.',
            reason: 'background_failure',
            details: { failures, diagnostic: last },
          },
  };
}
