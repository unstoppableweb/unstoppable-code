import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
  type StorageOwnershipRow,
} from '../../../storage';
import type { ChatStorageWriterPrincipal } from '../../agent/hosting';
import { FieldSpool } from './chat-transcript-field-spool';
import { confinedFsAt, type ConfinedFs } from './confined-fs';

export type CommandSpoolOperation =
  | 'create'
  | 'append'
  | 'finish'
  | 'read'
  | 'close'
  | 'remove';

export interface CommandSpoolFaultHook {
  before(operation: CommandSpoolOperation, key: string): Promise<void>;
}

export interface CommandOutputSpoolsOptions {
  readonly root: () => string | Promise<string>;
  readonly principal: ChatStorageWriterPrincipal;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly faults?: CommandSpoolFaultHook;
}

export interface CommandSpool {
  append(text: string): Promise<void>;
  read(): Promise<string>;
  discard(): Promise<void>;
}

export interface DelegationCommandSpools {
  acquire(key: string): Promise<CommandSpool>;
  close(): Promise<void>;
}

interface OwnedSpool {
  readonly key: string;
  readonly field: FieldSpool;
  readonly spool: CommandSpool;
  disposed: boolean;
  failed: boolean;
  closePromise?: Promise<void>;
  readPromise?: Promise<string>;
}

function admitSpoolWriter(
  principal: ChatStorageWriterPrincipal,
  rows: readonly StorageOwnershipRow[],
): void {
  const decision = evaluateStorageWrite(
    'delegation_transcript_spools',
    principal,
    rows,
  );
  if (decision.allowed) return;
  if (decision.reason === 'unknown_namespace' && principal === 'electron_main')
    return;
  throw new StorageWriteRefusedError(
    'delegation_transcript_spools',
    principal,
    decision.reason,
  );
}

export function createCommandOutputSpools(
  options: CommandOutputSpoolsOptions,
): DelegationCommandSpools {
  const live = new Map<string, OwnedSpool>();
  const handles = new Set<OwnedSpool>();
  let folder: { path: string; files: ConfinedFs } | undefined;
  let tail: Promise<void> = Promise.resolve();
  let closePromise: Promise<void> | undefined;

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (closePromise)
      return Promise.reject(new Error('Command spools are closed'));
    const result = tail.then(operation);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function closeField(state: OwnedSpool): Promise<void> {
    state.closePromise ??= (async (): Promise<void> => {
      const errors: unknown[] = [];
      try {
        await options.faults?.before('close', state.key);
      } catch (error) {
        errors.push(error);
      }
      try {
        await state.field.close();
      } catch (error) {
        errors.push(error);
      }
      if (errors.length > 0) throw errors[0];
    })();
    return state.closePromise;
  }

  async function useField<T>(
    state: OwnedSpool,
    operation: () => Promise<T>,
  ): Promise<T> {
    if (state.failed || state.disposed || state.closePromise)
      throw new Error('Command spool is closed');
    try {
      return await operation();
    } catch (error) {
      state.failed = true;
      throw error;
    }
  }

  async function discard(state: OwnedSpool): Promise<void> {
    if (state.disposed) return;
    state.disposed = true;
    state.readPromise = undefined;
    live.delete(state.key);
    const errors: unknown[] = [];
    try {
      await closeField(state);
    } catch (error) {
      errors.push(error);
    }
    try {
      await options.faults?.before('remove', state.key);
      await folder?.files.rm(state.field.path, { force: true });
    } catch (error) {
      errors.push(error);
    }
    if (errors.length > 0) throw errors[0];
    handles.delete(state);
  }

  return {
    acquire(key): Promise<CommandSpool> {
      return enqueue(async (): Promise<CommandSpool> => {
        const existing = live.get(key);
        if (existing) return existing.spool;
        admitSpoolWriter(
          options.principal,
          options.ownership ?? STORAGE_OWNERSHIP,
        );
        await options.faults?.before('create', key);
        if (!folder) {
          const root = await options.root();
          folder = {
            path: join(root, randomUUID()),
            files: confinedFsAt(root),
          };
        }
        await folder.files.mkdir(folder.path, { recursive: true });
        const field = await FieldSpool.create(folder.path, folder.files);
        const state: OwnedSpool = {
          key,
          field,
          disposed: false,
          failed: false,
          spool: {
            append(text): Promise<void> {
              if (state.failed)
                return Promise.reject(new Error('Command spool is closed'));
              return enqueue(() =>
                useField(state, async (): Promise<void> => {
                  await options.faults?.before('append', key);
                  await field.append(text);
                }),
              );
            },
            read(): Promise<string> {
              if (closePromise || state.disposed || state.failed)
                return Promise.reject(new Error('Command spool is closed'));
              state.readPromise ??= enqueue(() =>
                useField(state, async (): Promise<string> => {
                  await options.faults?.before('finish', key);
                  await field.finish();
                  await options.faults?.before('read', key);
                  const chunks: string[] = [];
                  for await (const chunk of field.strings()) chunks.push(chunk);
                  return chunks.join('');
                }),
              );
              return state.readPromise;
            },
            discard(): Promise<void> {
              return enqueue(() => discard(state));
            },
          },
        };
        handles.add(state);
        live.set(key, state);
        return state.spool;
      });
    },
    close(): Promise<void> {
      closePromise ??= tail.then(async (): Promise<void> => {
        const errors: unknown[] = [];
        for (const state of Array.from(handles)) {
          state.disposed = true;
          state.readPromise = undefined;
          try {
            await closeField(state);
          } catch (error) {
            errors.push(error);
          }
        }
        handles.clear();
        live.clear();
        if (folder !== undefined) {
          try {
            await options.faults?.before('remove', '');
            await folder.files.rm(folder.path, {
              recursive: true,
              force: true,
            });
          } catch (error) {
            errors.push(error);
          }
        }
        if (errors.length > 0) throw errors[0];
      });
      return closePromise;
    },
  };
}
