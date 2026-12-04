/**
 * CAN-8133 golden: the person answers an agent's Bot proposal from the card
 * in its desktop chat. Covers the one trusted window route (only this
 * computer's live app window main frame is admitted; a Remote Control bridge
 * sender, an untracked window and a child frame are refused; the chat comes
 * from the record), one write per answer, a retried interrupted accept
 * without a second Bot, the outcome message told to the proposing chat
 * exactly once across retries and a restart, no message for an expired
 * proposal, Bots off, and what the card offers for the views the route
 * returns. Remote Control controllers are refused before the bridge in
 * remote-control/__tests__/host-authorization.golden.test.ts; agent routes
 * never reach accept or decline in bot-proposals-golden.test.ts (CAN-8128).
 *
 * CAN-8163: a proposal that still waits for an answer keeps its tool row,
 * and so its card, out of its turn's fold, both when the turn's steps fold
 * into one line and when a reopened chat shows the finished turn folded; an
 * answered one folds as before, and with Bots off nothing changes. What a
 * card reads counts only for its own chat: a fork's copy of the call, a view
 * with no chat, another computer's chat or a failed read never folds the
 * open card in the chat that proposed it.
 *
 * The last block runs the accept with the desktop runtime's own post-create
 * step over a disposable data directory: one Primary chat and one first Task,
 * also after an accept that stopped after the Primary chat (CAN-7722).
 *
 * CAN-8304: each Bot the card creates or changes tells this computer's
 * windows once (`bots:changed`) so their Bot lists re-read at once; a repeat
 * accept and Bots off tell nothing.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const gate = { enabled: true };

jest.mock('electron', () => ({
  app: { isPackaged: false },
  BrowserWindow: { getAllWindows: (): [] => [] },
  ipcMain: { on: jest.fn(), removeHandler: jest.fn(), handle: jest.fn() },
}));
jest.mock('../gate', (): object => ({
  isBotsExperimentEnabled: (): boolean => gate.enabled,
}));

import type { IpcMainInvokeEvent } from 'electron';
import type {
  DesktopAppWindow,
  DesktopIpcEvent,
  DesktopIpcFrame,
  DesktopIpcSender,
} from '../../canopy-runtime/desktop-ipc-caller';
import {
  BOT_GRANTS,
  type BotRecord,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  deriveBotProposalCardModel,
  type BotProposalCardModel,
  type BotProposalCardSource,
} from '@canopy/ui-shared/components/bots/bot-proposal-card-model';
import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import { createDesktopRuntime } from '../../canopy-runtime/desktop-runtime';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { isBotsExperimentEnabled } from '../gate';
import { forwardBotRegistryChanges } from '../registry-change-events';
import {
  createBotRegistryStore,
  type BotRegistryStore,
} from '../registry-store';
import { createBotVisibility } from '../visibility';
import { createBotArchiveService } from '../archive';
import { createBotDeletionService } from '../deletion';
import {
  createBotProposalStore,
  type BotProposalChange,
  type BotProposalRecord,
  type BotProposalStore,
  type BotProposer,
} from '../proposal-store';
import {
  createBotProposalService,
  type BotProposalService,
} from '../proposals';
import {
  createBotProposalNoticeDelivery,
  type BotProposalNoticeDeliveryOutcome,
  type BotProposalNoticeMessage,
} from '../proposal-notices';
import { buildBotProposalView } from '../proposal-view';
import {
  createBotProposalHandlers,
  isLocalAppWindowSender,
  type BotProposalHandlers,
} from '../../ipc/bot-proposals';
import type {
  DisplayBlock,
  DisplayMessage,
} from '@canopy/desktop-shared/types/message-display';
import { brand } from '../../../renderer/src/lib/brand';
import {
  botProposalKeepsOwnRow,
  botProposalReadsOf,
  botProposalWaitsForAnswer,
  readBotProposalCard,
} from '../../../renderer/src/components/chat/bot-proposal-rows';
import { collapsedTurnMessages } from '../../../renderer/src/components/chat/collapsed-turn-messages';
import {
  describeCleanSteps,
  segmentCleanSteps,
  type KeepsOwnRow,
} from '../../../renderer/src/components/chat/tool-step-groups';

const PROJECT = 'workspace-one';
const chat: BotProposer = {
  kind: 'project_agent',
  projectId: PROJECT,
  worktreeId: 'wt',
  chatId: 'c1',
};

function enoent(): Error {
  return Object.assign(new Error('missing'), { code: 'ENOENT' });
}

interface Fixture {
  state: { now: number; botWrites: number; archived: boolean | null };
  hooks: { crashAfterBotWrite: boolean };
  store: () => BotProposalStore;
  service: BotProposalService;
  handlers: (trusted: (event: unknown) => boolean) => BotProposalHandlers;
  list: () => Promise<BotRecord[]>;
  /** The person saves a Bot, edits it, or deletes it, outside any proposal. */
  createBot: (name: string) => Promise<BotRecord>;
  editBot: (bot: BotRecord, description: string) => Promise<void>;
  deleteBot: (bot: BotRecord) => Promise<void>;
  delivered: BotProposalNoticeMessage[];
  chatHolds: Set<string>;
  deliver: { fail: boolean; outcome?: BotProposalNoticeDeliveryOutcome };
  failMark: { once: boolean };
  /** A fresh notice delivery over a fresh store: a restarted app. */
  restartDelivery: () => { flush: () => Promise<void> };
  proposalsWrites: () => number;
  onRegistryCommitted: BotRegistryStore['onCommitted'];
}

