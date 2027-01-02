import {
  createW5SingleDecisionOperation as createCoreW5SingleDecisionOperation,
  type W5SingleDecisionBindings,
  type W5SingleDecisionInput,
  type W5SingleDecisionOperation,
} from '@canopy/core-runtime/node/w5/single-decision-operation';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { w5DaemonReceiptCaller } from '@canopy/core-runtime/node/w5/workspace-metadata/receipt-caller';
import { IdentifierValidationError } from './validation';
import type { W5CommitOptions } from './w5-commit-scope';
import { runKeyedW5Operation } from './w5-keyed-operation';
import { runW5DecisionOnlyUnit } from './w5-pre-effect-retry';
import { withStorageAdmission } from './w5-storage';

export type {
  W5SingleDecisionInput,
  W5SingleDecisionOperation,
} from '@canopy/core-runtime/node/w5/single-decision-operation';

export function desktopW5SingleDecisionBindings<
  Source extends string,
>(): W5SingleDecisionBindings<Source> {
  return {
    runKeyed: (input, decode, work) => runKeyedW5Operation(input, decode, work),
    admitStorage: (targets, run) => withStorageAdmission(targets, run),
    caller: (source) => `desktop-host:${source}`,
    isHostRefusal: (error) => error instanceof IdentifierValidationError,
  };
}

export interface W5WireDecisionCall<Outcome = unknown> {
  readonly principalId: string;
  readonly admitAddress?: () => Promise<void>;
  readonly admitOutcome?: (outcome: Outcome) => void;
}

function wireW5SingleDecisionBindings<Source extends string>(
  wire: W5WireDecisionCall<never>,
): W5SingleDecisionBindings<Source> {
  const bindings = desktopW5SingleDecisionBindings<Source>();
  const { admitAddress } = wire;
  return {
    ...bindings,
    runKeyed: (input, decode, work) =>
      bindings.runKeyed(
        admitAddress
          ? {
              ...input,
              admit: async () => {
                await admitAddress();
                await input.admit?.();
              },
            }
          : input,
        decode,
        work,
      ),
    caller: (source) => w5DaemonReceiptCaller(wire.principalId, source),
    isHostRefusal: (error) =>
      bindings.isHostRefusal(error) || error instanceof CanopyOperationError,
  };
}

export function createW5SingleDecisionOperation<Source extends string>(
  isBoundaryRefusal: (error: unknown) => boolean,
  wire?: W5WireDecisionCall<never>,
): W5SingleDecisionOperation<Source> {
  return createCoreW5SingleDecisionOperation<Source>(
    wire
      ? wireW5SingleDecisionBindings<Source>(wire)
      : desktopW5SingleDecisionBindings<Source>(),
    isBoundaryRefusal,
  );
}

export function wireW5Decode<T>(
  decode: (outcome: unknown) => T,
  wire: W5WireDecisionCall<T> | undefined,
): (outcome: unknown) => T {
  const admitOutcome = wire?.admitOutcome;
  if (!admitOutcome) return decode;
  return (outcome) => {
    const decoded = decode(outcome);
    admitOutcome(decoded);
    return decoded;
  };
}

export function withW5DecisionOnlyRetry<Source extends string>(
  run: W5SingleDecisionOperation<Source>,
): W5SingleDecisionOperation<Source> {
  return function runW5DecisionOnly<A, T>(
    input: W5SingleDecisionInput<Source>,
    admit: () => Promise<A>,
    decode: (outcome: unknown) => T,
    execute: (
      admitted: A,
      options: W5CommitOptions,
      save: (result: T) => T,
    ) => Promise<T>,
  ): Promise<T> {
    return runW5DecisionOnlyUnit(input.operation, () =>
      run(input, admit, decode, execute),
    );
  };
}
