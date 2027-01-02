import type { LocalMemoryScopeRequest } from '@canopy/desktop-shared/types';
import { canopyMemoryEnabled } from '../../lib/canopy-memory-setting';
import { readPreferencesFile } from '../../lib/preferences-store';
import { isTrivialMemoryInput } from '../memory-context';
import { localMemoryStore } from './memory-store';
import { renderBotMemoryRecall } from './render';
import { resolveLocalMemoryPolicy } from './policy';
import { type RecentInboxNote } from './store';
import {
  RECENT_NOTES_BUDGET,
  recordInjectedUsage,
  type TurnRecallStore,
} from '@canopy/memory-store/turn-recall';

const turnRecallStore: TurnRecallStore = {
  dir: (scope) => localMemoryStore.resolve(scope).dir,
  readIndex: (scope) => localMemoryStore.readIndex(scope),
  readRecentNotes: (scope, budget) =>
    localMemoryStore.readRecentNotes(scope, budget),
  recordUsageSoon: (scope, fileKeys, deferredKeys) =>
    localMemoryStore.recordUsageSoon(scope, fileKeys, deferredKeys),
};

function nonEmptyNotes(notes: RecentInboxNote[]): RecentInboxNote[] {
  return notes.filter((note) => note.text.replace(/\0/g, '').trim().length > 0);
}

function pairExcerpts(
  notes: RecentInboxNote[],
  excerpts: string[],
): RecentInboxNote[] {
  return excerpts.flatMap((text, index) => {
    const source = notes[index];
    return source ? [{ ...source, text }] : [];
  });
}

export async function prepareBotMemoryContext(options: {
  userText: string;
  projectId: string;
  worktreeId: string;
}): Promise<{ renderedBlock: string } | null> {
  const preferences = await readPreferencesFile().catch(() => null);
  if (
    preferences === null ||
    isTrivialMemoryInput(options.userText) ||
    !(await canopyMemoryEnabled(preferences))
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
      localMemoryStore.readRecentNotes(botScope, RECENT_NOTES_BUDGET),
      localMemoryStore.readIndex(userScope),
      localMemoryStore.readRecentNotes(userScope, RECENT_NOTES_BUDGET),
    ]);
  } catch {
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
    turnRecallStore,
    botScope,
    rendered.botIndex,
    pairExcerpts(nonEmptyNotes(botRecent), rendered.includedBotNoteTexts),
    referencedTopicFileKeys,
  );
  recordInjectedUsage(
    turnRecallStore,
    userScope,
    rendered.userIndex,
    pairExcerpts(nonEmptyNotes(userRecent), rendered.includedUserNoteTexts),
    referencedTopicFileKeys,
  );
  return { renderedBlock: rendered.block };
}