function fixture(): Fixture {
  const state = {
    now: Date.UTC(2026, 10, 27),
    botWrites: 0,
    archived: false as boolean | null,
  };
  let bots: string | undefined;
  let proposals: string | undefined;
  let proposalsWrites = 0;
  const failMark = { once: false };
  const projectExists = (id: string): Promise<boolean> =>
    Promise.resolve(id === PROJECT);
  const registry = createBotRegistryStore({
    filePath: '/s/bots.json',
    now: () => new Date(state.now),
    isEnabled: () => gate.enabled,
    projectExists,
    log: () => undefined,
    fileSystem: {
      readFile: () =>
        bots === undefined ? Promise.reject(enoent()) : Promise.resolve(bots),
      rename: () => Promise.resolve(),
      readdir: () => Promise.resolve([]),
      unlink: () => Promise.resolve(),
    },
    writeAtomically: (_path: string, contents: string) => {
      bots = contents;
      state.botWrites += 1;
      return Promise.resolve();
    },
  });
  const visibility = createBotVisibility({
    store: registry,
    isEnabled: () => gate.enabled,
    projectExists,
  });
  // BOTS-27: `core.bots.delete` runs the Bot deletion owner over this
  // registry. These Bots have no activity, Tasks or schedules to stop, so a
  // delete archives the Bot, then tombstones it.
  const archive = createBotArchiveService({
    store: registry,
    isEnabled: () => gate.enabled,
    log: () => undefined,
    beginStops: () => [],
  });
  const deletion = createBotDeletionService({
    store: registry,
    archive,
    isEnabled: () => gate.enabled,
    log: () => undefined,
    hasRunningTurns: () => Promise.resolve(false),
    listTasks: () => Promise.resolve([]),
    archiveTask: () => Promise.resolve(),
    tombstone: (botId, revision) =>
      registry.delete(botId, revision, {
        scope: randomUUID().replaceAll('-', '').padEnd(64, '0'),
        fingerprint: String(revision).padStart(64, '0'),
      }),
    markSchedulesDeleted: () => Promise.resolve([]),
    clearSchedulesDeletedReason: () => Promise.resolve(),
    countArchivedEntries: () => Promise.resolve(0),
    retentionDays: () => Promise.resolve(30),
    removeBotFiles: () => Promise.resolve(),
  });
  const runtime = createDesktopRuntime({
    botsHost: {
      store: registry,
      visibility,
      postCreate: [],
      archive,
      deletion,
    },
  });
  const hooks = { crashAfterBotWrite: false };
  type Runtime = ReturnType<typeof createDesktopRuntime>;
  const wrapped: Pick<Runtime, 'instruction' | 'query'> = {
    instruction: async (operation, input, options) => {
      const result = await runtime.instruction(operation, input, options);
      if (hooks.crashAfterBotWrite) {
        hooks.crashAfterBotWrite = false;
        throw new Error('process died after the Bot write');
      }
      return result;
    },
    query: (operation, input, options) =>
      runtime.query(operation, input, options),
  };
  const store = (): BotProposalStore =>
    createBotProposalStore({
      filePath: '/s/bot-proposals.json',
      now: () => new Date(state.now),
      isEnabled: () => gate.enabled,
      log: () => undefined,
      readFile: (): Promise<string> =>
        proposals === undefined
          ? Promise.reject(enoent())
          : Promise.resolve(proposals),
      rename: (): Promise<void> => Promise.resolve(),
      writeAtomically: (_path: string, contents: string): Promise<void> => {
        if (failMark.once && /"deliveredAt":\s*"/.test(contents)) {
          failMark.once = false;
          return Promise.reject(new Error('disk full'));
        }
        proposals = contents;
        proposalsWrites += 1;
        return Promise.resolve();
      },
    });
  // One store per process, shared by the service and the notices, as in main.
  const shared = store();
  const service = createBotProposalService({
    store: shared,
    isEnabled: () => gate.enabled,
    newProposalId: () => `bot_proposal_${randomUUID()}`,
    newNoticeId: () => `bot-proposal-notice-${randomUUID()}`,
    readVisibleBots: () => visibility.readVisibleBots(),
    proposerProjectIds: () => Promise.resolve(new Set([PROJECT])),
    readChatArchived: () => Promise.resolve(state.archived),
    runtime: () => wrapped,
  });
  const delivered: BotProposalNoticeMessage[] = [];
  const chatHolds = new Set<string>();
  const deliver: Fixture['deliver'] = { fail: false };
  const makeDelivery = (
    over: BotProposalStore = store(),
  ): { flush: () => Promise<void> } =>
    createBotProposalNoticeDelivery({
      store: over,
      // The real route dedupes by the message ID the chat already holds.
      deliver: (message) => {
        if (deliver.fail) return Promise.reject(new Error('chat busy'));
        if (deliver.outcome) return Promise.resolve(deliver.outcome);
        if (chatHolds.has(message.userMessageId))
          return Promise.resolve('already_delivered');
        chatHolds.add(message.userMessageId);
        delivered.push(message);
        return Promise.resolve('submitted');
      },
      brand: { displayName: 'App', toolNamespace: 'app' },
      log: () => undefined,
    });
  const delivery = makeDelivery(shared);
  const person: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'golden',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [BOT_GRANTS.read, BOT_GRANTS.write],
  };
  return {
    state,
    hooks,
    store,
    service,
    onRegistryCommitted: (listener) => registry.onCommitted(listener),
    handlers: (trusted) =>
      createBotProposalHandlers({
        isTrustedSender: trusted,
        isEnabled: () => gate.enabled,
        service: () => service,
        buildView: (record) =>
          buildBotProposalView(record, {
            readVisibleBots: () => visibility.readVisibleBots(),
            projectNames: () => Promise.resolve(new Map([[PROJECT, 'One']])),
          }),
        flushNotices: () => delivery.flush(),
      }),
    list: async () =>
      (await runtime.query('core.bots.list', {}, { caller: person })).bots,
    createBot: async (name) =>
      (
        await runtime.instruction(
          'core.bots.create',
          { name, _meta: { idempotencyKey: `create-${name}` } },
          { caller: person, metadata: { idempotencyKey: `create-${name}` } },
        )
      ).bot,
    editBot: async (bot, description) => {
      const key = `edit-${bot.botId}-${bot.revision}`;
      await runtime.instruction(
        'core.bots.update',
        {
          botId: bot.botId,
          expectedRevision: bot.revision,
          patch: { description },
          _meta: { idempotencyKey: key },
        },
        { caller: person, metadata: { idempotencyKey: key } },
      );
    },
    deleteBot: async (bot) => {
      const key = `delete-${bot.botId}-${bot.revision}`;
      await runtime.instruction(
        'core.bots.delete',
        {
          botId: bot.botId,
          expectedRevision: bot.revision,
          _meta: { idempotencyKey: key },
        },
        { caller: person, metadata: { idempotencyKey: key } },
      );
    },
    delivered,
    chatHolds,
    deliver,
    failMark,
    restartDelivery: () => makeDelivery(),
    proposalsWrites: () => proposalsWrites,
  };
}

const trustAll = (): boolean => true;
const event = {} as IpcMainInvokeEvent;

async function propose(f: Fixture, name = 'Release notes'): Promise<string> {
  return (
    await f.service.propose({
      proposer: chat,
      change: { kind: 'create', draft: { name, pins: [PROJECT] } },
    })
  ).proposalId;
}

async function proposeUpdate(
  f: Fixture,
  bot: BotRecord,
  patch: { name?: string; description?: string },
): Promise<string> {
  return (
    await f.service.propose({
      proposer: chat,
      change: {
        kind: 'update',
        botId: bot.botId,
        expectedRevision: bot.revision,
        patch,
      },
    })
  ).proposalId;
}

/** What the card offers for a view the real route produced: [answer, disabled]. */
function offered(view: unknown, now: number): [string, boolean][] {
  return deriveBotProposalCardModel(
    view as BotProposalCardSource,
    { pending: null, error: null },
    now,
  ).actions.map((a) => [a.answer, a.disabled]);
}

/** The record as a freshly started app reads it from the file. */
async function record(f: Fixture, id: string): Promise<BotProposalRecord> {
  const found = await f
    .store()
    .run((tx) =>
      Promise.resolve(tx.records.find((entry) => entry.proposalId === id)),
    );
  if (!found) throw new Error('missing proposal');
  return found;
}

beforeEach(() => {
  gate.enabled = true;
});

