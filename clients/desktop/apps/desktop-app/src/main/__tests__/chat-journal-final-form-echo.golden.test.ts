/**
 * @jest-environment-options {"releaseFinishedTests": true}
 */
import {
  appendFile,
  mkdtemp,
  readdir,
  readFile,
  rm,
  truncate,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  primaryEffects,
  readDeltaJournal,
} from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/replay';
import { ChatTranscriptOverlay } from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/transcript-overlay';
import {
  ChatDeltaJournalWriter,
  promoteToDeltaJournal,
  type DeltaJournalBoundary,
  type DeltaJournalDiagnostic,
} from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/writer';
import type {
  ChatCoreMutation,
  PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import {
  DELTA_JOURNAL_FILE_NAME,
  encodeDeltaJournalFrame,
  isActiveEffect,
} from '../lib/chat-delta-journal/format';
import '../lib/chat-storage-host-ports';
import type { ChatStorageV2 } from '../lib/chat-storage-v2';
import { ChatTranscriptLog } from '../lib/chat-transcript-log';
import { registerBusyChatChecksDaemonSuite } from '../canopy-runtime/__tests__/busy-chat-checks-daemon-suite';
import { registerDaemonChatAfterCommitSuite } from '../canopy-runtime/__tests__/daemon-chat-after-commit-suite';
import { registerDaemonChatAutoArchiveSuite } from '../canopy-runtime/__tests__/daemon-chat-auto-archive-suite';
import { registerDaemonChatBotResultsSuite } from '../canopy-runtime/__tests__/daemon-chat-bot-results-suite';
import { registerDaemonChatBotTurnEndsSuite } from '../canopy-runtime/__tests__/daemon-chat-bot-turn-ends-suite';
import { registerDaemonChatHandoffSummaryAndPlanFileSyncRouteSuite } from '../canopy-runtime/__tests__/daemon-chat-handoff-summary-and-plan-file-sync-route-suite';
import { registerDaemonChatLimitStatusSuite } from '../canopy-runtime/__tests__/daemon-chat-limit-status-suite';
import { registerDaemonChatSharedIndexReadsSuite } from '../canopy-runtime/__tests__/daemon-chat-shared-index-reads-suite';
import { registerDaemonChatStreamRefusalSuite } from '../canopy-runtime/__tests__/daemon-chat-stream-refusal-suite';
import { registerDaemonChatTurnEndedSuite } from '../canopy-runtime/__tests__/daemon-chat-turn-ended-suite';
import { registerDaemonCursorFolderSuite } from '../canopy-runtime/__tests__/daemon-cursor-folder-suite';
import { registerDaemonSavedTabSuite } from '../canopy-runtime/__tests__/daemon-saved-tab-suite';
import { registerDaemonToolSignInNoticesSuite } from '../canopy-runtime/__tests__/daemon-tool-sign-in-notices-suite';
import * as daemonOwner from '../canopy-runtime/electron-daemon-owner';
import { registerRemoteTurnDaemonOwnedSuite } from '../remote-control/__tests__/remote-turn-daemon-owned-suite';
import {
  createV2Scope,
  message,
  replayedScopeState,
  scopeSource,
} from './helpers/chat-delta-journal-harness';
import { format4Scope } from './helpers/chat-format4-scope';

const DAEMON = { writerPrincipal: 'daemon' } as const;
const LONG_OUTPUT = 'a line of tool output\n'.repeat(4_000);

let root = '';
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'chat-journal-echo-'));
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function commitStreaming(
  writer: ChatDeltaJournalWriter,
  messages: PersistedChatMessage[],
  mutationId = 'echo',
): Promise<void> {
  const current = writer.indexes();
  const next = structuredClone(current);
  next.live.revision += 1;
  next.archive.revision += 1;
  next.recovery.mutationIds = [...next.recovery.mutationIds, mutationId];
  const { applied } = await writer.commit({
    expectedRevision: current.live.revision,
    next,
    writes: [{ chatId: 'c0', kind: 'active-upsert', messages }],
    mutationIds: [mutationId],
  });
  expect(applied).toBe(true);
}

