// CAN-7373 golden: a new Bot watcher row is written inert, before the Bot
// access recheck that follows the store write, and goes live only through a
// write the recheck admits. A row left behind by a crash, a failed
// compensating removal or a failed final write never matches or delivers,
// also after a restart or once the same Bot is live again, and the next
// write drops it. The watcher service, its store and its Bot admission are
// real; the Bots gate, the saved Bot records and the host access checks are
// replaced, over the watcher store fixture's host mocks.
const mockRecords: Array<Record<string, unknown>> = [];
jest.mock('../../bots/gate', () => ({
  isBotsExperimentEnabled: (): boolean => true,
}));
jest.mock('../../bots/registry-store', () => ({
  getBotRegistryStore: (): unknown => ({
    load: (): Promise<void> => Promise.resolve(),
    loadForRead: (): Promise<void> => Promise.resolve(),
    snapshot: (): readonly unknown[] => mockRecords,
  }),
}));
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as FileSystem from 'node:fs/promises';
import type * as Admission from '../../bots/bot-effect-admission';
import * as fixture from '../../__tests__/watcher-store.fixture';

type Fixture = typeof fixture;

const actual = jest.requireActual<typeof FileSystem>('node:fs/promises');
const { captureLocalBotEffectAdmission } = jest.requireActual<typeof Admission>(
  '../../bots/bot-effect-admission',
);

const botId = 'bot_01m8g0jh55kbd17h10re5kc05y';
const chatId = '183eb3d2-b78e-4fea-9336-8aba99e9a46e';
const target = { botId, taskId: 'home', chatId };
const LEGACY = 'app-advisor-watchers.json';
const CANONICAL = 'app-advisor-watchers-canonical.json';
const roots: string[] = [];

function savedBot(deletedAt: string | null = null): Record<string, unknown> {
  return {
    botId,
    kind: 'custom',
    name: 'Release notes',
    description: null,
    glyph: { kind: 'default' },
    pins: [],
    showInSidebar: true,
    pinnedToTop: false,
    primaryChatId: chatId,
    primaryRevision: 1,
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:00.000Z',
    revision: 1,
    deletedAt,
  };
}

/** The Bot is deleted; a later {@link reviveBot} makes the same ID live. */
function deleteBot(): void {
  mockRecords[0] = savedBot('2026-11-29T00:00:00.000Z');
}

function reviveBot(): void {
  mockRecords[0] = savedBot();
}

/** The host checks every caller passes; only the Bot record decides. */
function installHostOverrides(): void {
  Object.assign(
    jest.requireMock<Record<string, unknown>>(
      '../../app-advisor/chat-watcher-access',
    ),
    {
      requireChatWatcherBotAccess: (): Promise<void> => Promise.resolve(),
      captureChatWatcherBotAdmission: (): Promise<unknown> =>
        Promise.resolve({
          ...captureLocalBotEffectAdmission(),
          access: { accountEpoch: 1 },
        }),
      resolveChatWatcherTarget: (entry: {
        target: unknown;
      }): Promise<unknown> =>
        Promise.resolve({ kind: 'bot', address: entry.target }),
    },
  );
  Object.assign(
    jest.requireMock<Record<string, unknown>>(
      '../../lib/workspace-context-service',
    ),
    {
      getWorkspaceContextService: (): unknown => ({
        subscribe: (): (() => void) => (): void => undefined,
        accountEpoch: (): number => 1,
      }),
    },
  );
}

/**
 * Each store write renames the canonical file, then the version-1 file. A
 * failing write fails at its first rename, so it publishes nothing; `after`
 * runs once a write has published both files.
 */
function scriptWrites(script: {
  fail?: readonly number[];
  after?: Readonly<Record<number, () => void | Promise<void>>>;
}): void {
  let write = 1;
  fixture.mockRename.mockImplementation(async (from, to) => {
    if (script.fail?.includes(write)) {
      write += 1;
      throw Object.assign(new Error('disk'), { code: 'EIO' });
    }
    await actual.rename(from, to);
    if (String(to).endsWith(LEGACY)) {
      await script.after?.[write]?.();
      write += 1;
    }
  });
}

function watch(service = fixture.service): Promise<unknown> {
  return service.setupCanonicalChatWatchers({
    destination: fixture.destination,
    recipient: { kind: 'root' },
    createdByToolUseId: `admission-pending-${String(Math.random())}`,
    watchers: [
      {
        trigger: 'bot_task_chat_completion',
        target,
        armForNextCompletion: true,
      },
    ],
  });
}