describe('Bot proposal card route (CAN-8133)', () => {
  it('an untrusted sender is refused before anything is read or written', async () => {
    const f = fixture();
    const id = await propose(f);
    const writes = f.proposalsWrites();
    const h = f.handlers(() => false);
    await expect(
      h.get(event, { chatId: 'c1', proposalId: id }),
    ).rejects.toThrow();
    await expect(
      h.answer(event, { chatId: 'c1', proposalId: id, answer: 'accept' }),
    ).rejects.toThrow();
    expect(f.proposalsWrites()).toBe(writes);
    expect((await record(f, id)).state).toBe('open');
  });

  it('the chat comes from the record: a card in another chat reads and answers nothing', async () => {
    const f = fixture();
    const id = await propose(f);
    const h = f.handlers(trustAll);
    expect(await h.get(event, { chatId: 'c2', proposalId: id })).toBeNull();
    expect(
      await h.answer(event, { chatId: 'c2', proposalId: id, answer: 'accept' }),
    ).toEqual({ view: null, error: 'unavailable' });
    expect((await record(f, id)).state).toBe('open');
    expect((await f.list()).map((b) => b.name)).not.toContain('Release notes');
  });

  it('a double accept creates one Bot and tells the chat once', async () => {
    const f = fixture();
    const id = await propose(f);
    const h = f.handlers(trustAll);
    const answer = { chatId: 'c1', proposalId: id, answer: 'accept' };
    const [a, b] = await Promise.all([
      h.answer(event, answer),
      h.answer(event, answer),
    ]);
    expect([a.view?.state, b.view?.state]).toEqual(['accepted', 'accepted']);
    expect([a.error, b.error]).toEqual([null, null]);
    expect(
      (await f.list()).filter((bot) => bot.name === 'Release notes'),
    ).toHaveLength(1);
    await f.restartDelivery().flush();
    expect(f.delivered).toHaveLength(1);
    expect(f.delivered[0]).toMatchObject({
      chatId: 'c1',
      projectId: PROJECT,
      text: 'Bot created: Release notes',
      watcherFired: { kind: 'Bot proposal' },
    });
  });

  it('an interrupted accept shows Try again, and the retry makes no second Bot', async () => {
    const f = fixture();
    const id = await propose(f);
    const h = f.handlers(trustAll);
    f.hooks.crashAfterBotWrite = true;
    const first = await h.answer(event, {
      chatId: 'c1',
      proposalId: id,
      answer: 'accept',
    });
    expect(first.error).toBe('outcome_unknown');
    expect(first.view?.acceptInterrupted).toBe(true);
    const card = deriveBotProposalCardModel(
      first.view as BotProposalCardSource,
      { pending: null, error: first.error },
      f.state.now,
    );
    expect(card.phase).toBe('outcome_unknown');
    // Only an enabled accept (Try again): no decline while the save is unknown.
    expect(card.actions.map((a) => [a.answer, a.disabled])).toEqual([
      ['accept', false],
    ]);
    // A card reopened from the record alone offers the same.
    expect(
      offered(
        await h.get(event, { chatId: 'c1', proposalId: id }),
        f.state.now,
      ),
    ).toEqual([['accept', false]]);
    expect(f.delivered).toHaveLength(0);
    const retry = await h.answer(event, {
      chatId: 'c1',
      proposalId: id,
      answer: 'accept',
    });
    expect(retry).toMatchObject({ error: null, view: { state: 'accepted' } });
    expect(
      (await f.list()).filter((bot) => bot.name === 'Release notes'),
    ).toHaveLength(1);
    await f.restartDelivery().flush();
    expect(f.delivered.map((m) => m.text)).toEqual([
      'Bot created: Release notes',
    ]);
  });

  it('the outcome message is delivered exactly once across a failed try, a lost mark and a restart', async () => {
    const f = fixture();
    const id = await propose(f);
    const h = f.handlers(trustAll);
    f.deliver.fail = true;
    await h.answer(event, { chatId: 'c1', proposalId: id, answer: 'decline' });
    await f.restartDelivery().flush();
    expect(f.delivered).toHaveLength(0);
    f.deliver.fail = false;
    f.failMark.once = true;
    await f.restartDelivery().flush();
    expect(f.delivered).toHaveLength(1);
    expect((await record(f, id)).notices?.[0]?.deliveredAt).toBeNull();
    // Restarted: the chat already holds it, so it is only marked.
    await f.restartDelivery().flush();
    await f.restartDelivery().flush();
    expect(f.delivered.map((m) => m.text)).toEqual([
      'Bot proposal declined: Release notes',
    ]);
    expect((await record(f, id)).notices?.[0]?.deliveredAt).not.toBeNull();
  });

  it('expired and archived proposals offer nothing and tell the chat nothing', async () => {
    const f = fixture();
    const lapsed = await propose(f, 'Lapsed');
    const h = f.handlers(trustAll);
    expect(
      offered(
        await h.get(event, { chatId: 'c1', proposalId: lapsed }),
        f.state.now,
      ),
    ).toEqual([
      ['decline', false],
      ['accept', false],
    ]);
    // Past its 24 hours, a read marks it expired; a late answer changes nothing.
    f.state.now += 25 * 60 * 60 * 1000;
    const read = await h.get(event, { chatId: 'c1', proposalId: lapsed });
    expect(read).toMatchObject({ state: 'expired', refusal: null });
    expect(offered(read, f.state.now)).toEqual([]);
    const late = await h.answer(event, {
      chatId: 'c1',
      proposalId: lapsed,
      answer: 'accept',
    });
    expect(late).toMatchObject({
      error: null,
      view: { state: 'expired', refusal: null },
    });
    expect(offered(late.view, f.state.now)).toEqual([]);
    expect((await f.list()).map((b) => b.name)).not.toContain('Lapsed');
    const g = fixture();
    const id = await propose(g, 'Archived');
    g.state.archived = true;
    const gone = await g
      .handlers(trustAll)
      .answer(event, { chatId: 'c1', proposalId: id, answer: 'accept' });
    expect(gone).toMatchObject({
      error: null,
      view: { state: 'expired', refusal: 'chat_archived' },
    });
    const model = deriveBotProposalCardModel(
      gone.view as BotProposalCardSource,
      { pending: null, error: null },
      g.state.now,
    );
    expect(model.phase).toBe('refused');
    expect(model.actions).toEqual([]);
    await f.restartDelivery().flush();
    await g.restartDelivery().flush();
    expect([...f.delivered, ...g.delivered]).toEqual([]);
  });

  it('a name already in use is refused with its reason, shown on the card and told once', async () => {
    const f = fixture();
    const first = await propose(f, 'Twin');
    const second = await propose(f, 'Twin');
    const h = f.handlers(trustAll);
    await h.answer(event, {
      chatId: 'c1',
      proposalId: first,
      answer: 'accept',
    });
    const clash = await h.answer(event, {
      chatId: 'c1',
      proposalId: second,
      answer: 'accept',
    });
    expect(clash).toMatchObject({
      error: null,
      view: { state: 'open', refusal: 'name_conflict' },
    });
    await h.answer(event, {
      chatId: 'c1',
      proposalId: second,
      answer: 'accept',
    });
    const reopened = await h.get(event, { chatId: 'c1', proposalId: second });
    const model = deriveBotProposalCardModel(
      reopened as BotProposalCardSource,
      { pending: null, error: null },
      f.state.now,
    );
    expect(model.phase).toBe('refused');
    expect(model.actions.map((a) => [a.answer, a.disabled])).toEqual([
      ['decline', false],
      ['accept', false],
    ]);
    await f.restartDelivery().flush();
    expect(f.delivered.map((m) => m.text)).toEqual([
      'Bot created: Twin',
      'Bot proposal not applied: a Bot with that name already exists',
    ]);
  });

  it('Bots off: the card has nothing to read and an answer writes nothing', async () => {
    const f = fixture();
    const id = await propose(f);
    const writes = f.proposalsWrites();
    const botWrites = f.state.botWrites;
    gate.enabled = false;
    const h = f.handlers(trustAll);
    expect(await h.get(event, { chatId: 'c1', proposalId: id })).toBeNull();
    expect(
      await h.answer(event, { chatId: 'c1', proposalId: id, answer: 'accept' }),
    ).toEqual({ view: null, error: 'unavailable' });
    expect(f.proposalsWrites()).toBe(writes);
    expect(f.state.botWrites).toBe(botWrites);
  });

  it('a reopened chat shows the state the record holds', async () => {
    const f = fixture();
    const id = await propose(f);
    const h = f.handlers(trustAll);
    await h.answer(event, { chatId: 'c1', proposalId: id, answer: 'decline' });
    const view = await h.get(event, { chatId: 'c1', proposalId: id });
    const model = deriveBotProposalCardModel(
      view as BotProposalCardSource,
      { pending: null, error: null },
      f.state.now,
    );
    expect(view).toMatchObject({ state: 'declined', pinsAdded: ['One'] });
    expect(model).toMatchObject({ phase: 'declined', actions: [] });
    expect((await f.list()).map((bot) => bot.name)).not.toContain(
      'Release notes',
    );
  });

  it('a create and an update each offer Not now and one accept until answered', async () => {
    const f = fixture();
    const h = f.handlers(trustAll);
    const create = await propose(f, 'Fresh');
    const docs = await f.createBot('Docs');
    const update = await proposeUpdate(f, docs, { name: 'Docs 2' });
    const open = [
      await h.get(event, { chatId: 'c1', proposalId: create }),
      await h.get(event, { chatId: 'c1', proposalId: update }),
    ];
    expect(open).toMatchObject([
      { kind: 'create', state: 'open', botName: null, refusal: null },
      { kind: 'update', state: 'open', botName: 'Docs', refusal: null },
    ]);
    for (const view of open)
      expect(offered(view, f.state.now)).toEqual([
        ['decline', false],
        ['accept', false],
      ]);
    const done = await h.answer(event, {
      chatId: 'c1',
      proposalId: update,
      answer: 'accept',
    });
    expect(done).toMatchObject({ error: null, view: { state: 'accepted' } });
    expect(offered(done.view, f.state.now)).toEqual([]);
    expect((await f.list()).map((b) => b.name)).toContain('Docs 2');
    // CAN-8935: an applied edit wakes nothing; the card shows it applied.
    await f.restartDelivery().flush();
    expect(f.delivered).toHaveLength(0);
  });

  it('a new-Bot card shows its description as one plain line and a Sidebar row only off the default; an update keeps its labelled rows (CAN-8707)', async () => {
    const f = fixture();
    const h = f.handlers(trustAll);
    const card = async (
      draft: Record<string, unknown>,
    ): Promise<ReturnType<typeof deriveBotProposalCardModel>> => {
      const { proposalId } = await f.service.propose({
        proposer: chat,
        change: {
          kind: 'create',
          draft: { name: `Bot ${randomUUID().slice(0, 8)}`, ...draft },
        },
      });
      return deriveBotProposalCardModel(
        (await h.get(event, {
          chatId: 'c1',
          proposalId,
        })) as BotProposalCardSource,
        { pending: null, error: null },
        f.state.now,
      );
    };
    const labels = (model: { rows: readonly { label: string }[] }): string[] =>
      model.rows.map((row) => row.label);

    const plain = await card({
      description: 'Turns rough notes into a checklist.',
      pins: [PROJECT],
      showInSidebar: true,
      pinnedToTop: false,
    });
    expect(plain.summary).toBe('Turns rough notes into a checklist.');
    expect(labels(plain)).toEqual(['Pinned to']);

    expect(await card({})).toMatchObject({ summary: null, rows: [] });

    expect((await card({ showInSidebar: false })).rows).toContainEqual({
      label: 'Sidebar',
      value: 'Hide from the sidebar',
    });
    expect((await card({ pinnedToTop: true })).rows).toContainEqual({
      label: 'Sidebar',
      value: 'Keep at the top',
    });

    const docs = await f.createBot('Docs');
    const { proposalId: update } = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'update',
        botId: docs.botId,
        expectedRevision: docs.revision,
        patch: {
          description: 'Writes the docs.',
          showInSidebar: true,
          pinnedToTop: false,
        },
      },
    });
    const changes = deriveBotProposalCardModel(
      (await h.get(event, {
        chatId: 'c1',
        proposalId: update,
      })) as BotProposalCardSource,
      { pending: null, error: null },
      f.state.now,
    );
    expect(changes.summary).toBeNull();
    expect(changes.rows).toEqual([
      { label: 'Description', value: 'Writes the docs.' },
      { label: 'Sidebar', value: 'Show in the sidebar, not at the top' },
    ]);
  });

  it('only an accepted create asks the chat to offer a first job; a decline and a refusal keep their guidance, and an applied update tells nothing (CAN-8700, CAN-8935)', async () => {
    const f = fixture();
    const h = f.handlers(trustAll);
    const created = await propose(f, 'Twin');
    const clash = await propose(f, 'Twin');
    const declined = await propose(f, 'Later');
    const docs = await f.createBot('Docs');
    const update = await proposeUpdate(f, docs, { name: 'Docs 2' });
    for (const [proposalId, answer] of [
      [created, 'accept'],
      [clash, 'accept'],
      [declined, 'decline'],
      [update, 'accept'],
    ] as const)
      await h.answer(event, { chatId: 'c1', proposalId, answer });
    await f.restartDelivery().flush();
    const firstJob = 'accepted create: the new Bot exists now';
    expect(
      f.delivered.map((m) => [m.text, m.hiddenContextText.includes(firstJob)]),
    ).toEqual([
      ['Bot created: Twin', true],
      ['Bot proposal not applied: a Bot with that name already exists', false],
      ['Bot proposal declined: Later', false],
    ]);
    expect((await f.list()).map((b) => b.name)).toContain('Docs 2');
    const createNotice = f.delivered[0]?.hiddenContextText ?? '';
    // A question first; the hand-off reuses bots.send_message after a fresh bots.get.
    expect(createNotice).toContain('do not send, start or create anything');
    expect(createNotice).toContain('bots.list');
    expect(createNotice).toContain('read each target Bot again with bots.get');
    expect(createNotice).toContain('bots.send_message');
    expect(createNotice).toContain('accepted: the change is done');
  });

  it('an update whose Bot was deleted is refused as unknown_bot and offers only Not now', async () => {
    const f = fixture();
    const h = f.handlers(trustAll);
    const docs = await f.createBot('Docs');
    const id = await proposeUpdate(f, docs, { name: 'Docs 2' });
    await f.deleteBot(docs);
    const gone = await h.answer(event, {
      chatId: 'c1',
      proposalId: id,
      answer: 'accept',
    });
    expect(gone).toMatchObject({
      error: null,
      view: {
        kind: 'update',
        state: 'open',
        botName: null,
        refusal: 'unknown_bot',
      },
    });
    expect(offered(gone.view, f.state.now)).toEqual([['decline', false]]);
    expect(await f.list()).not.toContainEqual(
      expect.objectContaining({ name: 'Docs 2' }),
    );
  });

  it('an update whose Bot changed after the proposal is refused as revision_conflict and applies nothing', async () => {
    const f = fixture();
    const h = f.handlers(trustAll);
    const docs = await f.createBot('Docs');
    const id = await proposeUpdate(f, docs, { name: 'Docs 2' });
    await f.editBot(docs, 'edited by the person');
    const refused = await h.answer(event, {
      chatId: 'c1',
      proposalId: id,
      answer: 'accept',
    });
    expect(refused).toMatchObject({
      error: null,
      view: { state: 'open', refusal: 'revision_conflict' },
    });
    expect(offered(refused.view, f.state.now)).toEqual([['decline', false]]);
    expect((await f.list()).map((b) => b.name)).toEqual(
      expect.not.arrayContaining(['Docs 2']),
    );
  });

  it('a pins and sidebar card offers Don’t ask again; with it checked, later such cards for that Bot read Changes applied (CAN-8702)', async () => {
    const f = fixture();
    const h = f.handlers(trustAll);
    const docs = await f.createBot('Docs');
    const pinsChange = (bot: BotRecord): BotProposalChange => ({
      kind: 'update',
      botId: bot.botId,
      expectedRevision: bot.revision,
      patch: { pins: { add: [PROJECT] } },
    });
    const model = (view: unknown, local = {}): BotProposalCardModel =>
      deriveBotProposalCardModel(
        view as BotProposalCardSource,
        { pending: null, error: null, ...local },
        f.state.now,
      );
    // A change mixing a rename with pins has no checkbox (CAN-8925), and the
    // checkbox sent with it applies nothing.
    const rename = (
      await f.service.propose({
        proposer: chat,
        change: {
          kind: 'update',
          botId: docs.botId,
          expectedRevision: docs.revision,
          patch: { name: 'Docs 2', pins: { add: [PROJECT] } },
        },
      })
    ).proposalId;
    const renameView = await h.get(event, { chatId: 'c1', proposalId: rename });
    expect(model(renameView).dontAskAgain).toBeNull();
    // A rename alone offers its own kind's checkbox.
    const renameOnly = await proposeUpdate(f, docs, { name: 'Docs 3' });
    expect(
      model(await h.get(event, { chatId: 'c1', proposalId: renameOnly }))
        .dontAskAgain?.label,
    ).toBe("Don't ask again for name, description and avatar changes");
    await h.answer(event, {
      chatId: 'c1',
      proposalId: renameOnly,
      answer: 'decline',
    });
    const botWrites = f.state.botWrites;
    expect(
      await h.answer(event, {
        chatId: 'c1',
        proposalId: rename,
        answer: 'accept',
        dontAskAgain: true,
      }),
    ).toMatchObject({ error: null, view: { state: 'open', refusal: null } });
    expect(f.state.botWrites).toBe(botWrites);
    // Only with Apply: a decline carrying it is not a valid answer.
    await expect(
      h.answer(event, {
        chatId: 'c1',
        proposalId: rename,
        answer: 'decline',
        dontAskAgain: true,
      }),
    ).rejects.toThrow(/Invalid/);

    // The pins card: unchecked by default, labelled as on the ticket.
    const first = (
      await f.service.propose({ proposer: chat, change: pinsChange(docs) })
    ).proposalId;
    const firstView = await h.get(event, { chatId: 'c1', proposalId: first });
    expect(model(firstView).dontAskAgain).toEqual({
      label: "Don't ask again for pin and sidebar changes",
      checked: false,
      disabled: false,
    });
    expect(model(firstView, { dontAskAgain: true }).dontAskAgain?.checked).toBe(
      true,
    );
    // The Bot changes before Apply; the pins still apply.
    await f.editBot(docs, 'edited by the person');
    const applied = await h.answer(event, {
      chatId: 'c1',
      proposalId: first,
      answer: 'accept',
      dontAskAgain: true,
    });
    expect(applied).toMatchObject({ error: null, view: { state: 'accepted' } });
    expect(model(applied.view)).toMatchObject({
      message: 'Changes applied.',
      dontAskAgain: null,
    });

    // The next pins and sidebar proposal for this Bot is applied already.
    const next = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'update',
        botId: docs.botId,
        expectedRevision: docs.revision,
        patch: { showInSidebar: false },
      },
    });
    expect(next.applied).not.toBeNull();
    const nextView = await h.get(event, {
      chatId: 'c1',
      proposalId: next.proposalId,
    });
    expect(nextView).toMatchObject({
      state: 'accepted',
      appliedWithoutAsking: true,
    });
    // CAN-8925: one compact line.
    expect(model(nextView)).toMatchObject({
      phase: 'accepted',
      variant: 'note',
      title: 'Applied: changes to Docs',
      message: null,
      actions: [],
      dontAskAgain: null,
    });
    expect(
      (await f.list()).find((bot) => bot.botId === docs.botId)?.showInSidebar,
    ).toBe(false);
  });

  it('the default Bot’s pins and sidebar card has no Don’t ask again, and the checkbox sent anyway saves nothing (CAN-8702)', async () => {
    const f = fixture();
    const h = f.handlers(trustAll);
    const proposed = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'update',
        botId: APP_ADVISOR_BOT_ID,
        expectedRevision: 0,
        patch: { showInSidebar: false },
      },
    });
    expect(proposed.applied).toBeNull();
    const view = await h.get(event, {
      chatId: 'c1',
      proposalId: proposed.proposalId,
    });
    expect(view).toMatchObject({ state: 'open', noStandingChoice: true });
    const model = deriveBotProposalCardModel(
      view as BotProposalCardSource,
      { pending: null, error: null, dontAskAgain: true },
      f.state.now,
    );
    expect(model.phase).toBe('open');
    expect(model.dontAskAgain).toBeNull();
    // A crafted answer with the checkbox is refused before any write.
    const botWrites = f.state.botWrites;
    expect(
      await h.answer(event, {
        chatId: 'c1',
        proposalId: proposed.proposalId,
        answer: 'accept',
        dontAskAgain: true,
      }),
    ).toMatchObject({ view: { state: 'open' } });
    expect(f.state.botWrites).toBe(botWrites);
    expect(await f.service.readAutoApply(APP_ADVISOR_BOT_ID)).toBe(false);
    // A custom Bot's card still offers it.
    const docs = await f.createBot('Docs');
    const custom = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'update',
        botId: docs.botId,
        expectedRevision: docs.revision,
        patch: { showInSidebar: false },
      },
    });
    const customView = await h.get(event, {
      chatId: 'c1',
      proposalId: custom.proposalId,
    });
    expect(customView).not.toHaveProperty('noStandingChoice');
    expect(
      deriveBotProposalCardModel(
        customView as BotProposalCardSource,
        { pending: null, error: null },
        f.state.now,
      ).dontAskAgain,
    ).not.toBeNull();
  });

  it('long text is one plain line with a preview, an instructions card offers its kind, and a create never does (CAN-8925)', () => {
    const base = {
      state: 'open',
      pinsAdded: [],
      pinsRemoved: [],
      expiresAt: new Date(Date.UTC(2030, 0, 1)).toISOString(),
      acceptInterrupted: false,
      refusal: null,
    } as const;
    const text =
      '# Paperwork Explainer: product lead\n\nYou lead one startup: **Paperwork Explainer**.\n\n## Source of truth\n\n- [Design doc](https://example.com/design)\n';
    const now = Date.UTC(2026, 10, 27);
    const instructions = deriveBotProposalCardModel(
      {
        ...base,
        kind: 'instructions',
        botName: 'Paperwork Explainer',
        instructionsEdit: { op: 'append', text },
      },
      { pending: null, error: null },
      now,
    );
    expect(instructions.title).toBe('Instructions for Paperwork Explainer');
    expect(instructions.rows).toEqual([
      {
        label: 'Add to instructions',
        value: 'Paperwork Explainer: product lead',
        preview: { buttonLabel: 'Preview instructions', markdown: text.trim() },
      },
    ]);
    expect(instructions.dontAskAgain?.label).toBe(
      "Don't ask again for instruction changes",
    );
    // Markdown in a first line goes too: list markers, emphasis, link URLs.
    const listed = deriveBotProposalCardModel(
      {
        ...base,
        kind: 'instructions',
        botName: 'Docs',
        instructionsEdit: {
          op: 'replace',
          find: '\n\n- **Read** [the plan](https://example.com) first',
          replaceWith: 'Short.',
        },
      },
      { pending: null, error: null },
      now,
    );
    expect(
      listed.rows.map((row) => [row.value, row.preview !== undefined]),
    ).toEqual([
      ['Read the plan first', true],
      ['Short.', false],
    ]);
    // A new Bot always asks: no checkbox, its description one plain line.
    const create = deriveBotProposalCardModel(
      {
        ...base,
        kind: 'create',
        botName: null,
        name: 'Paperwork Explainer',
        description: '**Snap** the letter.\nGet the next step.',
        instructions: text,
      },
      { pending: null, error: null, dontAskAgain: true },
      now,
    );
    expect(create.dontAskAgain).toBeNull();
    expect(create.summary).toBe('Snap the letter.');
    expect(create.summaryPreview?.buttonLabel).toBe('Preview description');
    expect(create.rows.find((row) => row.label === 'Instructions')?.value).toBe(
      'Paperwork Explainer: product lead',
    );
    // Applied without asking: one line whose preview still opens the text.
    const applied = deriveBotProposalCardModel(
      {
        ...base,
        kind: 'instructions',
        state: 'accepted',
        botName: 'Paperwork Explainer',
        instructionsEdit: { op: 'append', text },
        appliedWithoutAsking: true,
      },
      { pending: null, error: null },
      now,
    );
    expect(applied).toMatchObject({
      variant: 'note',
      title: 'Applied: instructions for Paperwork Explainer',
      notePreview: { buttonLabel: 'Preview instructions' },
    });
  });

  it('a pins card refused because the Bot changed during Apply offers Apply again (CAN-8702)', () => {
    const view: BotProposalCardSource = {
      kind: 'update',
      state: 'open',
      botName: 'Docs',
      pinsAdded: ['One'],
      pinsRemoved: [],
      expiresAt: new Date(Date.UTC(2030, 0, 1)).toISOString(),
      acceptInterrupted: false,
      refusal: 'revision_conflict',
    };
    const model = deriveBotProposalCardModel(
      view,
      { pending: null, error: null },
      Date.UTC(2026, 10, 27),
    );
    expect(model.message).toBe(
      'This Bot changed while the changes were being applied. Apply them again.',
    );
    expect(model.actions.map((action) => action.answer)).toEqual([
      'decline',
      'accept',
    ]);
    expect(model.dontAskAgain).not.toBeNull();
    // A rename refused the same way keeps only Not now.
    const rename = deriveBotProposalCardModel(
      { ...view, name: 'Docs 2', pinsAdded: [] },
      { pending: null, error: null },
      Date.UTC(2026, 10, 27),
    );
    expect(rename.actions.map((action) => action.answer)).toEqual(['decline']);
    expect(rename.dontAskAgain).toBeNull();
  });

  it("only the live main frame of this computer's app window is admitted", async () => {
    const PAGE = 'app://renderer/index.html';
    const appWindow = (
      sid: number,
    ): { window: DesktopAppWindow; event: DesktopIpcEvent } => {
      const frame: DesktopIpcFrame = {
        url: PAGE,
        detached: false,
        isDestroyed: () => false,
      };
      const sender: DesktopIpcSender = {
        id: sid,
        mainFrame: frame,
        getURL: () => PAGE,
        isDestroyed: () => false,
      };
      return {
        window: { isDestroyed: () => false, webContents: sender },
        event: { sender, senderFrame: frame },
      };
    };
    const main = appWindow(1);
    const bridge = appWindow(2);
    const stray = appWindow(3);
    const child: DesktopIpcEvent = {
      sender: main.event.sender,
      senderFrame: { url: PAGE, detached: false, isDestroyed: () => false },
    };
    const options = {
      getAppWindows: (): DesktopAppWindow[] => [main.window, bridge.window],
      packagedRendererUrls: [PAGE],
      resolveRemoteBridgeSender: (sender: DesktopIpcSender): string | null =>
        sender === bridge.window.webContents ? 'controller-device' : null,
    };
    const f = fixture();
    const id = await propose(f);
    // The real handlers, gated by the real sender predicate. The IPC events
    // are fakes: jest has no Electron windows.
    const h = f.handlers((e) =>
      isLocalAppWindowSender(e as DesktopIpcEvent, options),
    );
    const ask = { chatId: 'c1', proposalId: id };
    expect(await h.get(main.event as never, ask)).toMatchObject({
      state: 'open',
    });
    for (const refused of [bridge.event, stray.event, child]) {
      await expect(h.get(refused as never, ask)).rejects.toThrow();
      await expect(
        h.answer(refused as never, { ...ask, answer: 'accept' }),
      ).rejects.toThrow();
    }
    expect((await record(f, id)).state).toBe('open');
    expect((await f.list()).map((b) => b.name)).not.toContain('Release notes');
  });
});