describe('a message written again after it was finished and shortened', () => {
  it.each(['active-upsert', 'active'] as const)(
    'is recognised when an older journal is read back (%s), and a different or misplaced one is refused',
    async (kind) => {
      const log = new ChatTranscriptLog(join(root, 'transcripts'));
      await log.initialize('c0');
      await log.append(
        'c0',
        [message('m1', LONG_OUTPUT)],
        undefined,
        undefined,
        'format4',
      );
      const overlay = await ChatTranscriptOverlay.open(
        'c0',
        {
          exists: () => Promise.resolve(true),
          committedMessageState: (...args) =>
            log.committedMessageState(...args),
          hasCommittedMessage: (...args) => log.hasCommittedMessage(...args),
          matchesCommitted: (...args) => log.matchesCommitted(...args),
          activeMessages: (chatId) => log.activeMessages(chatId),
          activeSnapshot: (chatId) => log.activeSnapshot(chatId),
          iterate: (chatId) => log.iterate(chatId),
          transcriptRevision: async (chatId) =>
            (await log.descriptor(chatId)).transcriptRevision,
        },
        false,
      );
      const apply = (
        text: string,
        id = 'm1',
        how: typeof kind | 'append' = kind,
      ): Promise<unknown> =>
        overlay.apply(
          {
            kind: how,
            chatId: 'c0',
            create: false,
            messages: [message(id, text)],
          },
          2,
        );
      await apply(LONG_OUTPUT);
      await expect(overlay.activeMessages()).resolves.toEqual([]);
      await expect(apply('edited')).rejects.toThrow(
        /Conflicting committed message|conflicts with committed history/,
      );
      await apply('first', 'm2', 'active-upsert');
      await apply('second', 'm3', 'active-upsert');
      await expect(apply('second', 'm3', 'append')).rejects.toThrow(
        'must follow active transcript order',
      );
    },
  );

  it('does not appear twice while the chat goes on', async () => {
    const { store, backend } = await format4Scope(
      join(root, 'v2'),
      'scope',
      scopeSource([{ id: 'c0', messages: [message('u0', 'hello')] }]),
    );
    const runtime = (value: object): ChatCoreMutation => ({
      type: 'runtime.patched',
      chatId: 'c0',
      runtime: { status: 'idle', queuedMessageIds: [], ...value },
    });
    const upsert = (each: PersistedChatMessage): ChatCoreMutation => ({
      type: 'message.upserted',
      chatId: 'c0',
      message: each,
    });
    for (const [mutationId, mutations] of Object.entries({
      start: [
        runtime({
          status: 'streaming',
          activeTurn: { userMessageId: 'u1', startedAt: 5 },
        }),
        upsert(message('u1', 'run the build', 'user')),
      ],
      stream: [upsert(message('m1', LONG_OUTPUT))],
      end: [runtime({})],
    }))
      await backend.transact(() => mutations, {
        source: 'automation',
        mutationId,
      });
    backend.releaseJournal();
    const stored = await new ChatTranscriptLog(
      join(store.directory, 'transcripts'),
    ).committedMessage('c0', 'm1');
    expect(JSON.stringify(stored).length).toBeLessThan(LONG_OUTPUT.length);

    const writer = await ChatDeltaJournalWriter.open(store, DAEMON);
    await commitStreaming(writer, [
      message('m1', LONG_OUTPUT),
      message('m2', 'still streaming'),
    ]);
    const { records } = await readDeltaJournal(
      store.directory,
      'scope',
      JSON.parse(await readFile(store.manifestPath, 'utf8')),
    );
    expect(
      records
        .slice(-1)
        .flatMap(primaryEffects)
        .filter(isActiveEffect)
        .flatMap(({ messages }) => messages.map(({ id }) => id)),
    ).toEqual(['m2']);
    await expect(writer.activeMessages('c0')).resolves.toEqual([
      expect.objectContaining({ id: 'm2' }),
    ]);
    await commitStreaming(writer, [message('m3', 'more')], 'more');
    await writer.checkpoint();
    const reopened = await ChatDeltaJournalWriter.open(store, DAEMON);
    await expect(reopened.activeMessages('c0')).resolves.toEqual([
      expect.objectContaining({ id: 'm2' }),
      expect.objectContaining({ id: 'm3' }),
    ]);
  });
});

