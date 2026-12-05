/**
 * The Orchestrator's conversations record with more than one messaging
 * channel (CAN-9004). Slack's part stays exactly where and how it shipped
 * (CAN-7604): the top level of `slack-conversations.json`, so an older
 * desktop sharing the file keeps reading it. Each later channel gets its own
 * entry, titled for the channel, and its own chats in a versioned file of
 * their own, `messaging-conversations.json` (CAN-9039), which an older
 * desktop's rewrite of Slack's file can't drop. A file from a newer desktop
 * is never read, written or set aside: every later channel refuses there
 * until this desktop is updated, and Slack is unaffected. A session of one
 * channel never reads another channel's chat. A break moves Slack's
 * conversations to a new entry, mixes two apps' conversations, lets one
 * app's session read another's transcript, or lets an older desktop's file
 * decide which chats a channel reads.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const mockDir = mkdtempSync(path.join(tmpdir(), 'conversations-record-'));
const mockFile = path.join(mockDir, 'slack-conversations.json');
const mockLaterFile = path.join(mockDir, 'messaging-conversations.json');
const mockEntries: { id: string; title: string }[] = [];
let mockPreferences: Record<string, unknown> = {};

jest.mock('../../lib/paths', () => ({
  getAppAdvisorSlackConversationsFilePath: (): string => mockFile,
  getAppAdvisorMessagingConversationsFilePath: (): string => mockLaterFile,
}));
jest.mock('../../lib/atomic-file', () => ({
  writeFileAtomically: (file: string, data: string): Promise<void> =>
    writeFile(file, data),
}));
jest.mock('../../lib/cowork-work-entries', () => ({
  createWorkEntry: (
    _projectId: string,
    options: { id: string; title: string },
  ): Promise<unknown> => {
    mockEntries.push({ id: options.id, title: options.title });
    return Promise.resolve({
      entry: { id: options.id },
      reusedExistingEmpty: false,
    });
  },
  listWorkEntryIds: (): Promise<string[]> =>
    Promise.resolve(mockEntries.map((entry) => entry.id)),
}));
jest.mock('../../feature-flags', () => ({
  getFeatureFlagService: (): { isEnabled: () => boolean } => ({
    isEnabled: (): boolean => true,
  }),
}));
jest.mock('../../lib/main-process-logging', () => ({
  logMainProcessWarn: (): void => undefined,
}));
jest.mock('../../lib/preferences-store', () => ({
  readPreferencesFile: (): Promise<Record<string, unknown>> =>
    Promise.resolve(mockPreferences),
}));
jest.mock('../../local-only/policy', () => ({
  allowsAutomaticCall: (): boolean => true,
}));
jest.mock('../../agents/agent-default-model', () => ({}));
jest.mock('../host/remote-chat-create', () => ({}));

import {
  conversationsChannelOf,
  conversationsEntryChannels,
  createHostedOrchestratorDesktop,
  isConversationsChat,
  isSlackConversationsChat,
  resolveConversationsEntry,
  resolveSlackConversationsEntry,
  withConversationChannels,
} from '../host/hosted-orchestrator-desktop';

const SLACK_ENTRY = '11111111-1111-4111-8111-111111111111';

function file(at = mockFile): Record<string, unknown> {
  return JSON.parse(readFileSync(at, 'utf8')) as Record<string, unknown>;
}

const TELEGRAM_ENTRY = '22222222-2222-4222-8222-222222222222';

/** Every channel's gate, as a send reads it; flags and listening all on. */
function gates(): ReturnType<typeof createHostedOrchestratorDesktop> {
  return createHostedOrchestratorDesktop({
    chatPort: () => {
      throw new Error('No chat reads here.');
    },
    dispatch: () => Promise.reject(new Error('No sends here.')),
  });
}

beforeEach(() => {
  for (const name of readdirSync(mockDir))
    if (name !== 'slack-conversations.json') rmSync(path.join(mockDir, name));
  mockPreferences = {
    slackOrchestratorRequestsEnabled: true,
    messagingChannelRequestsEnabled: {
      slack: true,
      telegram: true,
      discord: true,
      webhook: true,
    },
  };
  mockEntries.length = 0;
  mockEntries.push({ id: SLACK_ENTRY, title: 'Slack conversations' });
  // As an older desktop wrote it: Slack only.
  writeFileSync(
    mockFile,
    JSON.stringify({
      version: 1,
      entryId: SLACK_ENTRY,
      entryIds: [SLACK_ENTRY],
      chats: [{ chatId: 'slack-chat', entryId: SLACK_ENTRY }],
    }),
  );
});

it("keeps Slack's entry and record as they shipped", async () => {
  expect(await resolveSlackConversationsEntry()).toBe(SLACK_ENTRY);
  expect(await isSlackConversationsChat(SLACK_ENTRY, 'slack-chat')).toBe(true);
  expect(mockEntries).toHaveLength(1);
});