// ---------------------------------------------------------------------------
// CAN-8163: an open proposal's card stays out of its turn's fold
// ---------------------------------------------------------------------------

const DISPATCH_ACTION = `mcp__${brand.tools.namespace}__DispatchAction`;

function toolUse(
  toolUseId: string,
  toolName: string,
  input: unknown,
  output: string,
): DisplayBlock {
  return {
    type: 'tool_use',
    toolUseId,
    toolName,
    input: JSON.stringify(input),
    result: { output, isError: false },
  };
}

function proposeCall(proposalId: string): DisplayBlock {
  return toolUse(
    'propose',
    DISPATCH_ACTION,
    { action: { type: 'bots.propose', payload: { kind: 'create' } } },
    JSON.stringify({ ok: true, proposalId }),
  );
}

const readCall = toolUse(
  'read',
  'Read',
  { file_path: '/repo/README.md' },
  'hello',
);
const REPLY_TEXT = 'I proposed a Bot.';
const reply: DisplayBlock = { type: 'text', text: REPLY_TEXT };

/** A turn that read a file, proposed a Bot and replied, one message a step. */
function turnOf(proposalId: string): DisplayMessage[] {
  return [readCall, proposeCall(proposalId), reply].map((block, index) => ({
    id: `a${String(index + 1)}`,
    role: 'assistant',
    blocks: [block],
    timestamp: index,
  }));
}

