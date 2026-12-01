jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
// The record store is a pass-through here: these cases are about the answer.
jest.mock('@/lib/web-core/idempotency', () => ({
  withIdempotency: (
    _session: unknown,
    _operation: unknown,
    _key: unknown,
    _params: unknown,
    run: () => unknown,
  ) => run(),
}));

import type { WorkerFilesystemEntryMoveParams } from '@canopy/protocol/canopy-core';
import { WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';
import type { CloudSessionResult } from '@/lib/cloud/cloud-session-sandbox-access';
import {
  WEB_CORE_FILE_WRITE_HANDLERS,
  type WebCoreSandboxMutationOutcome,
  type WebCoreSandboxWrites,
} from '@/lib/web-core/file-writes';
import { WebCoreError } from '@/lib/web-core/operations';
import { webCoreTestSession } from './outcome';

const SESSION = webCoreTestSession(7);

const MOVE: WorkerFilesystemEntryMoveParams = {
  scope: { chatId: 'chat-1' },
  sourceFileRootId: 'root-1',
  destinationFileRootId: 'root-1',
  fromRelativePath: 'notes/draft.md',
  toRelativePath: 'notes/final.md',
  expectedSourceVersion: null,
  expectedDestinationAbsent: true,
  conflictPolicy: 'error',
  _meta: { idempotencyKey: 'key-1' },
};

function sandbox(
  answer: CloudSessionResult<WebCoreSandboxMutationOutcome>,
): WebCoreSandboxWrites & { mutate: jest.Mock } {
  return { mutate: jest.fn().mockResolvedValue(answer) };
}

describe('a cloud file move over the web core (CAN-6282)', () => {
  it('refuses a move onto an existing path as already_exists, with nothing moved', async () => {
    // As Core answers when the runner finds the destination, before or after
    // its move: the runner never replaces it.
    const files = sandbox({
      ok: false,
      status: 409,
      body: {
        error: {
          code: 'DESTINATION_EXISTS',
          message: 'Destination already exists.',
        },
      },
    });

    const refused = await WEB_CORE_FILE_WRITE_HANDLERS.entryMove(
      files,
      SESSION,
      MOVE,
    ).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(WebCoreError);
    const payload = refused instanceof WebCoreError ? refused.payload : null;
    expect(payload).toMatchObject({
      kind: 'already_exists',
      message: 'The destination already exists.',
      retry: { kind: 'never' },
    });
    // The refusal is one the operation's catalog lists.
    expect(
      WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS[
        'worker.filesystem.entry.move'
      ].error.safeParse(payload).error,
    ).toBeUndefined();
    expect(files.mutate).toHaveBeenCalledTimes(1);
    expect(files.mutate).toHaveBeenCalledWith(7, 'chat-1', {
      op: 'move',
      from: { fileRootId: 'root-1', path: 'notes/draft.md' },
      to: { fileRootId: 'root-1', path: 'notes/final.md' },
    });
  });

  it('answers a move that landed with the paths it moved', async () => {
    const files = sandbox({
      ok: true,
      value: { kind: 'move', size: null, mtimeMs: 7_000 },
    });

    await expect(
      WEB_CORE_FILE_WRITE_HANDLERS.entryMove(files, SESSION, MOVE),
    ).resolves.toMatchObject({
      fromRelativePath: 'notes/draft.md',
      toRelativePath: 'notes/final.md',
      requestedToRelativePath: 'notes/final.md',
      conflictPolicy: 'error',
    });
  });
});
