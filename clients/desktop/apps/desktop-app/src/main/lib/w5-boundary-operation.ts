import {
  createW5BoundaryOperationRunner,
  createW5ExpectedRevisionCheck,
  type W5BoundaryOperationInput,
} from '@canopy/core-runtime/node/w5/boundary-operation';
import type { W5Resource } from '@canopy/desktop-shared/node/w5-commit-log';
import { isWorkspaceMutationBusyError } from './chat-project-operation-queue';
import { IdentifierValidationError } from './validation';
import {
  readW5Revisions,
  withW5Commit,
  type W5CommitOptions,
} from './w5-commit-log-file-store';
import { runKeyedW5Operation, type W5KeyedAttempt } from './w5-keyed-operation';

export {
  w5ExpectedRevision,
  type W5BoundaryOptions,
} from '@canopy/core-runtime/node/w5/boundary-operation';

export interface W5WireCall {
  readonly caller: string;
  readonly admit?: () => Promise<void>;
}

export function checkW5ExpectedRevision(
  resource: W5Resource,
  expected?: number,
): Promise<void> {
  return createW5ExpectedRevisionCheck((...args) => readW5Revisions(...args))(
    resource,
    expected,
  );
}

export function runW5BoundaryOperation<T>(
  input: W5BoundaryOperationInput,
  decode: (outcome: unknown) => T,
  execute: (
    options: W5CommitOptions,
    attempt: W5KeyedAttempt | undefined,
    complete: (result: T) => Promise<T>,
  ) => Promise<T>,
): Promise<T> {
  return createW5BoundaryOperationRunner({
    runKeyed: (keyed, decodeOutcome, work) =>
      runKeyedW5Operation(keyed, decodeOutcome, work),
    withCommit: (options, work) => withW5Commit(options, work),
    isHostRefusal: (error) =>
      error instanceof IdentifierValidationError ||
      isWorkspaceMutationBusyError(error),
  })(input, decode, execute);
}