/** The same turn as one message (a provider's content array). */
function oneMessageTurnOf(proposalId: string): DisplayMessage[] {
  return [
    {
      id: 'm1',
      role: 'assistant',
      blocks: [readCall, proposeCall(proposalId), reply],
      timestamp: 0,
    },
  ];
}

/** Rows as a person sees them: a folded line with its words, or a row. */
function rows(
  messages: readonly DisplayMessage[],
  keepsOwnRow?: KeepsOwnRow,
): string[] {
  return segmentCleanSteps(messages, keepsOwnRow).map((segment) =>
    segment.kind === 'steps'
      ? `fold: ${describeCleanSteps(segment).label}`
      : `row: ${segment.message.blocks
          .map((block) =>
            block.type === 'tool_use'
              ? block.toolName === DISPATCH_ACTION
                ? 'bots.propose'
                : block.toolName
              : block.type,
          )
          .join(', ')}`,
  );
}

/** A reopened chat's finished turn, folded under "Worked for": only the reply is final. */
function reopened(
  messages: readonly DisplayMessage[],
  keepsOwnRow?: KeepsOwnRow,
): string[] {
  return rows(
    collapsedTurnMessages(
      messages,
      // By content: a fork's copy holds an equal reply, not the same object.
      messages.filter((message) =>
        message.blocks.some(
          (block) => block.type === 'text' && block.text === REPLY_TEXT,
        ),
      ),
      new Set(),
      keepsOwnRow,
    ),
    keepsOwnRow,
  );
}

