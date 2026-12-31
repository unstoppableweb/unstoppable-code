import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  CORE_SLACK_INTEREST_BLOCK_LIST_INSTRUCTION_DEFINITIONS,
  CORE_SLACK_INTEREST_BLOCK_LIST_QUERY_DEFINITIONS,
  SLACK_INTEREST_BLOCK_LIST_ERROR_CODES,
  SLACK_INTEREST_BLOCK_LIST_STORED_KEY_MAX,
  SLACK_INTEREST_BLOCK_LIST_MAX,
  SlackInterestBlockListFileSchema,
  slackInterestBlockListKey,
  type CoreSlackInterestBlockListAddParams,
  type CoreSlackInterestBlockListAddResult,
  type CoreSlackInterestBlockListReadResult,
  type SlackInterestBlockListFile,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import { renameReplacing } from '../rename-replacing';

const FILE_VERSION = 2;

type RemovedTerm = SlackInterestBlockListFile['removed'][number];

interface BlockListContents {
  readonly blocked: readonly string[];
  readonly removed: readonly RemovedTerm[];
}

type BlockListRead =
  | ({ readonly kind: 'read' | 'newer' } & BlockListContents)
  | { readonly kind: 'unreadable' };

export interface SlackInterestBlockListDeps {
  readonly file: string;
  readonly touchLease?: (leaseId: string) => void;
  readonly platform: string | null;
  readonly warn: (message: string) => void;
}

function refused(
  code: (typeof SLACK_INTEREST_BLOCK_LIST_ERROR_CODES)[keyof typeof SLACK_INTEREST_BLOCK_LIST_ERROR_CODES],
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code,
    message,
    retry: { kind: 'never' },
  });
}

export interface SlackInterestBlockListCallEnd {
  readonly signal?: AbortSignal;
  readonly deadlineAt?: string;
  readonly checkLease?: () => void;
}

function callEnded(
  end: SlackInterestBlockListCallEnd,
): CanopyOperationError | null {
  end.checkLease?.();
  if (end.signal?.aborted)
    return new CanopyOperationError({
      kind: 'cancelled',
      message: 'The removal was cancelled before it was saved.',
      retry: { kind: 'never' },
    });
  const deadline =
    end.deadlineAt === undefined ? NaN : Date.parse(end.deadlineAt);
  if (!Number.isNaN(deadline) && Date.now() >= deadline)
    return new CanopyOperationError({
      kind: 'deadline_exceeded',
      message: 'The removal ran out of time before it was saved.',
      retry: { kind: 'same_request' },
    });
  return null;
}

function blockedKeys(contents: BlockListContents): Set<string> {
  const keys = new Set(contents.blocked);
  for (const term of contents.removed)
    keys.add(slackInterestBlockListKey(term.agent, term.text));
  return keys;
}

export interface SlackInterestBlockListService {
  read(): Promise<CoreSlackInterestBlockListReadResult>;
  readWithGeneration(): Promise<
    | {
        readonly state: 'read';
        readonly keys: readonly string[];
        readonly generation: number;
      }
    | { readonly state: 'unreadable' }
  >;
  add(
    params: CoreSlackInterestBlockListAddParams,
    end?: SlackInterestBlockListCallEnd,
  ): Promise<CoreSlackInterestBlockListAddResult>;
  generation(): number;
  addsInFlight(): number;
  onAdded(listener: () => void): () => void;
}

