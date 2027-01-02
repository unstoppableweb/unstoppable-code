import type { BoundaryClip } from '@canopy/memory-consolidation/boundary-truncation';
import {
  LOCAL_MEMORY_RECALL_BUDGET,
  renderLocalMemoryRecall,
} from '@canopy/memory-consolidation/recall';
import type { ExplorerMemoryTarget } from '@canopy/protocol/canopy-core';
import { listTopics, type RecentInboxNote } from './store';

export interface TurnRecallStore {
  dir(scope: ExplorerMemoryTarget): string;
  readIndex(scope: ExplorerMemoryTarget): Promise<BoundaryClip>;
  readRecentNotes(
    scope: ExplorerMemoryTarget,
    budget: { maxNotes: number; maxCharsPerNote: number },
  ): Promise<RecentInboxNote[]>;
  recordUsageSoon(
    scope: ExplorerMemoryTarget,
    fileKeys: string[],
    deferredKeys?: () => string[],
  ): void;
}

export const RECENT_NOTES_BUDGET = {
  maxNotes: LOCAL_MEMORY_RECALL_BUDGET.recentNotesPerScope,
  maxCharsPerNote: LOCAL_MEMORY_RECALL_BUDGET.recentNoteChars,
};

type TopicKeyParser = (indexExcerpt: string) => string[];

const injectedTopicKeys = new Map<
  string,
  { excerpt: string; keys: string[] }
>();

function topicKeysFor(
  scopeDir: string,
  indexExcerpt: string,
  parse: TopicKeyParser,
): string[] {
  const cached = injectedTopicKeys.get(scopeDir);
  if (cached?.excerpt === indexExcerpt) return cached.keys;
  const keys = parse(indexExcerpt);
  injectedTopicKeys.set(scopeDir, { excerpt: indexExcerpt, keys });
  return keys;
}

export function recordInjectedUsage(
  store: Pick<TurnRecallStore, 'dir' | 'recordUsageSoon'>,
  scope: ExplorerMemoryTarget,
  indexExcerpt: string,
  notes: RecentInboxNote[],
  parse: TopicKeyParser,
): void {
  const scopeDir = store.dir(scope);
  store.recordUsageSoon(
    scope,
    notes.map((note) => note.fileKey),
    indexExcerpt === ''
      ? undefined
      : (): string[] => topicKeysFor(scopeDir, indexExcerpt, parse),
  );
}

async function compactIndexForRecall(
  index: BoundaryClip,
  scopeDir: string | null,
  isReadableFileKey: (fileKey: string) => boolean,
): Promise<BoundaryClip> {
  if (scopeDir === null || !index.text) return index;
  const [topics, { compactMemoryIndexForRecall }] = await Promise.all([
    listTopics(scopeDir).catch((): string[] => []),
    import('@canopy/memory-consolidation/compact-recall'),
  ]);
  const compacted = compactMemoryIndexForRecall(index.text, {
    existingTopics: new Set(topics.map((name) => `topics/${name}.md`)),
    isReadableFileKey,
  });
  return {
    text: compacted.text,
    truncated: index.truncated || compacted.truncated,
  };
}

export interface PreparedTurnRecall {
  renderedBlock: string;
  privateMemory: boolean;
  holdout: boolean;
  scopes: Array<{
    scope: ExplorerMemoryTarget;
    scopeDir: string;
    index: string;
    notes: RecentInboxNote[];
  }>;
}