/** The chat's rule after each card read its proposal through the real route. */
async function ruleAfterReads(
  h: BotProposalHandlers,
  now: number,
  proposalIds: readonly string[],
): Promise<KeepsOwnRow> {
  const waits: Record<string, boolean> = {};
  for (const proposalId of proposalIds)
    waits[proposalId] = botProposalWaitsForAnswer(
      await h.get(event, { chatId: 'c1', proposalId }),
      now,
    );
  return botProposalKeepsOwnRow(waits, brand.tools.namespace);
}

const FOLDED = ['fold: Read 1 file, used 1 tool', 'row: text'];
const KEPT = ['fold: Read 1 file', 'row: bots.propose', 'row: text'];
// In one message the proposal and the reply after it are one row.
const KEPT_ONE_MESSAGE = ['fold: Read 1 file', 'row: bots.propose, text'];
const REOPENED_FOLDED = ['row: text'];
const REOPENED_KEPT = ['row: bots.propose', 'row: text'];

describe("A card answer refreshes this computer's Bot lists (CAN-8304)", () => {
  it('Create Bot and Apply changes each tell the windows once; a repeat accept and Bots off tell nothing', async () => {
    const f = fixture();
    const sent: string[] = [];
    const stop = forwardBotRegistryChanges({
      onCommitted: f.onRegistryCommitted,
      isEnabled: isBotsExperimentEnabled,
      send: () => {
        sent.push(IPC_CHANNELS.botsChanged);
      },
    });
    const h = f.handlers(trustAll);
    const create = {
      chatId: 'c1',
      proposalId: await propose(f),
      answer: 'accept',
    };
    expect((await h.answer(event, create)).error).toBeNull();
    expect(sent).toEqual(['bots:changed']);
    await h.answer(event, create);
    expect(sent).toEqual(['bots:changed']);
    const bot = (await f.list()).find((b) => b.name === 'Release notes');
    if (bot === undefined) throw new Error('the accepted Bot is listed');
    const update = await proposeUpdate(f, bot, { name: 'Release notes 2' });
    expect(
      (
        await h.answer(event, {
          chatId: 'c1',
          proposalId: update,
          answer: 'accept',
        })
      ).error,
    ).toBeNull();
    expect(sent).toEqual(['bots:changed', 'bots:changed']);
    const later = await propose(f, 'Later');
    gate.enabled = false;
    expect(
      await h.answer(event, {
        chatId: 'c1',
        proposalId: later,
        answer: 'accept',
      }),
    ).toEqual({ view: null, error: 'unavailable' });
    expect(sent).toEqual(['bots:changed', 'bots:changed']);
    stop();
  });
});