describe('a journal that would change a finished message', () => {
  async function conflicting(): Promise<ChatStorageV2> {
    const store = await createV2Scope(
      join(root, 'v2'),
      'scope',
      [
        {
          id: 'c0',
          messages: [message('u1', 'hi', 'user'), message('m2', 'original')],
        },
      ],
      'daemon',
    );
    await promoteToDeltaJournal(store, DAEMON);
    const path = join(store.directory, DELTA_JOURNAL_FILE_NAME);
    const { validEnd } = await readDeltaJournal(store.directory, 'scope');
    await commitStreaming(await ChatDeltaJournalWriter.open(store, DAEMON), [
      message('m3', 'streaming'),
    ]);
    const { records } = await readDeltaJournal(store.directory, 'scope');
    const record = records.at(-1);
    if (record?.v !== 1) throw new Error('Expected one version 1 record');
    const messages = [message('u1', 'hi', 'user'), message('m2', 'edited')];
    const { frame } = encodeDeltaJournalFrame({
      ...record,
      transcripts: [
        { kind: 'active-upsert', chatId: 'c0', create: false, messages },
      ],
    });
    await truncate(path, validEnd);
    await appendFile(path, frame);
    return store;
  }

  it.each<[string, DeltaJournalBoundary | undefined]>([
    ['at once', undefined],
    ['after a crash once the row is set aside', 'echo-quarantined'],
    ['after a crash while saving', 'checkpoint-transcripts-applied'],
  ])(
    'opens %s with the finished message kept and the other set aside once',
    async (_when, crash) => {
      const store = await conflicting();
      if (crash)
        await expect(
          ChatDeltaJournalWriter.open(store, {
            ...DAEMON,
            onBoundary: (point) =>
              point === crash
                ? Promise.reject(new Error('crash'))
                : Promise.resolve(),
          }),
        ).rejects.toThrow('crash');

      if (crash === 'echo-quarantined') {
        const crashed = (await readdir(store.directory)).sort();
        expect(crashed).toContain('delta-journal-echo-quarantine-1.json');
        await expect(replayedScopeState(store)).rejects.toThrow();
        expect((await readdir(store.directory)).sort()).toEqual(crashed);
      }
      const diagnostics: DeltaJournalDiagnostic[] = [];
      const open = (): Promise<ChatDeltaJournalWriter> =>
        ChatDeltaJournalWriter.open(store, {
          ...DAEMON,
          onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
        });
      await open();
      const name = 'delta-journal-echo-quarantine-1.json';
      expect(diagnostics).toEqual([
        {
          kind: 'delta_journal_conflicting_echo_quarantined',
          rowCount: 1,
          journalQuarantineFile: name,
        },
      ]);
      const aside: unknown = JSON.parse(
        await readFile(join(store.directory, name), 'utf8'),
      );
      expect(aside).toMatchObject({
        chatId: 'c0',
        effect: 'active-upsert',
        rows: [message('m2', 'edited')],
      });
      const saved = JSON.stringify((await replayedScopeState(store)).chats.c0);
      expect(saved).toContain('original');
      expect(saved).not.toContain('edited');

      const files = (await readdir(store.directory)).sort();
      expect(
        files.filter((file): boolean =>
          file.startsWith('delta-journal-echo-quarantine-'),
        ),
      ).toEqual([name]);
      await open();
      expect(diagnostics).toHaveLength(1);
      expect((await readdir(store.directory)).sort()).toEqual(files);
    },
  );
});

registerDaemonChatHandoffSummaryAndPlanFileSyncRouteSuite();
registerBusyChatChecksDaemonSuite();
registerDaemonChatLimitStatusSuite();
registerDaemonSavedTabSuite();
registerDaemonCursorFolderSuite();
registerRemoteTurnDaemonOwnedSuite();

jest.setTimeout(60_000);

describe('what the app does after the background service saves a chat', () => {
  let quitHooks: jest.SpyInstance;
  beforeAll(() => {
    quitHooks = jest
      .spyOn(daemonOwner, 'onDaemonOwnerQuit')
      .mockImplementation(() => undefined);
  });
  afterAll(() => {
    quitHooks.mockRestore();
  });

  registerDaemonChatAfterCommitSuite();
  registerDaemonChatStreamRefusalSuite();
  registerDaemonChatTurnEndedSuite();
  registerDaemonChatSharedIndexReadsSuite();
  registerDaemonToolSignInNoticesSuite();
  registerDaemonChatAutoArchiveSuite();
  registerDaemonChatBotTurnEndsSuite();
  registerDaemonChatBotResultsSuite();
});
