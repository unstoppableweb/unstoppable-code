import {
  committedChatIndexesUnchanged,
  readCommittedChatIndexMetadata,
  type CommittedChatIndexIdentity,
  type CommittedChatIndexMetadata,
} from '@canopy/core-runtime/node/chat/storage/chat-storage-read';
import { legacyPaths, type ReadChatIndexes } from './committed-chat-scope';

const HOLD_MS = 2_000;
const MAX_HELD = 2;

interface ChatScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

interface ScopeReads {
  waiting?: Promise<CommittedChatIndexMetadata | null>;
  settled: Promise<void>;
  held?: CommittedChatIndexMetadata;
  release?: ReturnType<typeof setTimeout>;
}

export interface SharedChatIndexReadsOptions {
  readonly readIndexes?: ReadChatIndexes;
  readonly isUnchanged?: (
    scope: ChatScope,
    known: CommittedChatIndexIdentity,
  ) => Promise<boolean>;
  readonly holdMs?: number;
}

export interface SharedChatIndexReads {
  readonly read: ReadChatIndexes;
  readonly isUnchanged: (
    scope: ChatScope,
    known: CommittedChatIndexIdentity,
  ) => Promise<boolean>;
}

export function createSharedChatIndexReads(
  options: SharedChatIndexReadsOptions = {},
): SharedChatIndexReads {
  const readIndexes =
    options.readIndexes ??
    ((scope): ReturnType<ReadChatIndexes> =>
      readCommittedChatIndexMetadata(legacyPaths(scope)));
  const isUnchanged =
    options.isUnchanged ??
    ((scope, known): Promise<boolean> =>
      committedChatIndexesUnchanged(legacyPaths(scope), known));
  const holdMs = options.holdMs ?? HOLD_MS;
  const scopes = new Map<string, ScopeReads>();
  const holding = new Set<ScopeReads>();

  const letGo = (reads: ScopeReads): void => {
    reads.held = undefined;
    holding.delete(reads);
  };

  const hold = (
    reads: ScopeReads,
    indexes: CommittedChatIndexMetadata,
  ): void => {
    letGo(reads);
    reads.held = indexes;
    holding.add(reads);
    const [oldest] = holding;
    if (oldest && holding.size > MAX_HELD) letGo(oldest);
  };

  const readOnce = async (
    scope: ChatScope,
    reads: ScopeReads,
  ): Promise<CommittedChatIndexMetadata | null> => {
    const known = reads.held?.identity;
    if (known && (await isUnchanged(scope, known)) && reads.held) {
      hold(reads, reads.held);
      return reads.held;
    }
    letGo(reads);
    const indexes = await readIndexes(scope);
    if (indexes?.identity) hold(reads, indexes);
    return indexes;
  };

  return {
    isUnchanged,
    read: (scope): Promise<CommittedChatIndexMetadata | null> => {
      const key = JSON.stringify([scope.projectId, scope.worktreeId]);
      const reads = scopes.get(key) ?? { settled: Promise.resolve() };
      scopes.set(key, reads);
      if (reads.waiting) return reads.waiting;
      if (reads.release) clearTimeout(reads.release);
      reads.release = undefined;
      const read = reads.settled
        .then(() => new Promise<void>((resolve) => setImmediate(resolve)))
        .then(() => {
          reads.waiting = undefined;
          return readOnce(scope, reads);
        });
      reads.waiting = read;
      const settle = (): void => {
        if (reads.waiting) return;
        reads.release = setTimeout(() => {
          letGo(reads);
          scopes.delete(key);
        }, holdMs);
        reads.release.unref?.();
      };
      reads.settled = read.then(settle, settle);
      return read;
    },
  };
}

export const sharedChatIndexReads: SharedChatIndexReads =
  createSharedChatIndexReads();
