import {
  W5FileWriteRefusedError,
  W5RevisionConflictError,
} from './commit-log-file-store';
import { setW5CommitOutcome, type W5CommitOptions } from './commit-scope';
import { W5RecordOverloadedError } from './file-store';
import type { W5KeyedOperationRunner } from './keyed-operation';
import type { W5StorageAdmission } from './storage-binding';
import type { W5StorageTarget } from './storage-target';

export interface W5SingleDecisionInput<Source extends string> {
  operation: string;
  source: Source;
  idempotencyKey: string | undefined;
  parameters: () => unknown;
  storage?: readonly W5StorageTarget[];
  reservedAdmit?: () => Promise<void>;
}

export type W5SingleDecisionOperation<Source extends string> = <A, T>(
  input: W5SingleDecisionInput<Source>,
  admit: () => Promise<A>,
  decode: (outcome: unknown) => T,
  execute: (
    admitted: A,
    options: W5CommitOptions,
    save: (result: T) => T,
  ) => Promise<T>,
) => Promise<T>;

export interface W5SingleDecisionBindings<Source extends string> {
  runKeyed: W5KeyedOperationRunner;
  admitStorage: W5StorageAdmission;
  caller: (source: Source) => string;
  isHostRefusal: (error: unknown) => boolean;
  retryStaleDecision?: <T>(
    operation: string,
    attempt: () => Promise<T>,
  ) => Promise<T>;
}

export function createW5SingleDecisionOperation<Source extends string>(
  bindings: W5SingleDecisionBindings<Source>,
  isBoundaryRefusal: (error: unknown) => boolean,
): W5SingleDecisionOperation<Source> {
  const isPreDecisionRefusal = (error: unknown): boolean =>
    isBoundaryRefusal(error) ||
    error instanceof W5RevisionConflictError ||
    error instanceof W5FileWriteRefusedError ||
    error instanceof W5RecordOverloadedError ||
    bindings.isHostRefusal(error);

  return function runW5SingleDecisionOperation<A, T>(
    input: W5SingleDecisionInput<Source>,
    admit: () => Promise<A>,
    decode: (outcome: unknown) => T,
    execute: (
      admitted: A,
      options: W5CommitOptions,
      save: (result: T) => T,
    ) => Promise<T>,
  ): Promise<T> {
    const { operation, idempotencyKey } = input;
    const retry = bindings.retryStaleDecision;
    const run = async (): Promise<T> => {
      if (idempotencyKey === undefined) {
        if (retry)
          return retry(operation, async () => {
            const admitted = await admit();
            if (input.reservedAdmit) await input.reservedAdmit();
            return execute(admitted, { operation }, (result) => result);
          });
        const admitted = await admit();
        if (input.reservedAdmit) await input.reservedAdmit();
        return execute(admitted, { operation }, (result) => result);
      }
      let admission: { admitted: A } | undefined;
      return bindings.runKeyed(
        {
          caller: bindings.caller(input.source),
          operation,
          idempotencyKey,
          parameters: input.parameters(),
          admit: async (): Promise<void> => {
            admission = { admitted: await admit() };
          },
          isPreEffectRefusal: isPreDecisionRefusal,
        },
        decode,
        ({ receipt, reservationId }, attempt) => {
          if (!admission)
            throw new Error('A keyed single-decision change was not admitted');
          const decide = (admitted: A): Promise<T> =>
            execute(
              admitted,
              { operation, receipt, reservationId },
              (result) => {
                const outcome = decode(result);
                setW5CommitOutcome(outcome);
                return outcome;
              },
            );
          const refused = (error: unknown): never => {
            throw error instanceof Error
              ? attempt.validationError(error)
              : error;
          };
          const once = (admitted: A): Promise<T> => {
            const { reservedAdmit } = input;
            if (!reservedAdmit) return decide(admitted);
            return reservedAdmit().then(() => decide(admitted), refused);
          };
          if (!retry) return once(admission.admitted);
          let first: { admitted: A } | undefined = admission;
          return retry(operation, async () => {
            let admitted: A;
            if (first) admitted = first.admitted;
            else {
              try {
                admitted = await admit();
              } catch (error) {
                return refused(error);
              }
            }
            first = undefined;
            return once(admitted);
          });
        },
      );
    };
    return input.storage ? bindings.admitStorage(input.storage, run) : run();
  };
}
