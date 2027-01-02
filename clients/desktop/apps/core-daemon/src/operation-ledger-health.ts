import type { RuntimeHealthCheck } from '@canopy/core-runtime';
import {
  canopyErrorDiagnostic,
  type CanopyErrorDiagnostic,
} from '@canopy/protocol/canopy-core';

export const DAEMON_OPERATION_LEDGER_SERVICE = 'core.operation.ledger';

const CONTEXTS = [
  'finish',
  'transition',
  'recover',
  'cancel-child',
  'listener',
] as const;

type FailureContext = (typeof CONTEXTS)[number] | 'other';

export interface DaemonOperationLedgerFailures {
  readonly record: (error: unknown, context: string) => void;
  readonly health: () => RuntimeHealthCheck;
}

export function createDaemonOperationLedgerFailures(): DaemonOperationLedgerFailures {
  let failures = 0;
  let last:
    | { context: FailureContext; diagnostic: CanopyErrorDiagnostic }
    | undefined;
  return {
    record: (error, context): void => {
      failures += 1;
      last = {
        context: CONTEXTS.find((known) => known === context) ?? 'other',
        diagnostic: canopyErrorDiagnostic(error),
      };
    },
    health: (): RuntimeHealthCheck =>
      last === undefined
        ? {
            name: DAEMON_OPERATION_LEDGER_SERVICE,
            status: 'pass',
            message: null,
          }
        : {
            name: DAEMON_OPERATION_LEDGER_SERVICE,
            status: 'warn',
            message: 'Some operation records could not be updated.',
            reason: 'background_failure',
            details: {
              failures,
              context: last.context,
              diagnostic: last.diagnostic,
            },
          },
  };
}