function settle<T>(promise: Promise<T>): Promise<unknown> {
  return promise.then(
    (value) => value,
    (error: unknown) => ({ rejected: String(error) }),
  );
}

let turn = 0;
async function finishTurn(
  inputId = `input-${String((turn += 1))}`,
  { service } = fixture,
): Promise<void> {
  const now = new Date(Date.now() + 1000).toISOString();
  await service.handleCanonicalChatTerminalEvent(
    {
      kind: 'terminal',
      eventId: `terminal-${inputId}`,
      address: target,
      sourceInputId: inputId,
      sourceInputAcceptedAt: now,
      disposition: 'completed',
      occurredAt: now,
      observedAt: now,
      evidence: { sourceOwner: null, resourceIncarnation: 'presenter-test' },
    },
    captureLocalBotEffectAdmission(botId),
  );
  await service.whenChatDeliveriesSettled();
}

/** Watcher IDs in the canonical store: inert (wrapped) and plain. */
async function stored(): Promise<{ inert: string[]; plain: string[] }> {
  const raw = await actual
    .readFile(join(fixture.mockDirectory, CANONICAL), 'utf8')
    .catch(() => '{"watchers":[]}');
  const parsed: unknown = JSON.parse(raw);
  const rows =
    isRecord(parsed) && Array.isArray(parsed.watchers) ? parsed.watchers : [];
  const inert: string[] = [];
  const plain: string[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    if (row.kind === 'watcher_admission_pending' && isRecord(row.watcher))
      inert.push(String(row.watcher.id));
    else if (row.version === 1 && row.status === 'active')
      plain.push(String(row.id));
  }
  return { inert, plain };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A fresh watcher service over the same files, as after an app restart. It
 * re-evaluates the whole watcher module graph in a fresh registry: about 0.7
 * to 0.9 s of CPU per restart locally (its startup reconcile takes a few ms),
 * which a loaded CI runner stretched past Jest's 5 s default. Tests that
 * restart therefore pass a 30 s timeout; nothing in them waits on real time.
 */
async function restart(): Promise<Fixture> {
  let fresh: Fixture | undefined;
  jest.isolateModules(() => {
    fresh = jest.requireActual<Fixture>(
      '../../__tests__/watcher-store.fixture',
    );
    installHostOverrides();
  });
  if (!fresh) throw new Error('The restarted fixture did not load.');
  fresh.setDirectory(fixture.mockDirectory);
  fresh.configure();
  await fresh.service.reconcileAtStartup();
  return fresh;
}

describe('Bot watcher rows stay inert until their admission recheck (CAN-7373)', () => {
  beforeAll(() => {
    installHostOverrides();
  });

  beforeEach(async () => {
    const root = await mkdtemp(join(tmpdir(), 'bot-admission-pending-'));
    roots.push(root);
    fixture.setDirectory(root);
    fixture.configure();
    fixture.resetRename();
    mockRecords.splice(0, mockRecords.length, savedBot());
  });

  afterAll(async () => {
    fixture.resetRename();
    await Promise.all(
      roots.map((root) => rm(root, { recursive: true, force: true })),
    );
  });

  it('arms a watcher the recheck admits, which delivers and survives a restart', async () => {
    await expect(watch()).resolves.toMatchObject({ ok: true });
    const rows = await stored();
    expect(rows.inert).toEqual([]);
    expect(rows.plain).toHaveLength(1);
    const restarted = await restart();
    await finishTurn(undefined, restarted);
    expect(restarted.deliver).toHaveBeenCalledTimes(1);
    expect(restarted.deliver.mock.calls[0]?.[0]).toMatchObject({
      watcherId: rows.plain[0],
    });
  }, 30_000);

  it('removes the row when the recheck refuses and the removal succeeds', async () => {
    scriptWrites({ after: { 1: deleteBot } });
    await expect(watch()).resolves.toMatchObject({ ok: false });
    expect(await stored()).toEqual({ inert: [], plain: [] });
    reviveBot();
    await finishTurn();
    expect(fixture.deliver).not.toHaveBeenCalled();
  });

  it('keeps the row inert when the recheck refuses and the removal fails', async () => {
    scriptWrites({ after: { 1: deleteBot }, fail: [2] });
    await expect(settle(watch())).resolves.toEqual({
      rejected:
        'WatcherRegistrationRollbackError: Watcher registration could not be rolled back.',
    });
    fixture.resetRename();
    const left = await stored();
    expect(left.inert).toHaveLength(1);
    expect(left.plain).toEqual([]);
    reviveBot();
    await finishTurn();
    expect(fixture.deliver).not.toHaveBeenCalled();
    const restarted = await restart();
    await finishTurn(undefined, restarted);
    expect(restarted.deliver).not.toHaveBeenCalled();
    // The next successful write drops it; the new watcher alone is live.
    await expect(watch(restarted.service)).resolves.toMatchObject({
      ok: true,
    });
    const after = await stored();
    expect(after.inert).toEqual([]);
    expect(after.plain).toHaveLength(1);
    expect(after.plain).not.toContain(left.inert[0]);
  }, 30_000);

  it('leaves a row inert when the app stops between the write and the recheck', async () => {
    const crashed = join(fixture.mockDirectory, 'crashed');
    await actual.mkdir(crashed);
    scriptWrites({
      after: {
        1: async () => {
          for (const name of [LEGACY, CANONICAL])
            await copyFile(
              join(fixture.mockDirectory, name),
              join(crashed, name),
            );
        },
      },
    });
    await expect(watch()).resolves.toMatchObject({ ok: true });
    fixture.resetRename();
    for (const name of [LEGACY, CANONICAL])
      await copyFile(join(crashed, name), join(fixture.mockDirectory, name));
    const left = await stored();
    expect(left.inert).toHaveLength(1);
    expect(left.plain).toEqual([]);
    const restarted = await restart();
    await finishTurn(undefined, restarted);
    expect(restarted.deliver).not.toHaveBeenCalled();
  }, 30_000);

  it('fails closed when the write that arms the row fails', async () => {
    scriptWrites({ fail: [2] });
    await expect(settle(watch())).resolves.toEqual({
      rejected: 'Error: disk',
    });
    fixture.resetRename();
    const left = await stored();
    expect(left.inert).toHaveLength(1);
    expect(left.plain).toEqual([]);
    await finishTurn();
    expect(fixture.deliver).not.toHaveBeenCalled();
  });

  describe('an inline reservation and its confirmation', () => {
    const acceptedInputId = 'accepted-input';

    function reserve(): Promise<unknown> {
      return fixture.service.reserveInlineChatWatchers({
        destination: fixture.destination,
        recipient: { kind: 'root' },
        target,
        entries: [{ label: 'Inline watcher' }],
        acceptedInputId,
        commandId: `command-${String(Math.random())}`,
      });
    }

    function confirm(reservationId: string): Promise<unknown> {
      return fixture.service.confirmInlineChatWatchers(reservationId, {
        acceptedInputId,
        disposition: 'started',
        acceptedAt: new Date().toISOString(),
      });
    }

    it('confirms an admitted reservation, which delivers', async () => {
      const reserved = await reserve();
      expect(reserved).toMatchObject({ ok: true });
      const { reservationId } = (
        reserved as { reservation: { reservationId: string } }
      ).reservation;
      await expect(confirm(reservationId)).resolves.toHaveLength(1);
      expect((await stored()).inert).toEqual([]);
      await finishTurn(acceptedInputId);
      expect(fixture.deliver).toHaveBeenCalledTimes(1);
    });

    it('keeps a reserved row inert when its recheck refuses and the removal fails', async () => {
      scriptWrites({ after: { 1: deleteBot }, fail: [2] });
      await expect(settle(reserve())).resolves.toEqual({
        rejected:
          'WatcherRegistrationRollbackError: Watcher registration could not be rolled back.',
      });
      fixture.resetRename();
      expect((await stored()).inert).toHaveLength(1);
      reviveBot();
      await finishTurn(acceptedInputId);
      expect(fixture.deliver).not.toHaveBeenCalled();
    });

    it('keeps a confirmed row inert when its recheck refuses and the removal fails', async () => {
      const reserved = await reserve();
      const { reservationId } = (
        reserved as { reservation: { reservationId: string } }
      ).reservation;
      scriptWrites({ after: { 1: deleteBot }, fail: [2] });
      await expect(settle(confirm(reservationId))).resolves.toEqual({
        rejected:
          'WatcherRegistrationRollbackError: Watcher registration could not be rolled back.',
      });
      fixture.resetRename();
      expect((await stored()).inert).toHaveLength(1);
      reviveBot();
      await finishTurn(acceptedInputId);
      expect(fixture.deliver).not.toHaveBeenCalled();
      const restarted = await restart();
      await finishTurn(acceptedInputId, restarted);
      expect(restarted.deliver).not.toHaveBeenCalled();
    }, 30_000);
  });
});
