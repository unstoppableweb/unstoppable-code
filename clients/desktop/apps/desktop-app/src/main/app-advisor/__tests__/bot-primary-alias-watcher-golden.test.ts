// CAN-7722 golden: a canonical watcher on a Bot's Primary alias. A Bot that
// never existed and a real Bot hidden while Bots are off get the same answer
// as every other Bot the watcher can't find, so the two can't be told apart;
// only a visible Bot with no Primary chat says so. The watcher service, its
// Bot registry and Primary lookup are real; the Bots gate and the saved Bot
// records are replaced, over the watcher store fixture's host mocks.
const mockBotsOn = { value: true };
const mockRecords: unknown[] = [];
jest.mock('../../bots/gate', () => ({
  isBotsExperimentEnabled: (): boolean => mockBotsOn.value,
}));
jest.mock('../../bots/registry-store', () => ({
  getBotRegistryStore: (): unknown => ({
    load: (): Promise<void> => Promise.resolve(),
    snapshot: (): readonly unknown[] => mockRecords,
  }),
}));
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  configure,
  destination,
  mockDirectory,
  service,
  setDirectory,
} from '../../__tests__/watcher-store.fixture';

const withPrimary = 'bot_01m8g0jh55kbd17h10re5kc05y';
const withoutPrimary = 'bot_01m8g0jh55kbd17h10re5kc05z';
const neverExisted = 'bot_01m8g0jh55kbd17h10re5kc060';
const unavailable = {
  ok: false,
  code: 'runtime_unavailable',
  error: 'Watcher target is unavailable.',
};

function savedBot(botId: string, primaryChatId: string | null): unknown {
  return {
    botId,
    kind: 'custom',
    name: 'Release notes',
    description: null,
    glyph: { kind: 'default' },
    pins: [],
    showInSidebar: true,
    pinnedToTop: false,
    primaryChatId,
    primaryRevision: primaryChatId === null ? 0 : 1,
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:00.000Z',
    revision: 1,
    deletedAt: null,
  };
}

let call = 0;
function watchPrimary(botId: string): Promise<unknown> {
  call += 1;
  return service.setupCanonicalChatWatchers({
    destination,
    recipient: { kind: 'root' },
    createdByToolUseId: `primary-alias-${String(call)}`,
    watchers: [
      {
        trigger: 'bot_task_chat_completion',
        target: { botId, taskId: 'home', chatId: 'primary' },
      },
    ],
  });
}

describe("a watcher on a Bot's Primary alias (CAN-7722)", () => {
  beforeAll(async () => {
    // The fixture allows every Bot watcher; access refusals are pinned elsewhere.
    Object.assign(
      jest.requireMock<Record<string, unknown>>(
        '../../app-advisor/chat-watcher-access',
      ),
      { requireChatWatcherBotAccess: (): Promise<void> => Promise.resolve() },
    );
    setDirectory(await mkdtemp(join(tmpdir(), 'bot-primary-alias-')));
    configure();
    mockRecords.push(
      savedBot(withPrimary, '183eb3d2-b78e-4fea-9336-8aba99e9a46e'),
      savedBot(withoutPrimary, null),
    );
  });

  afterAll(async () => {
    await rm(mockDirectory, { recursive: true, force: true });
  });

  beforeEach(() => {
    mockBotsOn.value = true;
  });

  it('answers a Bot that never existed as any Bot it cannot find', async () => {
    await expect(watchPrimary(neverExisted)).resolves.toEqual(unavailable);
  });

  it.each([withPrimary, withoutPrimary])(
    'answers %s the same while Bots are off',
    async (botId) => {
      mockBotsOn.value = false;
      await expect(watchPrimary(botId)).resolves.toEqual(unavailable);
    },
  );

  it('tells a visible Bot with no Primary chat to name a chat', async () => {
    await expect(watchPrimary(withoutPrimary)).resolves.toEqual({
      ok: false,
      code: 'not_found',
      error:
        'This Bot has no Primary chat. Use a concrete chat ID from bots.list_task_chats.',
      rejectedIndex: 0,
    });
  });
});
