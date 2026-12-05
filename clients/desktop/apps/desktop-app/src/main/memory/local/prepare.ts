import type { LocalMemoryScopeRequest } from '@canopy/desktop-shared/types';
import { readPreferencesFile } from '../../lib/preferences-store';
import { isTrivialMemoryInput } from '../memory-context';
import { localMemoryStore } from './memory-store';
import {
  LOCAL_MEMORY_RECALL_BUDGET,
  renderBotMemoryRecall,
  renderLocalMemoryRecall,
} from './render';
import { resolveLocalMemoryPolicy } from './policy';
import {
  isAllowedMemoryFileKey,
  listTopics,
  type RecentInboxNote,
} from './store';
import { READ_MEMORY_FILE_KEY_PATTERN } from '@canopy/agent-actions/tools/memory';
import type { BoundaryClip } from '@canopy/memory-consolidation/boundary-truncation';
import { getCanopyReleaseFlavor } from '../../lib/app-identity';

const recentNotesBudget = {
  maxNotes: LOCAL_MEMORY_RECALL_BUDGET.recentNotesPerScope,
  maxCharsPerNote: LOCAL_MEMORY_RECALL_BUDGET.recentNoteChars,
};

type TopicKeyParser = (indexExcerpt: string) => string[];

// The last excerpt parsed per scope and the topics it links. An index rarely
// changes between turns, so a batch of injections parses it once.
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

/**
 * Injection is a use of what it carries: the topics its index lines link,
 * found by the parser the consolidation resolver uses
 * (`referencedTopicFileKeys`), and the inbox notes it quotes. Recorded
 * without waiting, in batches. Parsing the excerpt costs milliseconds per
 * scope, so it runs when the batch is applied, never before the turn starts.
 */
function recordInjectedUsage(
  scope: LocalMemoryScopeRequest,
  indexExcerpt: string,
  notes: RecentInboxNote[],
  parse: TopicKeyParser,
): void {
  const scopeDir = localMemoryStore.resolve(scope).dir;
  localMemoryStore.recordUsageSoon(
    scope,
    notes.map((note) => note.fileKey),
    indexExcerpt === ''
      ? undefined
      : (): string[] => topicKeysFor(scopeDir, indexExcerpt, parse),
  );
}

/** Whether ReadMemory opens a file key: its tool schema and the store read. */
function isReadableMemoryFileKey(fileKey: string): boolean {
  return (
    READ_MEMORY_FILE_KEY_PATTERN.test(fileKey) &&
    isAllowedMemoryFileKey(fileKey)
  );
}

/**
 * A scope's index with each long entry shown title-only (CAN-8741). An entry
 * is shortened only when ReadMemory opens its link and the scope's topics
 * folder lists the topic; a failed listing keeps every entry whole.
 */
async function compactIndexForRecall(
  index: BoundaryClip,
  scopeDir: string | null,
): Promise<BoundaryClip> {
  if (scopeDir === null || !index.text) return index;
  const [topics, { compactMemoryIndexForRecall }] = await Promise.all([
    listTopics(scopeDir).catch((): string[] => []),
    // The Markdown parser stays off Electron's startup import path.
    import('@canopy/memory-consolidation/compact-recall'),
  ]);
  const compacted = compactMemoryIndexForRecall(index.text, {
    existingTopics: new Set(topics.map((name) => `topics/${name}.md`)),
    isReadableFileKey: isReadableMemoryFileKey,
  });
  return {
    text: compacted.text,
    truncated: index.truncated || compacted.truncated,
  };
}

export interface PreparedLocalMemory {
  renderedBlock: string;
  privateMemory: boolean;
  holdout: boolean;
  scopes: Array<{
    scope: LocalMemoryScopeRequest;
    scopeDir: string;
    index: string;
    notes: RecentInboxNote[];
  }>;
}