export function createSlackInterestBlockList(
  deps: SlackInterestBlockListDeps,
): SlackInterestBlockListService {
  const readFileContents = async (): Promise<BlockListRead> => {
    let raw: string;
    try {
      raw = await readFile(deps.file, 'utf8');
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        Reflect.get(error, 'code') === 'ENOENT'
      )
        return { kind: 'read', blocked: [], removed: [] };
      deps.warn('Slack interest block list unreadable');
      return { kind: 'unreadable' };
    }
    try {
      const parsed = SlackInterestBlockListFileSchema.safeParse(
        JSON.parse(raw),
      );
      if (parsed.success) {
        return {
          kind: parsed.data.version > FILE_VERSION ? 'newer' : 'read',
          blocked: parsed.data.blocked,
          removed: parsed.data.removed,
        };
      }
    } catch {}
    deps.warn('Slack interest block list unreadable');
    return { kind: 'unreadable' };
  };

  let writes: Promise<unknown> = Promise.resolve();
  let currentGeneration = 0;
  let inFlightAdds = 0;
  const addedListeners = new Set<() => void>();

  const readWithGeneration = async (): Promise<
    | {
        readonly state: 'read';
        readonly keys: readonly string[];
        readonly generation: number;
      }
    | { readonly state: 'unreadable' }
  > => {
    await writes;
    const generation = currentGeneration;
    const read = await readFileContents();
    if (read.kind === 'unreadable') return { state: 'unreadable' };
    const keys = [...blockedKeys(read)];
    if (keys.length > 2 * SLACK_INTEREST_BLOCK_LIST_MAX) {
      deps.warn('Slack interest block list too large');
      return { state: 'unreadable' };
    }
    return { state: 'read', keys, generation };
  };

  return {
    read: async () => {
      const result = await readWithGeneration();
      return result.state === 'read'
        ? { state: 'read', keys: [...result.keys] }
        : { state: 'unreadable' };
    },
    readWithGeneration,
    generation: () => currentGeneration,
    addsInFlight: () => inFlightAdds,
    onAdded: (listener) => {
      addedListeners.add(listener);
      return () => {
        addedListeners.delete(listener);
      };
    },
    add: ({ agent, text }, end = {}) => {
      const key = slackInterestBlockListKey(agent, text);
      if (key.length > SLACK_INTEREST_BLOCK_LIST_STORED_KEY_MAX)
        return Promise.reject(
          new CanopyOperationError({
            kind: 'invalid_argument',
            message: 'The Slack interest term is too long.',
            retry: { kind: 'never' },
          }),
        );
      const ended = callEnded(end);
      if (ended) return Promise.reject(ended);
      inFlightAdds += 1;
      const write = writes
        .then(async (): Promise<CoreSlackInterestBlockListAddResult> => {
          const queued = callEnded(end);
          if (queued) throw queued;
          const read = await readFileContents();
          if (read.kind === 'newer')
            throw refused(
              SLACK_INTEREST_BLOCK_LIST_ERROR_CODES.newer,
              'The Slack interest block list is from a newer version of this app.',
            );
          if (read.kind === 'unreadable')
            throw refused(
              SLACK_INTEREST_BLOCK_LIST_ERROR_CODES.unreadable,
              "The Slack interest block list can't be read.",
            );
          if (blockedKeys(read).has(key)) return { outcome: 'unchanged' };
          if (
            Math.max(read.blocked.length, read.removed.length) >=
            SLACK_INTEREST_BLOCK_LIST_MAX
          )
            throw refused(
              SLACK_INTEREST_BLOCK_LIST_ERROR_CODES.full,
              'The Slack interest block list is full.',
            );
          await mkdir(dirname(deps.file), { recursive: true });
          const temp = `${deps.file}.${randomUUID()}.tmp`;
          try {
            await writeFile(
              temp,
              JSON.stringify(
                {
                  version: FILE_VERSION,
                  blocked: [...read.blocked, key],
                  removed: [...read.removed, { agent, text }],
                },
                null,
                2,
              ),
              { mode: 0o600, flag: 'wx' },
            );
            await renameReplacing(temp, deps.file, {
              platform: deps.platform,
              rename: async (from, to) => {
                const late = callEnded(end);
                if (late) throw late;
                await rename(from, to);
              },
            });
          } catch (error) {
            if (Reflect.get(Object(error), 'code') !== 'EEXIST')
              await rm(temp, { force: true }).catch(() => undefined);
            throw error;
          }
          currentGeneration += 1;
          for (const listener of Array.from(addedListeners)) {
            try {
              listener();
            } catch {}
          }
          return { outcome: 'added' };
        })
        .finally(() => {
          inFlightAdds -= 1;
        });
      writes = write.catch(() => undefined);
      return write;
    },
  };
}

export function createCoreSlackInterestBlockListModule(
  deps: SlackInterestBlockListDeps & {
    readonly blockList?: SlackInterestBlockListService;
  },
): RuntimeModule {
  const blockList = deps.blockList ?? createSlackInterestBlockList(deps);
  return defineRuntimeModule({
    name: 'core.slack.interestBlockList',
    plane: 'core',
    definitions: {
      queries: CORE_SLACK_INTEREST_BLOCK_LIST_QUERY_DEFINITIONS,
      instructions: CORE_SLACK_INTEREST_BLOCK_LIST_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.slack.interestBlockList.read': () => blockList.read(),
      },
      instructions: {
        'core.slack.interestBlockList.add': (
          params,
          context: CanopyHandlerContext,
        ) => {
          const { lease } = context;
          const { touchLease } = deps;
          return blockList.add(params, {
            signal: context.signal,
            ...(context.metadata.deadlineAt !== undefined && {
              deadlineAt: context.metadata.deadlineAt,
            }),
            ...(lease !== undefined &&
              touchLease !== undefined && {
                checkLease: (): void => touchLease(lease.leaseId),
              }),
          });
        },
      },
      streams: {},
    },
  });
}