export async function prepareTurnMemoryRecall(options: {
  store: TurnRecallStore;
  workspace: { workspaceId: string; privateMemory: boolean } | null;
  isReadableFileKey: (fileKey: string) => boolean;
  holdoutTurnId?: string;
}): Promise<PreparedTurnRecall | null> {
  const { store, workspace, isReadableFileKey, holdoutTurnId } = options;
  const userMemoryExcluded = workspace?.privateMemory === true;
  const userScope: ExplorerMemoryTarget = { scope: 'user' };
  const workspaceScope: ExplorerMemoryTarget | null =
    workspace === null
      ? null
      : { scope: 'workspace', workspaceId: workspace.workspaceId };
  const userScopeDir = userMemoryExcluded ? null : store.dir(userScope);
  const workspaceScopeDir =
    workspaceScope === null ? null : store.dir(workspaceScope);
  const compact = (
    index: BoundaryClip,
    scopeDir: string | null,
  ): Promise<BoundaryClip> =>
    compactIndexForRecall(index, scopeDir, isReadableFileKey);
  const [userIndex, workspaceIndex, userRecent, workspaceRecent] =
    await Promise.all([
      userMemoryExcluded
        ? Promise.resolve({ text: '', truncated: false })
        : store
            .readIndex(userScope)
            .then((index) => compact(index, userScopeDir)),
      workspaceScope === null
        ? Promise.resolve({ text: '', truncated: false })
        : store
            .readIndex(workspaceScope)
            .then((index) => compact(index, workspaceScopeDir)),
      userMemoryExcluded
        ? Promise.resolve([])
        : store.readRecentNotes(userScope, RECENT_NOTES_BUDGET),
      workspaceScope === null
        ? Promise.resolve([])
        : store.readRecentNotes(workspaceScope, RECENT_NOTES_BUDGET),
    ]);
  const rendered = renderLocalMemoryRecall({
    userIndex,
    workspaceIndex,
    recentNotes: [...userRecent, ...workspaceRecent].map((note) => note.text),
  });
  if (!rendered) return null;
  const candidates = [...userRecent, ...workspaceRecent].filter(
    (note) => note.text.replace(/\0/g, '').trim().length > 0,
  );
  const injectedNotes = rendered.includedNoteTexts.flatMap((text, index) => {
    const source = candidates[index];
    return source ? [{ ...source, text }] : [];
  });
  const injectedUserNotes = injectedNotes.slice(
    0,
    userRecent.filter((note) => note.text.replace(/\0/g, '').trim().length > 0)
      .length,
  );
  const injectedWorkspaceNotes = injectedNotes.slice(injectedUserNotes.length);
  const holdout =
    holdoutTurnId !== undefined && memoryHoldoutBucket(holdoutTurnId) === 0;
  const prepared: PreparedTurnRecall = {
    renderedBlock: holdout ? '' : rendered.block,
    privateMemory: userMemoryExcluded,
    holdout,
    scopes: [
      ...(userScopeDir !== null
        ? [
            {
              scope: userScope,
              scopeDir: userScopeDir,
              index: rendered.userIndex,
              notes: injectedUserNotes,
            },
          ]
        : []),
      ...(workspaceScope !== null && workspaceScopeDir !== null
        ? [
            {
              scope: workspaceScope,
              scopeDir: workspaceScopeDir,
              index: rendered.workspaceIndex,
              notes: injectedWorkspaceNotes,
            },
          ]
        : []),
    ],
  };
  if (holdout) return prepared;
  const { referencedTopicFileKeys } =
    await import('@canopy/memory-consolidation/topic-reference');
  if (!userMemoryExcluded) {
    recordInjectedUsage(
      store,
      userScope,
      rendered.userIndex,
      injectedUserNotes,
      referencedTopicFileKeys,
    );
  }
  if (workspaceScope !== null) {
    recordInjectedUsage(
      store,
      workspaceScope,
      rendered.workspaceIndex,
      injectedWorkspaceNotes,
      referencedTopicFileKeys,
    );
  }
  return prepared;
}

function memoryHoldoutBucket(turnId: string): number {
  let hash = 2_166_136_261;
  for (let index = 0; index < turnId.length; index += 1) {
    hash = Math.imul(hash ^ turnId.charCodeAt(index), 16_777_619);
  }
  return (hash >>> 0) % 10;
}