describe('An open Bot proposal stays out of its turn fold (CAN-8163)', () => {
  it('Bots off, or no proposal rule, folds every turn exactly as before', async () => {
    const f = fixture();
    const id = await propose(f);
    expect(rows(turnOf(id))).toEqual(FOLDED);
    expect(rows(oneMessageTurnOf(id))).toEqual(FOLDED);
    expect(reopened(turnOf(id))).toEqual(REOPENED_FOLDED);
    // With Bots off the route reads nothing, so no card waits for an answer.
    gate.enabled = false;
    const rule = await ruleAfterReads(f.handlers(trustAll), f.state.now, [id]);
    expect(rows(turnOf(id), rule)).toEqual(FOLDED);
    expect(reopened(turnOf(id), rule)).toEqual(REOPENED_FOLDED);
  });

  it('a multi-tool turn keeps an open proposal on its own row; the other steps still fold', async () => {
    const f = fixture();
    const id = await propose(f);
    const rule = await ruleAfterReads(f.handlers(trustAll), f.state.now, [id]);
    expect(rows(turnOf(id), rule)).toEqual(KEPT);
    expect(rows(oneMessageTurnOf(id), rule)).toEqual(KEPT_ONE_MESSAGE);
    // Another chat's tool rows and a turn without a proposal fold as before.
    const noProposal: DisplayMessage[] = [
      { id: 'x1', role: 'assistant', blocks: [readCall], timestamp: 0 },
      {
        id: 'x2',
        role: 'assistant',
        blocks: [toolUse('ls', 'Bash', { command: 'ls' }, 'a')],
        timestamp: 1,
      },
      { id: 'x3', role: 'assistant', blocks: [reply], timestamp: 2 },
    ];
    expect(rows(noProposal, rule)).toEqual(rows(noProposal));
  });

  it('a reopened chat or a restarted app shows an open proposal outside the folded turn', async () => {
    const f = fixture();
    const id = await propose(f);
    // Before any card read it (a restart), the row stays so its card can read.
    const unread = botProposalKeepsOwnRow({}, brand.tools.namespace);
    expect(reopened(turnOf(id), unread)).toEqual(REOPENED_KEPT);
    const rule = await ruleAfterReads(f.handlers(trustAll), f.state.now, [id]);
    expect(reopened(turnOf(id), rule)).toEqual(REOPENED_KEPT);
  });

  it('a refusal another click can get past keeps the card in view; a refusal for good folds', async () => {
    const f = fixture();
    const h = f.handlers(trustAll);
    const first = await propose(f, 'Twin');
    const second = await propose(f, 'Twin');
    await h.answer(event, {
      chatId: 'c1',
      proposalId: first,
      answer: 'accept',
    });
    await h.answer(event, {
      chatId: 'c1',
      proposalId: second,
      answer: 'accept',
    });
    const docs = await f.createBot('Docs');
    const changed = await proposeUpdate(f, docs, { name: 'Docs 2' });
    await f.editBot(docs, 'edited by the person');
    await h.answer(event, {
      chatId: 'c1',
      proposalId: changed,
      answer: 'accept',
    });
    expect(
      await h.get(event, { chatId: 'c1', proposalId: second }),
    ).toMatchObject({ state: 'open', refusal: 'name_conflict' });
    expect(
      await h.get(event, { chatId: 'c1', proposalId: changed }),
    ).toMatchObject({ state: 'open', refusal: 'revision_conflict' });
    const rule = await ruleAfterReads(h, f.state.now, [first, second, changed]);
    expect(rows(turnOf(second), rule)).toEqual(KEPT);
    expect(reopened(turnOf(second), rule)).toEqual(REOPENED_KEPT);
    for (const done of [first, changed]) {
      expect(rows(turnOf(done), rule)).toEqual(FOLDED);
      expect(reopened(turnOf(done), rule)).toEqual(REOPENED_FOLDED);
    }
  });

  it('accepted, declined and expired proposals fold with their turn as before', async () => {
    const f = fixture();
    const h = f.handlers(trustAll);
    const accepted = await propose(f, 'Yes');
    const declined = await propose(f, 'No');
    const lapsed = await propose(f, 'Later');
    await h.answer(event, {
      chatId: 'c1',
      proposalId: accepted,
      answer: 'accept',
    });
    await h.answer(event, {
      chatId: 'c1',
      proposalId: declined,
      answer: 'decline',
    });
    f.state.now += 25 * 60 * 60 * 1000;
    const rule = await ruleAfterReads(h, f.state.now, [
      accepted,
      declined,
      lapsed,
    ]);
    for (const id of [accepted, declined, lapsed]) {
      expect(rows(turnOf(id), rule)).toEqual(FOLDED);
      expect(rows(oneMessageTurnOf(id), rule)).toEqual(FOLDED);
      expect(reopened(turnOf(id), rule)).toEqual(REOPENED_FOLDED);
    }
  });

  it('an answered card folds once its card reads the record again', async () => {
    const f = fixture();
    const h = f.handlers(trustAll);
    const id = await propose(f);
    const turn = oneMessageTurnOf(id);
    const before = await ruleAfterReads(h, f.state.now, [id]);
    expect(rows(turn, before)).toEqual(KEPT_ONE_MESSAGE);
    await h.answer(event, { chatId: 'c1', proposalId: id, answer: 'accept' });
    // The same messages, a new read: the turn folds whole again.
    const after = await ruleAfterReads(h, f.state.now, [id]);
    expect(rows(turn, after)).toEqual(FOLDED);
    expect(reopened(turnOf(id), after)).toEqual(REOPENED_FOLDED);
  });
});

/**
 * A card in `chatId` reads its proposal through the real route, the way
 * `BotProposalToolCard` does; `local` is false for another computer's chat.
 */
function cardRead(
  h: BotProposalHandlers,
  f: Fixture,
  chatId: string | undefined,
  proposalId: string,
  local = true,
): Promise<unknown> {
  return readBotProposalCard(
    { chatId, localChat: local ? chatId : undefined, proposalId },
    (request) => h.get(event, request),
    () => f.state.now,
  );
}

/** The fold rule of a chat's turns, from what its own cards read. */
function ruleOf(chatId: string): KeepsOwnRow {
  return botProposalKeepsOwnRow(
    botProposalReadsOf(chatId),
    brand.tools.namespace,
  );
}

describe('A card read counts only for its own chat (CAN-8163)', () => {
  it("a fork's card reads no proposal and folds its own row; the source chat keeps its open card", async () => {
    const f = fixture();
    const h = f.handlers(trustAll);
    const id = await propose(f);
    const source = turnOf(id);
    // A fork copies the finished turn, proposal ID and all, into a new chat.
    const fork = structuredClone(source);
    expect(await cardRead(h, f, 'c1', id)).toMatchObject({ state: 'open' });
    expect(await cardRead(h, f, 'c1-fork', id)).toBeNull();
    expect(rows(fork, ruleOf('c1-fork'))).toEqual(FOLDED);
    expect(reopened(fork, ruleOf('c1-fork'))).toEqual(REOPENED_FOLDED);
    expect(rows(source, ruleOf('c1'))).toEqual(KEPT);
    expect(reopened(source, ruleOf('c1'))).toEqual(REOPENED_KEPT);
  });

  it('after a restart, opening the fork first leaves the source chat its open card', async () => {
    const f = fixture();
    const h = f.handlers(trustAll);
    // A proposal no card has read yet in this window: an app restart.
    const id = await propose(f);
    expect(await record(f, id)).toMatchObject({ state: 'open' });
    const fork = structuredClone(turnOf(id));
    expect(await cardRead(h, f, 'c1-fork', id)).toBeNull();
    expect(rows(fork, ruleOf('c1-fork'))).toEqual(FOLDED);
    // The source chat has not read it yet: its row stays so its card mounts.
    expect(rows(turnOf(id), ruleOf('c1'))).toEqual(KEPT);
    expect(reopened(turnOf(id), ruleOf('c1'))).toEqual(REOPENED_KEPT);
    expect(await cardRead(h, f, 'c1', id)).toMatchObject({ state: 'open' });
    expect(reopened(turnOf(id), ruleOf('c1'))).toEqual(REOPENED_KEPT);
  });

  it("a read in another chat leaves this chat's reads as they were, so its turns are not split again", async () => {
    const f = fixture();
    const h = f.handlers(trustAll);
    const id = await propose(f);
    await cardRead(h, f, 'c1', id);
    const before = botProposalReadsOf('c1');
    await cardRead(h, f, 'c1-fork', id);
    await cardRead(h, f, 'elsewhere', id, false);
    expect(botProposalReadsOf('c1')).toBe(before);
  });

  it('a view with no chat (a transcript viewer) records nothing and folds as before', async () => {
    const f = fixture();
    const h = f.handlers(trustAll);
    const id = await propose(f);
    await cardRead(h, f, 'c1', id);
    expect(await cardRead(h, f, undefined, id)).toBeNull();
    // That view has no rule: develop's fold.
    expect(rows(turnOf(id))).toEqual(FOLDED);
    expect(rows(turnOf(id), ruleOf('c1'))).toEqual(KEPT);
  });

  it("another computer's chat folds the row in that chat only", async () => {
    const f = fixture();
    const h = f.handlers(trustAll);
    const id = await propose(f);
    await cardRead(h, f, 'c1', id);
    expect(await cardRead(h, f, 'paired-chat', id, false)).toBeNull();
    expect(rows(turnOf(id), ruleOf('paired-chat'))).toEqual(FOLDED);
    expect(rows(turnOf(id), ruleOf('c1'))).toEqual(KEPT);
  });

  it('a failed read hides no card: one known to wait stays, an unread one stays to read again', async () => {
    const f = fixture();
    const h = f.handlers(trustAll);
    // The route refuses (it throws) for a sender it does not trust.
    const refused = f.handlers(() => false);
    const known = await propose(f, 'Known');
    const unread = await propose(f, 'Unread');
    await cardRead(h, f, 'c1', known);
    await expect(cardRead(refused, f, 'c1', known)).rejects.toThrow();
    await expect(cardRead(refused, f, 'c1', unread)).rejects.toThrow();
    expect(rows(turnOf(known), ruleOf('c1'))).toEqual(KEPT);
    expect(rows(turnOf(unread), ruleOf('c1'))).toEqual(KEPT);
    // A later read that works still decides: an answered proposal folds.
    await h.answer(event, {
      chatId: 'c1',
      proposalId: known,
      answer: 'accept',
    });
    await cardRead(h, f, 'c1', known);
    expect(rows(turnOf(known), ruleOf('c1'))).toEqual(FOLDED);
  });
});