export async function prepareLocalMemoryContext(options: {
  userText: string;
  projectId: string;
  worktreeId: string;
  turnId?: string;
}): Promise<PreparedLocalMemory | null> {
  const preferences = await readPreferencesFile().catch(() => null);
  if (
    !preferences?.localMemoryEnabled ||
    isTrivialMemoryInput(options.userText)
  ) {
    return null;
  }
  // Resolve sentinel-keyed sessions (plan-explore / code-review) to the REAL
  // workspace their memory tools write to; injection and save/search must
  // always read the same directory. A null resolution means the session has
  // no workspace scope — skip workspace memory entirely but keep injecting
  // user-scope memory.
  const policy = await resolveLocalMemoryPolicy({
    projectId: options.projectId,
    worktreeId: options.worktreeId,
  });
  if (policy.kind === 'blocked' || policy.kind === 'bot') return null;
  // Private memory keeps this project's chats away from user-scope memory.
  const userMemoryExcluded = policy.kind === 'scoped' && policy.privateMemory;
  const userScope: LocalMemoryScopeRequest = { scope: 'user' };
  const workspaceScope: LocalMemoryScopeRequest | null =
    policy.kind === 'scoped'
      ? { scope: 'workspace', workspaceId: policy.workspaceId }
      : null;
  const userScopeDir = userMemoryExcluded
    ? null
    : localMemoryStore.resolve(userScope).dir;
  const workspaceScopeDir =
    workspaceScope === null
      ? null
      : localMemoryStore.resolve(workspaceScope).dir;
  const [userIndex, workspaceIndex, userRecent, workspaceRecent] =
    await Promise.all([
      userMemoryExcluded
        ? Promise.resolve({ text: '', truncated: false })
        : localMemoryStore
            .readIndex(userScope)
            .then((index) => compactIndexForRecall(index, userScopeDir)),
      workspaceScope === null
        ? Promise.resolve({ text: '', truncated: false })
        : localMemoryStore
            .readIndex(workspaceScope)
            .then((index) => compactIndexForRecall(index, workspaceScopeDir)),
      userMemoryExcluded
        ? Promise.resolve([])
        : localMemoryStore.readRecentNotes(userScope, recentNotesBudget),
      workspaceScope === null
        ? Promise.resolve([])
        : localMemoryStore.readRecentNotes(workspaceScope, recentNotesBudget),
    ]);
  const rendered = renderLocalMemoryRecall({
    userIndex,
    workspaceIndex,
    recentNotes: [...userRecent, ...workspaceRecent].map((note) => note.text),
  });
  if (!rendered) return null;
  // The final included note can be only a prefix after the block's byte cap.
  // Pair the renderer's exact excerpts with their source identities.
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
  // Internal builds only, injection-only holdout. Memory tools remain available.
  // Stable/RC builds cannot opt in through environment or saved preferences.
  const holdout =
    getCanopyReleaseFlavor() === 'internal' &&
    options.turnId !== undefined &&
    memoryHoldoutBucket(options.turnId) === 0;
  const prepared: PreparedLocalMemory = {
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
  // The Markdown parser stays off Electron's startup import path: it loads
  // on the first injection, and later imports resolve from the cache.
  const { referencedTopicFileKeys } =
    await import('@canopy/memory-consolidation/topic-reference');
  if (!userMemoryExcluded) {
    recordInjectedUsage(
      userScope,
      rendered.userIndex,
      injectedUserNotes,
      referencedTopicFileKeys,
    );
  }
  if (workspaceScope !== null) {
    recordInjectedUsage(
      workspaceScope,
      rendered.workspaceIndex,
      injectedWorkspaceNotes,
      referencedTopicFileKeys,
    );
  }
  return prepared;
}

/** Notes with text, as the renderer counts them. */
function nonEmptyNotes(notes: RecentInboxNote[]): RecentInboxNote[] {
  return notes.filter((note) => note.text.replace(/\0/g, '').trim().length > 0);
}

/** The renderer's exact excerpts paired with their source notes. */
function pairExcerpts(
  notes: RecentInboxNote[],
  excerpts: string[],
): RecentInboxNote[] {
  return excerpts.flatMap((text, index) => {
    const source = notes[index];
    return source ? [{ ...source, text }] : [];
  });
}

/**
 * The Bot-first `<local_memory>` block of a Bot's own chat (BOTS-25 phase
 * 02c), or null. Only a session that started with the memory tools asks for
 * it. The policy is resolved once at turn admission: a `bot` policy gives
 * the Bot's memory first and then the person's user memory; any other
 * result (the experiment off, the Bot deleted or unreadable) gives no block,
 * never a user-only one. The store checks the Bot's admission again after
 * each read, and a refusal there also gives no block.
 */
export async function prepareBotMemoryContext(options: {
  userText: string;
  projectId: string;
  worktreeId: string;
}): Promise<{ renderedBlock: string } | null> {
  const preferences = await readPreferencesFile().catch(() => null);
  if (
    !preferences?.localMemoryEnabled ||
    isTrivialMemoryInput(options.userText)
  ) {
    return null;
  }
  const policy = await resolveLocalMemoryPolicy({
    projectId: options.projectId,
    worktreeId: options.worktreeId,
  });
  if (policy.kind !== 'bot') return null;
  const botScope: LocalMemoryScopeRequest = {
    scope: 'bot',
    botId: policy.botId,
  };
  const userScope: LocalMemoryScopeRequest = { scope: 'user' };
  let reads: [
    Awaited<ReturnType<typeof localMemoryStore.readIndex>>,
    RecentInboxNote[],
    Awaited<ReturnType<typeof localMemoryStore.readIndex>>,
    RecentInboxNote[],
  ];
  try {
    reads = await Promise.all([
      localMemoryStore.readIndex(botScope),
      localMemoryStore.readRecentNotes(botScope, recentNotesBudget),
      localMemoryStore.readIndex(userScope),
      localMemoryStore.readRecentNotes(userScope, recentNotesBudget),
    ]);
  } catch {
    // A Bot refused after its reads, or a read failed: no block at all.
    return null;
  }
  const [botIndex, botRecent, userIndex, userRecent] = reads;
  const rendered = renderBotMemoryRecall({
    botIndex,
    botNotes: botRecent.map((note) => note.text),
    userIndex,
    userNotes: userRecent.map((note) => note.text),
  });
  if (!rendered) return null;
  const { referencedTopicFileKeys } =
    await import('@canopy/memory-consolidation/topic-reference');
  recordInjectedUsage(
    botScope,
    rendered.botIndex,
    pairExcerpts(nonEmptyNotes(botRecent), rendered.includedBotNoteTexts),
    referencedTopicFileKeys,
  );
  recordInjectedUsage(
    userScope,
    rendered.userIndex,
    pairExcerpts(nonEmptyNotes(userRecent), rendered.includedUserNoteTexts),
    referencedTopicFileKeys,
  );
  return { renderedBlock: rendered.block };
}

function memoryHoldoutBucket(turnId: string): number {
  let hash = 2_166_136_261;
  for (let index = 0; index < turnId.length; index += 1) {
    hash = Math.imul(hash ^ turnId.charCodeAt(index), 16_777_619);
  }
  return (hash >>> 0) % 10;
}
