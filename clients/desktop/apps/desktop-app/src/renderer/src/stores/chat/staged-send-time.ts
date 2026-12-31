import { isStagedTimeUnknown } from '@canopy/desktop-shared/lib/staged-send-time';
import { registerPairedTeardown } from '@/lib/paired-teardown';
import type { ChatTab } from './types';

type StagedTime = ChatTab['scheduledSendDraft'];

interface StagedSave {
  readonly draft: StagedTime;
  readonly revision?: number;
}

export type NoteCommit = (result: {
  readonly outcome: string;
  readonly revision: number;
}) => void;

const newestSaves = new Map<string, StagedSave>();
const underWay = new Map<string, Promise<unknown>>();

registerPairedTeardown('staged send times', (drops) => {
  for (const chatKey of newestSaves.keys())
    if (drops(chatKey)) newestSaves.delete(chatKey);
});

export async function saveStagedTime(
  chatKey: string,
  draft: StagedTime,
  save: (note: NoteCommit) => Promise<unknown>,
): Promise<void> {
  const entry: StagedSave = { draft };
  newestSaves.set(chatKey, entry);
  let committed = false;
  const run = (): Promise<unknown> =>
    save(({ outcome, revision }) => {
      if (outcome !== 'applied' && outcome !== 'already_applied') return;
      committed = true;
      if (newestSaves.get(chatKey) === entry)
        newestSaves.set(chatKey, { draft, revision });
    });
  const previous = underWay.get(chatKey);
  const saving = previous ? previous.then(run, run) : run();
  underWay.set(chatKey, saving);
  try {
    await saving;
  } finally {
    if (!committed && newestSaves.get(chatKey) === entry)
      newestSaves.delete(chatKey);
    if (underWay.get(chatKey) === saving) underWay.delete(chatKey);
  }
}

function withTime(tab: ChatTab, draft: StagedTime): ChatTab {
  const next = { ...tab };
  if (draft) next.scheduledSendDraft = draft;
  else delete next.scheduledSendDraft;
  return next;
}

export function withStagedTime(
  chatKey: string,
  tab: ChatTab,
  snapshot: {
    readonly revision: number;
    readonly stored: object | undefined;
    readonly shown: ChatTab | undefined;
  },
): ChatTab {
  const saved = newestSaves.get(chatKey);
  if (isStagedTimeUnknown(snapshot.stored))
    return withTime(
      tab,
      saved ? saved.draft : snapshot.shown?.scheduledSendDraft,
    );
  if (!saved) return tab;
  if (saved.revision !== undefined && snapshot.revision >= saved.revision) {
    newestSaves.delete(chatKey);
    return tab;
  }
  return withTime(tab, saved.draft);
}

export function withNewerStagedTime(
  chatKey: string,
  tab: ChatTab,
  pushRevision: number,
): ChatTab {
  const saved = newestSaves.get(chatKey);
  if (!saved) return tab;
  if (saved.revision !== undefined && pushRevision >= saved.revision)
    return tab;
  const next = { ...tab };
  if (saved.draft) next.scheduledSendDraft = saved.draft;
  else delete next.scheduledSendDraft;
  return next;
}