it("gives a later channel its own titled entry beside Slack's", async () => {
  const telegram = await resolveConversationsEntry('telegram');
  expect(telegram).not.toBe(SLACK_ENTRY);
  expect(mockEntries.find((entry) => entry.id === telegram)?.title).toBe(
    'Telegram conversations',
  );
  // Slack's file is untouched: exactly as an older desktop wrote it.
  expect(file()).toEqual({
    version: 1,
    entryId: SLACK_ENTRY,
    entryIds: [SLACK_ENTRY],
    chats: [{ chatId: 'slack-chat', entryId: SLACK_ENTRY }],
  });
  expect(file(mockLaterFile)).toEqual({
    version: 1,
    channels: {
      telegram: { entryId: telegram, entryIds: [telegram], chats: [] },
    },
  });
  // A second resolve reuses it.
  expect(await resolveConversationsEntry('telegram')).toBe(telegram);
  expect(mockEntries).toHaveLength(2);
});

it("never lets one channel read another channel's chat", async () => {
  const telegram = await resolveConversationsEntry('telegram');
  expect(await isConversationsChat('telegram', SLACK_ENTRY, 'slack-chat')).toBe(
    false,
  );
  expect(await isConversationsChat('slack', telegram, 'slack-chat')).toBe(
    false,
  );
  expect(await conversationsChannelOf(SLACK_ENTRY, 'slack-chat')).toBe('slack');
  expect(await conversationsChannelOf(telegram, 'slack-chat')).toBeNull();
  expect(await conversationsEntryChannels()).toEqual(
    new Map([
      [SLACK_ENTRY, 'slack'],
      [telegram, 'telegram'],
    ]),
  );
});

it('marks the entries work-entries:list returns with their channel', async () => {
  const telegram = await resolveConversationsEntry('telegram');
  const listed = await withConversationChannels([
    { id: SLACK_ENTRY, title: 'Slack conversations' },
    { id: telegram, title: 'Telegram conversations' },
    { id: 'another-entry', title: 'Plan the launch' },
  ]);
  expect(listed).toEqual([
    {
      id: SLACK_ENTRY,
      title: 'Slack conversations',
      messagingChannel: 'slack',
    },
    {
      id: telegram,
      title: 'Telegram conversations',
      messagingChannel: 'telegram',
    },
    { id: 'another-entry', title: 'Plan the launch' },
  ]);
});

