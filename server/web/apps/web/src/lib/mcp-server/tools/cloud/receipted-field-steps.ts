import { prisma } from '@/lib/prisma';
import type { OAuthDb } from '@/lib/oauth-server/contract';
import { writeCloudWriteReceiptProgress } from '../../cloud-write-receipts';
import type { ServerAuthorizedToolContext } from '../../types';

export {
  readCloudWriteReceiptProgress as readReceiptedFieldProgress,
  writeCloudWriteReceiptProgress as writeReceiptedFieldProgress,
} from '../../cloud-write-receipts';

export type ReceiptedFieldOutcome = 'applied' | 'failed';

export type ReceiptedFieldStepInput<Progress> = {
  readonly toolName: string;
  readonly operationKey: string;
  readonly claimToken: string;
  readonly progress: Progress;
  readonly field: string;
  readonly commit: (
    tx: OAuthDb,
    prepared?: unknown,
  ) => Promise<ReceiptedFieldOutcome>;
  readonly withOutcome: (
    progress: Progress,
    field: string,
    outcome: ReceiptedFieldOutcome,
  ) => Progress;
  readonly prepare?: () => Promise<unknown>;
  readonly readPrepared?: (
    progress: Progress,
    field: string,
  ) => unknown | undefined;
  readonly withPrepared?: (
    progress: Progress,
    field: string,
    prepared: unknown,
  ) => Progress;
};

/**
 * Run one already-claimed managed field step. Optional preparation happens
 * outside the transaction and is saved as receipt progress before the commit.
 * The field commit and its outcome progress are atomic; a lost claim thrown by
 * the progress writer rolls the field commit back with the transaction.
 */
export async function runReceiptedFieldStep<Progress>(
  context: ServerAuthorizedToolContext,
  input: ReceiptedFieldStepInput<Progress>,
): Promise<Progress> {
  let progress = input.progress;
  let prepared: unknown;

  if (input.prepare !== undefined) {
    if (input.readPrepared === undefined || input.withPrepared === undefined) {
      throw new TypeError(
        'Prepared receipt steps require readPrepared and withPrepared callbacks.',
      );
    }
    const savedPrepared = input.readPrepared(progress, input.field);
    if (savedPrepared === undefined) {
      prepared = await input.prepare();
      progress = input.withPrepared(progress, input.field, prepared);
      await writeCloudWriteReceiptProgress(context, {
        toolName: input.toolName,
        operationKey: input.operationKey,
        claimToken: input.claimToken,
        progress,
      });
    } else {
      prepared = savedPrepared;
    }
  }

  return prisma.$transaction(async (tx) => {
    const outcome = await input.commit(tx, prepared);
    const outcomeProgress = input.withOutcome(progress, input.field, outcome);
    const transactionContext: ServerAuthorizedToolContext = {
      ...context,
      db: tx,
    };
    await writeCloudWriteReceiptProgress(transactionContext, {
      toolName: input.toolName,
      operationKey: input.operationKey,
      claimToken: input.claimToken,
      progress: outcomeProgress,
    });
    return outcomeProgress;
  });
}