describe('Create Bot with the desktop post-create step (CAN-7722)', () => {
  let root = '';
  let previousDataDir: string | undefined;

  beforeAll(async () => {
    previousDataDir = process.env.CANOPY_DATA_DIR;
    root = await mkdtemp(join(tmpdir(), 'bot-card-first-task-'));
    process.env.CANOPY_DATA_DIR = join(root, 'data');
    await mkdir(process.env.CANOPY_DATA_DIR, { recursive: true });
    resetResolvedCanopyDataDirForTests();
  });

  afterAll(async () => {
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    resetResolvedCanopyDataDirForTests();
    await rm(root, { recursive: true, force: true });
  });

  /** The card route over main's runtime: no injected Bots host. */
  function desktopCard(): {
    handlers: BotProposalHandlers;
    service: BotProposalService;
    hooks: { crashAfterBotWrite: boolean };
  } {
    let proposals: string | undefined;
    const runtime = createDesktopRuntime({});
    const hooks = { crashAfterBotWrite: false };
    type Runtime = ReturnType<typeof createDesktopRuntime>;
    const wrapped: Pick<Runtime, 'instruction' | 'query'> = {
      instruction: async (operation, input, options) => {
        const result = await runtime.instruction(operation, input, options);
        if (hooks.crashAfterBotWrite) {
          hooks.crashAfterBotWrite = false;
          throw new Error('process died after the Bot write');
        }
        return result;
      },
      query: (operation, input, options) =>
        runtime.query(operation, input, options),
    };
    const service = createBotProposalService({
      store: createBotProposalStore({
        filePath: '/s/bot-proposals.json',
        now: () => new Date(),
        isEnabled: () => gate.enabled,
        log: () => undefined,
        readFile: (): Promise<string> =>
          proposals === undefined
            ? Promise.reject(enoent())
            : Promise.resolve(proposals),
        rename: (): Promise<void> => Promise.resolve(),
        writeAtomically: (_path: string, contents: string): Promise<void> => {
          proposals = contents;
          return Promise.resolve();
        },
      }),
      isEnabled: () => gate.enabled,
      newProposalId: () => `bot_proposal_${randomUUID()}`,
      newNoticeId: () => `bot-proposal-notice-${randomUUID()}`,
      readVisibleBots: async () =>
        (await runtime.query('core.bots.list', {}, { caller: person })).bots,
      proposerProjectIds: () => Promise.resolve(new Set<string>()),
      readChatArchived: () => Promise.resolve(false),
      runtime: () => wrapped,
    });
    const handlers = createBotProposalHandlers({
      isTrustedSender: trustAll,
      isEnabled: () => gate.enabled,
      service: () => service,
      buildView: (proposal) =>
        buildBotProposalView(proposal, {
          readVisibleBots: async () =>
            (await runtime.query('core.bots.list', {}, { caller: person }))
              .bots,
          projectNames: () => Promise.resolve(new Map<string, string>()),
        }),
      flushNotices: () => Promise.resolve(),
    });
    return { handlers, service, hooks };
  }

  const person: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'golden',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [BOT_GRANTS.read, BOT_GRANTS.write],
  };

  async function exists(path: string): Promise<boolean> {
    try {
      await stat(path);
      return true;
    } catch {
      return false;
    }
  }

  /** What a person and the next start see of the Bot's chats and Tasks. */
  async function botState(botId: BotId): Promise<{
    primaryChats: string[];
    tasks: string[];
    firstTaskCommitted: boolean;
    record: boolean;
  }> {
    const projectId = projectIdForBotId(botId);
    const dir = join(root, 'data', 'app-workspaces', projectId);
    const { getChatStateService } =
      await import('../../services/chat-state-service');
    const { tabs } = await getChatStateService().getCompatibilityTabs({
      projectId,
      worktreeId: BOT_PRIMARY_SCOPE_ID,
    });
    let registry: unknown = null;
    try {
      registry = JSON.parse(
        await readFile(join(dir, 'work-entries.json'), 'utf8'),
      );
    } catch {
      registry = null;
    }
    const entries: unknown[] =
      typeof registry === 'object' &&
      registry !== null &&
      'entries' in registry &&
      Array.isArray(registry.entries)
        ? registry.entries
        : [];
    return {
      primaryChats: tabs
        .filter((tab) => tab.role === 'primary')
        .map((tab) => tab.id),
      tasks: entries.flatMap((entry) =>
        typeof entry === 'object' &&
        entry !== null &&
        'id' in entry &&
        typeof entry.id === 'string'
          ? [entry.id]
          : [],
      ),
      firstTaskCommitted:
        typeof registry === 'object' &&
        registry !== null &&
        'firstTaskCommitted' in registry &&
        registry.firstTaskCommitted === true,
      record: await exists(join(dir, 'first-task-committed')),
    };
  }

  async function proposeBot(
    service: BotProposalService,
    name: string,
  ): Promise<string> {
    return (
      await service.propose({
        proposer: chat,
        change: { kind: 'create', draft: { name, description: 'Helps' } },
      })
    ).proposalId;
  }

  it('Create Bot leaves one Primary chat and one first Task; a second click adds nothing', async () => {
    const { handlers, service } = desktopCard();
    const id = await proposeBot(service, 'Desktop helper');
    const answer = { chatId: 'c1', proposalId: id, answer: 'accept' };
    const [first, second] = await Promise.all([
      handlers.answer(event, answer),
      handlers.answer(event, answer),
    ]);
    expect([first.error, second.error]).toEqual([null, null]);
    expect(first.view?.state).toBe('accepted');
    const accepted = await service.get(id);
    const botId = accepted?.result?.botId;
    if (botId === undefined) throw new Error('missing Bot');
    const state = await botState(botId);
    expect(state).toEqual({
      primaryChats: [expect.any(String)],
      tasks: [`task-${botId.slice('bot_'.length)}`],
      firstTaskCommitted: true,
      record: true,
    });
    // Answering the closed card again writes nothing.
    await handlers.answer(event, answer);
    expect(await botState(botId)).toEqual(state);
  });

  it('an accept that stopped after the Primary chat gets its first Task on Try again, without a second Primary chat or Task', async () => {
    const { handlers, service, hooks } = desktopCard();
    const id = await proposeBot(service, 'Interrupted helper');
    const answer = { chatId: 'c1', proposalId: id, answer: 'accept' };
    hooks.crashAfterBotWrite = true;
    const interrupted = await handlers.answer(event, answer);
    expect(interrupted.error).toBe('outcome_unknown');
    // Its next read (a reopened chat or a restart) still offers Try again,
    // so the card stays out of its turn's fold (CAN-8163).
    const reread = await handlers.get(event, { chatId: 'c1', proposalId: id });
    expect(reread).toMatchObject({ state: 'open', acceptInterrupted: true });
    expect(botProposalWaitsForAnswer(reread, Date.now())).toBe(true);
    const bots = (
      await createDesktopRuntime({}).query(
        'core.bots.list',
        {},
        { caller: person },
      )
    ).bots;
    const botId = bots.find((bot) => bot.name === 'Interrupted helper')?.botId;
    if (botId === undefined) throw new Error('missing Bot');
    const before = await botState(botId);
    expect(before.primaryChats).toHaveLength(1);
    // The state an app stopped between the Primary chat and the Task leaves.
    const dir = join(root, 'data', 'app-workspaces', projectIdForBotId(botId));
    await rm(join(dir, 'work-entries.json'));
    await rm(join(dir, 'first-task-committed'));
    expect(await botState(botId)).toMatchObject({
      primaryChats: before.primaryChats,
      tasks: [],
      record: false,
    });
    const retry = await handlers.answer(event, answer);
    expect(retry).toMatchObject({ error: null, view: { state: 'accepted' } });
    expect(await botState(botId)).toEqual({
      primaryChats: before.primaryChats,
      tasks: [`task-${botId.slice('bot_'.length)}`],
      firstTaskCommitted: true,
      record: true,
    });
    // Once accepted, the card's next read folds it with its turn.
    expect(
      botProposalWaitsForAnswer(
        await handlers.get(event, { chatId: 'c1', proposalId: id }),
        Date.now(),
      ),
    ).toBe(false);
  });
});