describe('older and newer desktops (CAN-9039)', () => {
  it("keeps later channels when an older desktop rewrites Slack's file", async () => {
    const telegram = await resolveConversationsEntry('telegram');
    // A desktop released before CAN-9039 writes Slack's fields only.
    writeFileSync(
      mockFile,
      JSON.stringify({
        version: 1,
        entryId: SLACK_ENTRY,
        entryIds: [SLACK_ENTRY],
        chats: [{ chatId: 'slack-chat', entryId: SLACK_ENTRY }],
      }),
    );
    expect(await resolveConversationsEntry('telegram')).toBe(telegram);
    expect(mockEntries).toHaveLength(2);
    expect(await conversationsEntryChannels()).toEqual(
      new Map([
        [SLACK_ENTRY, 'slack'],
        [telegram, 'telegram'],
      ]),
    );
  });

  it("never reads later channels from Slack's file, and keeps what it holds", async () => {
    // A CAN-9004 build kept later channels here; a desktop released before
    // CAN-9039 may have rewritten them since.
    const stale = {
      telegram: {
        entryId: TELEGRAM_ENTRY,
        entryIds: [TELEGRAM_ENTRY],
        chats: [{ chatId: 'telegram-chat', entryId: TELEGRAM_ENTRY }],
      },
    };
    mockEntries.push({ id: TELEGRAM_ENTRY, title: 'Telegram conversations' });
    writeFileSync(
      mockFile,
      JSON.stringify({
        version: 1,
        entryId: SLACK_ENTRY,
        entryIds: [SLACK_ENTRY],
        chats: [{ chatId: 'slack-chat', entryId: SLACK_ENTRY }],
        channels: stale,
        laterKey: 'kept',
      }),
    );
    expect(
      await isConversationsChat('telegram', TELEGRAM_ENTRY, 'telegram-chat'),
    ).toBe(false);
    // A Slack write keeps every key it doesn't know, as it read them.
    mockEntries.splice(0, 1);
    const recreated = await resolveSlackConversationsEntry();
    expect(recreated).not.toBe(SLACK_ENTRY);
    expect(file()).toEqual({
      version: 1,
      entryId: recreated,
      entryIds: [SLACK_ENTRY, recreated],
      chats: [{ chatId: 'slack-chat', entryId: SLACK_ENTRY }],
      channels: stale,
      laterKey: 'kept',
    });
  });

  it.each([2, 2.5, 1e20])(
    "leaves a newer desktop's file (version %p) alone and refuses every later channel",
    async (version) => {
      mockEntries.push({ id: TELEGRAM_ENTRY, title: 'Telegram conversations' });
      const newer = JSON.stringify({
        version,
        channels: {
          telegram: {
            entryId: TELEGRAM_ENTRY,
            entryIds: [TELEGRAM_ENTRY],
            chats: [{ chatId: 'telegram-chat', entryId: TELEGRAM_ENTRY }],
          },
        },
      });
      writeFileSync(mockLaterFile, newer);
      const channels = gates().channels;
      if (channels === undefined) throw new Error('No later channels.');
      for (const channel of ['telegram', 'discord', 'webhook'] as const)
        expect(await channels.requests(channel)).toBe('unavailable');
      expect(
        await isConversationsChat('telegram', TELEGRAM_ENTRY, 'telegram-chat'),
      ).toBe(false);
      expect(
        await conversationsChannelOf(TELEGRAM_ENTRY, 'telegram-chat'),
      ).toBeNull();
      await expect(resolveConversationsEntry('telegram')).rejects.toThrow(
        'newer than this app reads',
      );
      expect(readFileSync(mockLaterFile, 'utf8')).toBe(newer);
      expect(readdirSync(mockDir).sort()).toEqual([
        'messaging-conversations.json',
        'slack-conversations.json',
      ]);
      expect(mockEntries).toHaveLength(2);
      // Slack is unaffected.
      expect(await gates().slackRequests()).toBe('on');
      expect(await resolveSlackConversationsEntry()).toBe(SLACK_ENTRY);
      expect(await isSlackConversationsChat(SLACK_ENTRY, 'slack-chat')).toBe(
        true,
      );
    },
  );

  it.each([
    ['not JSON', '{'],
    ['an array', '[]'],
    ['no version', JSON.stringify({ channels: {} })],
    ['version 0', JSON.stringify({ version: 0, channels: {} })],
    ['a string version', JSON.stringify({ version: '2', channels: {} })],
    [
      'channels that are not an object',
      JSON.stringify({ version: 1, channels: [] }),
    ],
  ])(
    'reads a file holding %s as empty, then sets it aside and starts over',
    async (_label, text) => {
      writeFileSync(mockLaterFile, text);
      expect(await gates().channels?.requests('telegram')).toBe('on');
      expect(await conversationsEntryChannels()).toEqual(
        new Map([[SLACK_ENTRY, 'slack']]),
      );
      const telegram = await resolveConversationsEntry('telegram');
      expect(file(mockLaterFile)).toEqual({
        version: 1,
        channels: {
          telegram: { entryId: telegram, entryIds: [telegram], chats: [] },
        },
      });
      const aside = readdirSync(mockDir).filter((name) =>
        name.startsWith('messaging-conversations.json.corrupt-'),
      );
      expect(aside).toHaveLength(1);
      expect(readFileSync(path.join(mockDir, aside[0] ?? ''), 'utf8')).toBe(
        text,
      );
    },
  );

  it('keeps channels and keys it does not know when it writes', async () => {
    writeFileSync(
      mockLaterFile,
      JSON.stringify({
        version: 1,
        note: 'kept',
        channels: { matrix: { entryId: 'matrix-entry', anything: [1] } },
      }),
    );
    const telegram = await resolveConversationsEntry('telegram');
    expect(file(mockLaterFile)).toEqual({
      version: 1,
      note: 'kept',
      channels: {
        matrix: { entryId: 'matrix-entry', anything: [1] },
        telegram: { entryId: telegram, entryIds: [telegram], chats: [] },
      },
    });
  });

  it('keeps a `__proto__` channel key when it writes', async () => {
    writeFileSync(
      mockLaterFile,
      '{"version":1,"channels":{"__proto__":{"entryId":"odd"}}}',
    );
    await resolveConversationsEntry('telegram');
    const written = readFileSync(mockLaterFile, 'utf8');
    expect(written).toContain('"__proto__"');
    expect(written).toContain('"odd"');
  });

  it("never fails Slack's reads when the later channels' file can't be read", async () => {
    // A directory where the file should be: reading it fails outright.
    mkdirSync(mockLaterFile);
    try {
      expect(await conversationsChannelOf(SLACK_ENTRY, 'slack-chat')).toBe(
        'slack',
      );
      expect(await conversationsEntryChannels()).toEqual(
        new Map([[SLACK_ENTRY, 'slack']]),
      );
      expect(await gates().channels?.requests('telegram')).toBe('unavailable');
      expect(await gates().slackRequests()).toBe('on');
      // A later channel's own reads find nothing rather than failing.
      expect(
        await isConversationsChat('telegram', TELEGRAM_ENTRY, 'telegram-chat'),
      ).toBe(false);
    } finally {
      rmSync(mockLaterFile, { recursive: true, force: true });
    }
    expect(existsSync(mockLaterFile)).toBe(false);
  });
});
