/**
 * CAN-8128 golden: an agent proposes a Bot change with bots.propose, Electron
 * main records it, and only the person's accept changes a Bot. Covers the
 * proposal record (main-owned file, bounds, expiry, crash replay), the
 * dispatch entry points an agent can reach, and the absence of any agent
 * route to accept or decline.
 */
import { randomUUID } from 'node:crypto';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const gate = { enabled: true, access: true };
type ProposeInput = Parameters<BotProposalService['propose']>[0];
const spy = {
  propose: jest.fn<
    Promise<{
      proposalId: string;
      applied: { proposalId: string; botId: string; revision: number } | null;
    }>,
    [ProposeInput]
  >(() => Promise.resolve({ proposalId: 'bot_proposal_x', applied: null })),
  accept: jest.fn(() => Promise.resolve()),
  decline: jest.fn(() => Promise.resolve()),
  get: jest.fn(() => Promise.resolve(undefined)),
};

jest.mock('electron', () => ({
  app: { isPackaged: false },
  BrowserWindow: { getAllWindows: (): [] => [] },
  ipcMain: { on: jest.fn(), removeHandler: jest.fn(), handle: jest.fn() },
}));
jest.mock('../gate', (): object => ({
  isBotsExperimentEnabled: (): boolean => gate.enabled,
}));
// The caller's access as the shared Bot-effect admission sees it: checked at
// capture and again whenever the admission is asserted.
jest.mock('../bot-effect-admission', (): object => {
  const actual = jest.requireActual<typeof Admission>(
    '../bot-effect-admission',
  );
  const { DiscoveryError } = jest.requireActual<typeof DiscoveryErrors>(
    '../../project-discovery/errors',
  );
  const refusal = (): Error =>
    new DiscoveryError('advisor_access_disabled', 'off');
  const admission: Admission.BotEffectAdmission = {
    refresh: (): Promise<void> => Promise.resolve(),
    assertCurrent: (): true => {
      if (!gate.access) throw refusal();
      return true;
    },
    withBot: (): Admission.BotEffectAdmission => admission,
  };
  return {
    ...actual,
    captureBotEffectAdmission: (): Promise<object> =>
      gate.access
        ? Promise.resolve({ ...admission, access: { accountEpoch: 1 } })
        : Promise.reject(refusal()),
  };
});
// CAN-8696: the direct instructions changes, over in-memory instructions.
const direct: { changes: BotInstructionsChatChanges | null } = {
  changes: null,
};
jest.mock('../proposals-host', (): object => ({
  getBotProposalService: (): typeof spy => spy,
  getBotInstructionsChatChanges: (): BotInstructionsChatChanges => {
    if (direct.changes === null) throw new Error('no instructions changes');
    return direct.changes;
  },
}));

import type * as Admission from '../bot-effect-admission';
import type * as DiscoveryErrors from '../../project-discovery/errors';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import {
  BOT_GRANTS,
  type BotRecord,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  BOT_ACTION_TYPES,
  botActionSchema,
  botsProposeActionSchema,
} from '@canopy/agent-actions/families/bots/actions';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
} from '@canopy/desktop-shared/types';
import {
  createDesktopProjectBotPort,
  unattendedDeliveryHost,
} from '../../agent-actions/desktop-project-bot-port';
import { dispatchActionSchema } from '../../app-advisor/definitions';
import { createAppAdvisorToolRuntime } from '../../app-advisor/runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import { createDesktopRuntime } from '../../canopy-runtime/desktop-runtime';
import { dispatchBotProposeAction } from '../../project-discovery/bots/propose';
import { createBotRegistryStore } from '../registry-store';
import { createBotVisibility } from '../visibility';
import { createBotArchiveService } from '../archive';
import { createBotDeletionService } from '../deletion';
import {
  BotProposalError,
  createBotProposalStore,
  type BotProposalChange,
  type BotProposalStore,
  type BotProposer,
} from '../proposal-store';
import {
  BOT_PROPOSAL_MAX_OPEN_PER_CHAT,
  createBotProposalService,
  type BotProposalService,
} from '../proposals';
import {
  applyBotInstructionsEdit,
  BotInstructionsChangeError,
  createBotInstructionsChatChanges,
  type BotInstructionsChatChanges,
  type BotInstructionsIo,
} from '../instructions-change';
import { endBotChatTurn, recordBotChatTurnOrigin } from '../memory-session';
import { InstructionsChangedError } from '../../lib/chat-project-instructions';

const PROJECT = 'workspace-one';
const OTHER = 'workspace-two';
const chat: BotProposer = {
  kind: 'project_agent',
  projectId: PROJECT,
  worktreeId: 'wt',
  chatId: 'c1',
};

function enoent(): Error {
  return Object.assign(new Error('missing'), { code: 'ENOENT' });
}

type Runtime = ReturnType<typeof createDesktopRuntime>;

/**
 * Bots and proposals over in-memory files (or, with `dir`, a real proposals
 * file), with the real registry behind the real desktop runtime.
 */
interface Fixture {
  state: {
    enabled: boolean;
    archived: boolean | null;
    now: number;
    botWrites: number;
    /** Projects the registry no longer finds, so a pin to one is refused. */
    goneProjects: Set<string>;
  };
  hooks: {
    crashAfterBotWrite: boolean;
    afterWrite?: (operation: string, step: string) => Promise<void>;
    /** Runs when a service first loads the in-memory proposals, inside its write queue. */
    onProposalsLoad?: () => Promise<void>;
  };
  service: BotProposalService;
  makeService: () => BotProposalService;
  runtime: Runtime;
  person: CanopyCallerDescriptor;
  list: () => Promise<BotRecord[]>;
  personUpdate: (
    botId: string,
    expectedRevision: number,
    patch: { description?: string },
    key: string,
  ) => Promise<void>;
  personDelete: (bot: BotRecord) => Promise<void>;
  /** The in-memory proposals file, or undefined before the first write. */
  proposalsText: () => string | undefined;
  setProposalsText: (text: string) => void;
  proposalsFile: string;
  instructions: MemoryInstructions;
}

/**
 * Bot instructions in memory with the settings editor's revision check: a
 * save at a revision other than the last one is InstructionsChangedError.
 */
interface MemoryInstructions {
  io: BotInstructionsIo;
  text: (botId: string) => string;
  /** The person's own save in Bot settings. */
  personSave: (botId: string, content: string) => void;
  hooks: {
    beforeSave?: () => void;
    crashAfterSave?: boolean;
    /** The save fails without writing, its outcome unknown to the caller. */
    crashBeforeSave?: boolean;
  };
  saves: number;
}

function memoryInstructions(): MemoryInstructions {
  const files = new Map<string, { content: string; revision: number }>();
  const file = (botId: string): { content: string; revision: number } =>
    files.get(botId) ?? { content: 'Be brief.\n', revision: 0 };
  const memory: MemoryInstructions = {
    hooks: {},
    saves: 0,
    text: (botId) => file(botId).content,
    personSave: (botId, content) => {
      files.set(botId, { content, revision: file(botId).revision + 1 });
    },
    io: {
      read: (botId) => {
        const { content, revision } = file(botId);
        return Promise.resolve({ content, revision: String(revision) });
      },
      save: (botId, request) => {
        const hook = memory.hooks.beforeSave;
        memory.hooks.beforeSave = undefined;
        hook?.();
        const current = file(botId);
        if (String(current.revision) !== request.revision)
          return Promise.reject(new InstructionsChangedError('changed'));
        if (memory.hooks.crashBeforeSave) {
          memory.hooks.crashBeforeSave = false;
          return Promise.reject(new Error('process died before the save'));
        }
        files.set(botId, {
          content: request.content,
          revision: current.revision + 1,
        });
        memory.saves += 1;
        if (memory.hooks.crashAfterSave) {
          memory.hooks.crashAfterSave = false;
          return Promise.reject(new Error('process died after the save'));
        }
        return Promise.resolve(String(current.revision + 1));
      },
    },
  };
  return memory;
}

function fixture(
  opts: { archived?: boolean | null; dir?: string } = {},
): Fixture {
  const state = {
    enabled: true,
    archived: opts.archived === undefined ? false : opts.archived,
    now: Date.UTC(2026, 10, 27),
    botWrites: 0,
    goneProjects: new Set<string>(),
  };
  let bots: string | undefined;
  let proposals: string | undefined;
  const projectExists = (id: string): Promise<boolean> =>
    Promise.resolve(
      (id === PROJECT || id === OTHER) && !state.goneProjects.has(id),
    );
  const registry = createBotRegistryStore({
    filePath: '/s/bots.json',
    now: () => new Date(state.now),
    isEnabled: () => state.enabled,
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
    isEnabled: () => state.enabled,
    projectExists,
  });
  // BOTS-27: `core.bots.delete` runs the Bot deletion owner over this
  // registry. These Bots have no activity, Tasks or schedules to stop, so a
  // delete archives the Bot, then tombstones it.
  const archive = createBotArchiveService({
    store: registry,
    isEnabled: () => state.enabled,
    log: () => undefined,
    beginStops: () => [],
  });
  const deletion = createBotDeletionService({
    store: registry,
    archive,
    isEnabled: () => state.enabled,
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
  const hooks: Fixture['hooks'] = { crashAfterBotWrite: false };
  const wrapped: Pick<Runtime, 'instruction' | 'query'> = {
    instruction: async (operation, input, options) => {
      const result = await runtime.instruction(operation, input, options);
      if (hooks.crashAfterBotWrite) {
        hooks.crashAfterBotWrite = false;
        throw new Error('process died after the Bot write');
      }
      // Keys read `bots.proposal:<proposalId>:<step>[:<parameters hash>]`.
      const step = (options?.metadata?.idempotencyKey ?? '').split(':')[2];
      await hooks.afterWrite?.(operation, step ?? '');
      return result;
    },
    query: (operation, input, options) =>
      runtime.query(operation, input, options),
  };
  const proposalsFile =
    opts.dir === undefined
      ? '/s/bot-proposals.json'
      : join(opts.dir, 'bot-proposals.json');
  const makeStore = (): BotProposalStore =>
    createBotProposalStore({
      filePath: proposalsFile,
      now: () => new Date(state.now),
      isEnabled: () => state.enabled,
      log: () => undefined,
      ...(opts.dir === undefined
        ? {
            readFile: async (): Promise<string> => {
              await hooks.onProposalsLoad?.();
              if (proposals === undefined) throw enoent();
              return proposals;
            },
            rename: (): Promise<void> => Promise.resolve(),
            writeAtomically: (
              _path: string,
              contents: string,
            ): Promise<void> => {
              proposals = contents;
              return Promise.resolve();
            },
          }
        : {}),
    });
  const instructions = memoryInstructions();
  const makeService = (): BotProposalService =>
    createBotProposalService({
      instructions: instructions.io,
      store: makeStore(),
      isEnabled: () => state.enabled,
      newProposalId: () => `bot_proposal_${randomUUID()}`,
      readVisibleBots: () => visibility.readVisibleBots(),
      proposerProjectIds: () => Promise.resolve(new Set([PROJECT])),
      readChatArchived: () => Promise.resolve(state.archived),
      runtime: () => wrapped,
    });
  const person: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'golden',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [BOT_GRANTS.read, BOT_GRANTS.write],
  };
  const list = async (): Promise<BotRecord[]> =>
    (await runtime.query('core.bots.list', {}, { caller: person })).bots;
  const personUpdate = (
    botId: string,
    expectedRevision: number,
    patch: { description?: string },
    key: string,
  ): Promise<void> =>
    runtime
      .instruction(
        'core.bots.update',
        { botId, expectedRevision, patch, _meta: { idempotencyKey: key } },
        { caller: person, metadata: { idempotencyKey: key } },
      )
      .then(() => undefined);
  const personDelete = (bot: BotRecord): Promise<void> => {
    const key = `delete-${bot.botId}-${bot.revision}`;
    return runtime
      .instruction(
        'core.bots.delete',
        {
          botId: bot.botId,
          expectedRevision: bot.revision,
          _meta: { idempotencyKey: key },
        },
        { caller: person, metadata: { idempotencyKey: key } },
      )
      .then(() => undefined);
  };
  return {
    state,
    hooks,
    service: makeService(),
    makeService,
    runtime,
    person,
    list,
    personUpdate,
    personDelete,
    proposalsText: () => proposals,
    setProposalsText: (text: string): void => {
      proposals = text;
    },
    proposalsFile,
    instructions,
  };
}

describe('Bot proposals (CAN-8128)', () => {
  it('nothing changes until accept; accept creates as the person', async () => {
    const f = fixture();
    const before = f.state.botWrites;
    const { proposalId } = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'create',
        draft: { name: 'Release notes', pins: [PROJECT] },
      },
    });
    expect(f.state.botWrites).toBe(before);
    expect((await f.list()).map((b) => b.name)).not.toContain('Release notes');
    const result = await f.service.accept(proposalId);
    const bot = (await f.list()).find((b) => b.botId === result.botId);
    expect(bot?.name).toBe('Release notes');
    expect(bot?.pins.map((p) => p.projectId)).toEqual([PROJECT]);
    await expect(f.service.accept(proposalId)).rejects.toMatchObject({
      reason: 'accepted',
    });
    await expect(f.service.decline(proposalId)).rejects.toMatchObject({
      reason: 'accepted',
    });
  });

  it('a rename proposed at the current revision is refused at accept once the Bot changed', async () => {
    const f = fixture();
    const created = await f.service.accept(
      (
        await f.service.propose({
          proposer: chat,
          change: { kind: 'create', draft: { name: 'A' } },
        })
      ).proposalId,
    );
    const { proposalId } = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'update',
        botId: created.botId,
        expectedRevision: created.revision,
        patch: { name: 'B' },
      },
    });
    await f.personUpdate(
      created.botId,
      created.revision,
      { description: 'Person' },
      'p1',
    );
    await expect(f.service.accept(proposalId)).rejects.toMatchObject({
      reason: 'revision_conflict',
      outcomeUnknown: false,
    });
    expect((await f.list()).find((b) => b.botId === created.botId)?.name).toBe(
      'A',
    );
    expect((await f.service.get(proposalId))?.state).toBe('open');
    expect((await f.service.get(proposalId))?.acceptStartedAt).toBeNull();
  });

  it('delete and unknown fields are not proposable', () => {
    const base = { type: 'bots.propose' };
    expect(
      botActionSchema.safeParse({ ...base, kind: 'delete', botId: 'bot_x' })
        .success,
    ).toBe(false);
    expect(
      botActionSchema.safeParse({
        ...base,
        kind: 'create',
        draft: { name: 'X', tools: ['*'] },
      }).success,
    ).toBe(false);
    expect(
      botActionSchema.safeParse({
        ...base,
        kind: 'update',
        botId: 'bot_x',
        expectedRevision: 1,
        patch: { model: 'x' },
      }).success,
    ).toBe(false);
    expect(
      botActionSchema.safeParse({
        ...base,
        kind: 'update',
        botId: 'bot_x',
        expectedRevision: 1,
        patch: {},
      }).success,
    ).toBe(false);
    expect(
      botActionSchema.safeParse({
        ...base,
        kind: 'create',
        draft: { name: 'X' },
      }).success,
    ).toBe(true);
  });

  it('default Bot rename, unknown Bot, invisible pins and name clash are refused at propose', async () => {
    const f = fixture();
    await expect(
      f.service.propose({
        proposer: chat,
        change: {
          kind: 'update',
          botId: APP_ADVISOR_BOT_ID,
          expectedRevision: 0,
          patch: { name: 'X' },
        },
      }),
    ).rejects.toMatchObject({ reason: 'default_bot_protected' });
    await expect(
      f.service.propose({
        proposer: chat,
        change: {
          kind: 'update',
          botId: 'bot_01jcrb6qz2v0m4n8t9xyz5abcd',
          expectedRevision: 0,
          patch: { name: 'X' },
        },
      }),
    ).rejects.toMatchObject({ reason: 'unknown_bot' });
    await expect(
      f.service.propose({
        proposer: chat,
        change: { kind: 'create', draft: { name: 'X', pins: [OTHER] } },
      }),
    ).rejects.toMatchObject({ reason: 'unknown_project' });
    await f.service.accept(
      (
        await f.service.propose({
          proposer: chat,
          change: { kind: 'create', draft: { name: 'Dup' } },
        })
      ).proposalId,
    );
    await expect(
      f.service.propose({
        proposer: chat,
        change: { kind: 'create', draft: { name: 'dup' } },
      }),
    ).rejects.toMatchObject({ reason: 'name_conflict' });
  });

  it('expires after 24h and on an archived chat; declined is final', async () => {
    const f = fixture();
    const a = await f.service.propose({
      proposer: chat,
      change: { kind: 'create', draft: { name: 'Late' } },
    });
    f.state.now += 24 * 60 * 60 * 1000;
    await expect(f.service.accept(a.proposalId)).rejects.toMatchObject({
      reason: 'expired',
    });
    const b = await f.service.propose({
      proposer: chat,
      change: { kind: 'create', draft: { name: 'Archived' } },
    });
    f.state.archived = true;
    await expect(f.service.accept(b.proposalId)).rejects.toMatchObject({
      reason: 'expired',
    });
    f.state.archived = false;
    const c = await f.service.propose({
      proposer: chat,
      change: { kind: 'create', draft: { name: 'No' } },
    });
    await f.service.decline(c.proposalId);
    await expect(f.service.accept(c.proposalId)).rejects.toMatchObject({
      reason: 'declined',
    });
    expect((await f.list()).map((x) => x.name)).toEqual(
      expect.not.arrayContaining(['Late', 'Archived', 'No']),
    );
  });

  it('unreadable chat state fails closed', async () => {
    const f = fixture({ archived: null });
    const a = await f.service.propose({
      proposer: chat,
      change: { kind: 'create', draft: { name: 'Q' } },
    });
    await expect(f.service.accept(a.proposalId)).rejects.toMatchObject({
      reason: 'chat_state_unavailable',
    });
  });

  it('bounds open proposals per chat and dedupes a retried call', async () => {
    const f = fixture();
    const first = await f.service.propose({
      proposer: chat,
      requestKey: 'tool-1',
      change: { kind: 'create', draft: { name: 'N0' } },
    });
    expect(
      await f.service.propose({
        proposer: chat,
        requestKey: 'tool-1',
        change: { kind: 'create', draft: { name: 'N0' } },
      }),
    ).toEqual(first);
    await expect(
      f.service.propose({
        proposer: chat,
        requestKey: 'tool-1',
        change: { kind: 'create', draft: { name: 'Other' } },
      }),
    ).rejects.toMatchObject({ reason: 'idempotency_conflict' });
    for (let i = 1; i < BOT_PROPOSAL_MAX_OPEN_PER_CHAT; i++)
      await f.service.propose({
        proposer: chat,
        change: { kind: 'create', draft: { name: `N${i}` } },
      });
    await expect(
      f.service.propose({
        proposer: chat,
        change: { kind: 'create', draft: { name: 'Over' } },
      }),
    ).rejects.toMatchObject({ reason: 'quota_exceeded' });
    await f.service.propose({
      proposer: { ...chat, chatId: 'c2' },
      change: { kind: 'create', draft: { name: 'Elsewhere' } },
    });
  });

  it('Bots off: propose writes nothing', async () => {
    const f = fixture();
    f.state.enabled = false;
    await expect(
      f.service.propose({
        proposer: chat,
        change: { kind: 'create', draft: { name: 'Off' } },
      }),
    ).rejects.toMatchObject({ reason: 'experiment_off' });
  });

  describe('a change between the checks and the write stores nothing (CAN-8145)', () => {
    async function liveBot(f: Fixture): Promise<BotRecord> {
      const { botId } = await f.service.accept(
        (
          await f.service.propose({
            proposer: chat,
            change: { kind: 'create', draft: { name: 'Target' } },
          })
        ).proposalId,
      );
      const bot = (await f.list()).find((b) => b.botId === botId);
      if (!bot) throw new Error('The target Bot was not created.');
      return bot;
    }

    function proposalCount(f: Fixture): number {
      const text = f.proposalsText();
      if (text === undefined) return 0;
      const parsed: unknown = JSON.parse(text);
      return typeof parsed === 'object' &&
        parsed !== null &&
        'proposals' in parsed &&
        Array.isArray(parsed.proposals)
        ? parsed.proposals.length
        : -1;
    }

    /** Proposes an update with a fresh service: its first load runs `between`. */
    async function proposeAcross(
      f: Fixture,
      bot: BotRecord,
      between: () => Promise<void>,
    ): Promise<unknown> {
      const before = proposalCount(f);
      // A fresh service loads the file inside its write queue, after the checks.
      const service = f.makeService();
      f.hooks.onProposalsLoad = async (): Promise<void> => {
        f.hooks.onProposalsLoad = undefined;
        await between();
      };
      const outcome = await service
        .propose({
          proposer: chat,
          change: {
            kind: 'update',
            botId: bot.botId,
            expectedRevision: bot.revision,
            patch: { description: 'Proposed' },
          },
          requestKey: 'tool-between',
        })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(proposalCount(f)).toBe(before);
      return outcome;
    }

    it('the Bot is deleted: unknown_bot, as at the first check', async () => {
      const f = fixture();
      const bot = await liveBot(f);
      expect(
        await proposeAcross(f, bot, () => f.personDelete(bot)),
      ).toMatchObject({ reason: 'unknown_bot' });
    });

    it('Bots are turned off: experiment_off, as at the first check', async () => {
      const f = fixture();
      const bot = await liveBot(f);
      expect(
        await proposeAcross(f, bot, () => {
          f.state.enabled = false;
          return Promise.resolve();
        }),
      ).toMatchObject({ reason: 'experiment_off' });
    });

    it("the caller's admission is no longer current: its refusal", async () => {
      const f = fixture();
      const bot = await liveBot(f);
      let current = true;
      const before = proposalCount(f);
      const service = f.makeService();
      f.hooks.onProposalsLoad = (): Promise<void> => {
        f.hooks.onProposalsLoad = undefined;
        current = false;
        return Promise.resolve();
      };
      await expect(
        service.propose({
          proposer: chat,
          change: {
            kind: 'update',
            botId: bot.botId,
            expectedRevision: bot.revision,
            patch: { description: 'Proposed' },
          },
          assertCurrent: (): true => {
            if (!current) throw new Error('admission revoked');
            return true;
          },
        }),
      ).rejects.toThrow('admission revoked');
      expect(proposalCount(f)).toBe(before);
    });
  });

  it('a crash after the Bot write replays on retry without a second Bot', async () => {
    const f = fixture();
    const { proposalId } = await f.service.propose({
      proposer: chat,
      change: { kind: 'create', draft: { name: 'Once' } },
    });
    f.hooks.crashAfterBotWrite = true;
    await expect(f.service.accept(proposalId)).rejects.toMatchObject({
      outcomeUnknown: true,
    });
    // Restart: a fresh service over the same files.
    const restarted = f.makeService();
    expect((await restarted.get(proposalId))?.acceptStartedAt).not.toBeNull();
    await expect(restarted.decline(proposalId)).rejects.toMatchObject({
      reason: 'accept_in_progress',
    });
    f.state.now += 25 * 60 * 60 * 1000; // past expiry: a started accept still finishes
    const result = await restarted.accept(proposalId);
    expect(
      (await f.list()).filter((b) => b.name === 'Once').map((b) => b.botId),
    ).toEqual([result.botId]);
    expect((await restarted.get(proposalId))?.state).toBe('accepted');
  });

  it('update with pin add/remove keeps pins the proposer cannot see', async () => {
    const f = fixture();
    const created = await f.service.accept(
      (
        await f.service.propose({
          proposer: chat,
          change: { kind: 'create', draft: { name: 'Pins' } },
        })
      ).proposalId,
    );
    const set = await f.runtime.instruction(
      'core.bots.pins.set',
      {
        botId: created.botId,
        expectedRevision: created.revision,
        projectIds: [OTHER],
        _meta: { idempotencyKey: 'pp' },
      },
      { caller: f.person, metadata: { idempotencyKey: 'pp' } },
    );
    const { proposalId } = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'update',
        botId: created.botId,
        expectedRevision: set.bot.revision,
        patch: { description: 'd', pins: { add: [PROJECT] } },
      },
    });
    await f.service.accept(proposalId);
    const bot = (await f.list()).find((b) => b.botId === created.botId);
    expect(bot?.pins.map((p) => p.projectId).sort()).toEqual(
      [PROJECT, OTHER].sort(),
    );
    expect(bot?.description).toBe('d');
  });

  describe('the proposals file', () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'can-8128-'));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it('sets a corrupt file aside and still answers propose', async () => {
      const f = fixture({ dir });
      writeFileSync(f.proposalsFile, '{ not json', { mode: 0o600 });
      const { proposalId } = await f.service.propose({
        proposer: chat,
        change: { kind: 'create', draft: { name: 'After corrupt' } },
      });
      const aside = readdirSync(dir).filter((name) =>
        /^bot-proposals\.corrupt-\d+\.json$/.test(name),
      );
      expect(aside).toEqual([`bot-proposals.corrupt-${f.state.now}.json`]);
      expect(readFileSync(join(dir, aside[0] ?? ''), 'utf8')).toBe(
        '{ not json',
      );
      expect((await f.service.get(proposalId))?.state).toBe('open');
      expect(JSON.parse(readFileSync(f.proposalsFile, 'utf8'))).toMatchObject({
        version: 1,
      });
    });

    it('treats a newer-version file as read-only and never overwrites it', async () => {
      const f = fixture({ dir });
      const future = '{"version":2,"proposals":[{"from":"a newer app"}]}\n';
      writeFileSync(f.proposalsFile, future, { mode: 0o600 });
      await expect(
        f.service.propose({
          proposer: chat,
          change: { kind: 'create', draft: { name: 'Nope' } },
        }),
      ).rejects.toMatchObject({ reason: 'storage_failed' });
      // A restarted app reads the same file and refuses the same way.
      await expect(
        f.makeService().propose({
          proposer: chat,
          change: { kind: 'create', draft: { name: 'Nope' } },
        }),
      ).rejects.toMatchObject({ reason: 'storage_failed' });
      expect(readFileSync(f.proposalsFile, 'utf8')).toBe(future);
      expect(readdirSync(dir)).toEqual(['bot-proposals.json']);
    });

    it('writes the file owner-only', async () => {
      const f = fixture({ dir });
      await f.service.propose({
        proposer: chat,
        change: { kind: 'create', draft: { name: 'Private' } },
      });
      // Windows has no POSIX mode bits; macOS and Linux do.
      if (process.platform !== 'win32')
        expect(statSync(f.proposalsFile).mode & 0o777).toBe(0o600);
    });
  });

  it('an update of fields and pins is two keyed writes: a person edit between them leaves the fields applied and the pins refused', async () => {
    const f = fixture();
    const created = await f.service.accept(
      (
        await f.service.propose({
          proposer: chat,
          change: { kind: 'create', draft: { name: 'Two writes' } },
        })
      ).proposalId,
    );
    const { proposalId } = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'update',
        botId: created.botId,
        expectedRevision: created.revision,
        patch: { description: 'from agent', pins: { add: [PROJECT] } },
      },
    });
    // The person saves their own edit after the field write and before the pins write.
    let edited = false;
    f.hooks.afterWrite = async (operation, step): Promise<void> => {
      if (edited || operation !== 'core.bots.update' || step !== 'update')
        return;
      edited = true;
      const live = (await f.list()).find((b) => b.botId === created.botId);
      await f.personUpdate(
        created.botId,
        live?.revision ?? 0,
        { description: 'person edit' },
        'person-edit',
      );
    };
    await expect(f.service.accept(proposalId)).rejects.toMatchObject({
      reason: 'revision_conflict',
      outcomeUnknown: false,
    });
    const bot = (await f.list()).find((b) => b.botId === created.botId);
    // Left behind: the person's edit stands; the pins were not applied.
    expect(bot?.description).toBe('person edit');
    expect(bot?.pins).toEqual([]);
    // The proposal is open again with no started marker, so the card can be answered again.
    expect(await f.service.get(proposalId)).toMatchObject({
      state: 'open',
      acceptStartedAt: null,
    });
    // A retry replays the field write by its key (no second write) and meets the same stale pins revision.
    f.hooks.afterWrite = undefined;
    await expect(f.service.accept(proposalId)).rejects.toMatchObject({
      reason: 'revision_conflict',
      outcomeUnknown: false,
    });
    expect(
      (await f.list()).find((b) => b.botId === created.botId)?.pins,
    ).toEqual([]);
  });
});

describe('Pin and sidebar proposals (CAN-8702)', () => {
  async function newBot(f: Fixture, name: string): Promise<BotRecord> {
    const { botId } = await f.service.accept(
      (
        await f.service.propose({
          proposer: chat,
          change: { kind: 'create', draft: { name } },
        })
      ).proposalId,
    );
    const bot = (await f.list()).find((candidate) => candidate.botId === botId);
    if (bot === undefined) throw new Error('Bot not created');
    return bot;
  }
  async function current(f: Fixture, botId: string): Promise<BotRecord> {
    const bot = (await f.list()).find((candidate) => candidate.botId === botId);
    if (bot === undefined) throw new Error('Bot gone');
    return bot;
  }
  const pinTo = (
    bot: BotRecord,
    expectedRevision = bot.revision,
  ): BotProposalChange => ({
    kind: 'update',
    botId: bot.botId,
    expectedRevision,
    patch: { pins: { add: [PROJECT] } },
  });

  it('a pins or sidebar change applies over the Bot as it is when Apply is clicked', async () => {
    const f = fixture();
    const bot = await newBot(f, 'Docs');
    const pins = await f.service.propose({
      proposer: chat,
      change: pinTo(bot),
    });
    const sidebar = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'update',
        botId: bot.botId,
        expectedRevision: bot.revision,
        patch: { showInSidebar: false, pinnedToTop: true },
      },
    });
    expect(pins.applied).toBeNull();
    // The person changes the Bot after both proposals were made.
    await f.personUpdate(bot.botId, bot.revision, { description: 'D' }, 'p1');
    await f.service.accept(pins.proposalId);
    await f.service.accept(sidebar.proposalId);
    const after = await current(f, bot.botId);
    expect(after.pins.map((pin) => pin.projectId)).toEqual([PROJECT]);
    expect(after.showInSidebar).toBe(false);
    expect(after.pinnedToTop).toBe(true);
    expect(after.description).toBe('D');
    expect((await f.service.get(pins.proposalId))?.state).toBe('accepted');
    // Even a revision the agent read long ago: pins need no revision match.
    const old = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'update',
        botId: bot.botId,
        expectedRevision: 0,
        patch: { pins: { remove: [PROJECT] } },
      },
    });
    await f.service.accept(old.proposalId);
    expect((await current(f, bot.botId)).pins).toEqual([]);
  });

  it('a crash in a pins accept after the Bot changed replays the same write', async () => {
    const f = fixture();
    const bot = await newBot(f, 'Docs');
    const { proposalId } = await f.service.propose({
      proposer: chat,
      change: pinTo(bot),
    });
    await f.personUpdate(bot.botId, bot.revision, { description: 'D' }, 'p1');
    f.hooks.crashAfterBotWrite = true;
    await expect(f.service.accept(proposalId)).rejects.toMatchObject({
      outcomeUnknown: true,
    });
    const writes = f.state.botWrites;
    const restarted = f.makeService();
    expect((await restarted.get(proposalId))?.acceptBase).toBe(
      bot.revision + 1,
    );
    await restarted.accept(proposalId);
    expect(f.state.botWrites).toBe(writes);
    const record = await restarted.get(proposalId);
    expect(record?.state).toBe('accepted');
    expect(record?.acceptBase).toBeNull();
    expect((await current(f, bot.botId)).pins.map((p) => p.projectId)).toEqual([
      PROJECT,
    ]);
  });

  it('Apply again after the sidebar write landed and the pins write was refused applies both', async () => {
    const f = fixture();
    const bot = await newBot(f, 'Docs');
    const { proposalId } = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'update',
        botId: bot.botId,
        expectedRevision: bot.revision,
        patch: { showInSidebar: false, pins: { add: [PROJECT] } },
      },
    });
    // The person saves their own edit between the sidebar write and the pins write.
    let edited = false;
    f.hooks.afterWrite = async (operation): Promise<void> => {
      if (edited || operation !== 'core.bots.update') return;
      edited = true;
      const live = await current(f, bot.botId);
      await f.personUpdate(
        bot.botId,
        live.revision,
        { description: 'person edit' },
        'person-edit',
      );
    };
    await expect(f.service.accept(proposalId)).rejects.toMatchObject({
      reason: 'revision_conflict',
      outcomeUnknown: false,
    });
    expect(await f.service.get(proposalId)).toMatchObject({
      state: 'open',
      acceptStartedAt: null,
      acceptBase: null,
    });
    const between = await current(f, bot.botId);
    expect(between.showInSidebar).toBe(false);
    expect(between.pins).toEqual([]);
    // Apply again: over the Bot as it is now, with no clash with the write
    // that already landed.
    f.hooks.afterWrite = undefined;
    await f.service.accept(proposalId);
    const after = await current(f, bot.botId);
    expect(after.showInSidebar).toBe(false);
    expect(after.pins.map((pin) => pin.projectId)).toEqual([PROJECT]);
    expect(after.description).toBe('person edit');
    expect((await f.service.get(proposalId))?.state).toBe('accepted');
  });

  it('a name, description or avatar change over a stale revision is refused at propose with the current one', async () => {
    const f = fixture();
    const bot = await newBot(f, 'Docs');
    await f.personUpdate(bot.botId, bot.revision, { description: 'D' }, 'p1');
    const text = f.proposalsText();
    for (const patch of [
      { name: 'Docs lead' },
      { description: 'New' },
      { glyph: { kind: 'default' as const } },
      // A pin change mixed with any other field keeps the check.
      { name: 'Docs lead', pins: { add: [PROJECT] } },
    ]) {
      await expect(
        f.service.propose({
          proposer: chat,
          change: {
            kind: 'update',
            botId: bot.botId,
            expectedRevision: bot.revision,
            patch,
          },
        }),
      ).rejects.toMatchObject({
        reason: 'revision_conflict',
        currentRevision: bot.revision + 1,
      });
    }
    // Nothing recorded.
    expect(f.proposalsText()).toBe(text);
    // At the current revision it is recorded.
    const ok = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'update',
        botId: bot.botId,
        expectedRevision: bot.revision + 1,
        patch: { name: 'Docs lead' },
      },
    });
    expect((await f.service.get(ok.proposalId))?.state).toBe('open');
  });

  it('a retried call is decided from what was stored, before the Bot as it is now', async () => {
    const f = fixture();
    const bot = await newBot(f, 'Docs');
    const describeIt: BotProposalChange = {
      kind: 'update',
      botId: bot.botId,
      expectedRevision: bot.revision,
      patch: { description: 'From agent' },
    };
    const first = await f.service.propose({
      proposer: chat,
      requestKey: 'k',
      change: describeIt,
    });
    await f.service.accept(first.proposalId);
    expect((await current(f, bot.botId)).revision).toBe(bot.revision + 1);
    // The same call again, after its own change moved the Bot: the answer
    // it got the first time, not a stale revision.
    expect(
      await f.service.propose({
        proposer: chat,
        requestKey: 'k',
        change: describeIt,
      }),
    ).toEqual({ proposalId: first.proposalId, applied: null });
    // A create, accepted, then retried: the same proposal, not a name clash
    // that would send the agent to propose a second Bot.
    const create: BotProposalChange = {
      kind: 'create',
      draft: { name: 'Release notes' },
    };
    const made = await f.service.propose({
      proposer: chat,
      requestKey: 'k2',
      change: create,
    });
    await f.service.accept(made.proposalId);
    expect(
      await f.service.propose({
        proposer: chat,
        requestKey: 'k2',
        change: create,
      }),
    ).toEqual({ proposalId: made.proposalId, applied: null });
    // An instructions edit, accepted, then retried: the same proposal, though
    // the edit no longer applies to the saved text.
    f.instructions.personSave(bot.botId, 'Open PRs as drafts.\n');
    const edit: BotProposalChange = {
      kind: 'instructions',
      botId: bot.botId,
      edit: {
        op: 'replace',
        find: 'as drafts',
        replaceWith: 'ready for review',
      },
    };
    const edited = await f.service.propose({
      proposer: chat,
      requestKey: 'k3',
      change: edit,
    });
    await f.service.accept(edited.proposalId);
    expect(
      await f.service.propose({
        proposer: chat,
        requestKey: 'k3',
        change: edit,
      }),
    ).toEqual({ proposalId: edited.proposalId, applied: null });
    // Nothing applied twice.
    expect(f.instructions.text(bot.botId)).toBe('Open PRs ready for review.\n');
    expect(
      (await f.list()).filter(
        (candidate) => candidate.name === 'Release notes',
      ),
    ).toHaveLength(1);
    expect((await current(f, bot.botId)).revision).toBe(bot.revision + 1);
  });

  it('Apply again after the field write landed and the pins write was refused for another reason applies both', async () => {
    const f = fixture();
    const bot = await newBot(f, 'Docs');
    const { proposalId } = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'update',
        botId: bot.botId,
        expectedRevision: bot.revision,
        patch: { description: 'From agent', pins: { add: [PROJECT] } },
      },
    });
    // The project is gone between the description write and the pins write.
    f.hooks.afterWrite = (operation, step): Promise<void> => {
      if (operation === 'core.bots.update' && step === 'update')
        f.state.goneProjects.add(PROJECT);
      return Promise.resolve();
    };
    await expect(f.service.accept(proposalId)).rejects.toMatchObject({
      reason: 'unknown_project',
      outcomeUnknown: false,
    });
    expect(await f.service.get(proposalId)).toMatchObject({
      state: 'open',
      acceptStartedAt: null,
    });
    const between = await current(f, bot.botId);
    expect(between.description).toBe('From agent');
    expect(between.revision).toBe(bot.revision + 1);
    expect(between.pins).toEqual([]);
    // The project is back. Only the proposal's own first write moved the
    // Bot, so Apply again replays that write and makes the pins write.
    f.hooks.afterWrite = undefined;
    f.state.goneProjects.clear();
    const writes = f.state.botWrites;
    await f.service.accept(proposalId);
    const after = await current(f, bot.botId);
    expect(after.description).toBe('From agent');
    expect(after.pins.map((pin) => pin.projectId)).toEqual([PROJECT]);
    expect(after.revision).toBe(bot.revision + 2);
    expect(f.state.botWrites).toBe(writes + 1);
    expect((await f.service.get(proposalId))?.state).toBe('accepted');
  });

  it('a pins Apply whose write landed with an unknown outcome still applies after the person changes the pins', async () => {
    const f = fixture();
    const bot = await newBot(f, 'Docs');
    const { proposalId } = await f.service.propose({
      proposer: chat,
      change: pinTo(bot),
    });
    f.hooks.crashAfterBotWrite = true;
    await expect(f.service.accept(proposalId)).rejects.toMatchObject({
      outcomeUnknown: true,
    });
    const landed = await current(f, bot.botId);
    expect(landed.pins.map((pin) => pin.projectId)).toEqual([PROJECT]);
    // The person pins the Bot elsewhere in Bot settings before trying again.
    const key = 'person-pins';
    await f.runtime.instruction(
      'core.bots.pins.set',
      {
        botId: bot.botId,
        expectedRevision: landed.revision,
        projectIds: [OTHER],
        _meta: { idempotencyKey: key },
      },
      { caller: f.person, metadata: { idempotencyKey: key } },
    );
    // Try again asks for a different pin list, under its own key: it meets
    // the newer revision once instead of the earlier write's receipt.
    await expect(f.service.accept(proposalId)).rejects.toMatchObject({
      reason: 'revision_conflict',
      outcomeUnknown: false,
    });
    expect(await f.service.get(proposalId)).toMatchObject({
      state: 'open',
      acceptStartedAt: null,
    });
    // Apply again: over the pins as they are now.
    await f.service.accept(proposalId);
    expect((await f.service.get(proposalId))?.state).toBe('accepted');
    expect(
      (await current(f, bot.botId)).pins.map((pin) => pin.projectId),
    ).toEqual([OTHER, PROJECT]);
  });

  it('only the person’s Apply with Don’t ask again turns it on, for that Bot’s pins and sidebar only', async () => {
    const f = fixture();
    const bot = await newBot(f, 'Docs');
    const other = await newBot(f, 'Night');
    // The checkbox is refused on a change mixing kinds and on a new Bot
    // (CAN-8925), before anything is written.
    const mixed = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'update',
        botId: bot.botId,
        expectedRevision: bot.revision,
        patch: { name: 'Docs lead', pins: { add: [PROJECT] } },
      },
    });
    const created = await f.service.propose({
      proposer: chat,
      change: { kind: 'create', draft: { name: 'Third' } },
    });
    for (const { proposalId } of [mixed, created]) {
      const text = f.proposalsText();
      await expect(
        f.service.accept(proposalId, { dontAskAgain: true }),
      ).rejects.toMatchObject({ reason: 'invalid_input' });
      expect(f.proposalsText()).toBe(text);
      await f.service.decline(proposalId);
    }
    expect(await f.service.readAutoApply(bot.botId)).toBe(false);
    // A plain Apply leaves the next pins card in place.
    const first = await f.service.propose({
      proposer: chat,
      change: pinTo(bot),
    });
    await f.service.accept(first.proposalId);
    expect(await f.service.readAutoApply(bot.botId)).toBe(false);
    const second = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'update',
        botId: bot.botId,
        expectedRevision: 0,
        patch: { pins: { remove: [PROJECT] } },
      },
    });
    expect(second.applied).toBeNull();
    // Apply with the checkbox: applied, and the choice is on for this Bot.
    await f.service.accept(second.proposalId, { dontAskAgain: true });
    expect(await f.service.readAutoApply(bot.botId)).toBe(true);
    expect(await f.service.readAutoApply(other.botId)).toBe(false);

    // The next pins change for this Bot applies at once, over a stale revision.
    const auto = await f.service.propose({
      proposer: chat,
      change: pinTo(bot, 0),
    });
    expect(auto.applied).toMatchObject({ botId: bot.botId });
    const autoRecord = await f.service.get(auto.proposalId);
    expect(autoRecord).toMatchObject({
      state: 'accepted',
      acceptedBy: 'standing_choice',
    });
    // The agent heard it from its call; no notice is owed to the chat.
    expect(autoRecord?.notices ?? []).toEqual([]);
    expect((await current(f, bot.botId)).pins.map((p) => p.projectId)).toEqual([
      PROJECT,
    ]);
    // A retried call hears the same outcome.
    expect(
      (
        await f.service.propose({
          proposer: chat,
          change: pinTo(bot, 0),
          requestKey: 'tool-9',
        })
      ).applied,
    ).not.toBeNull();
    expect(
      (
        await f.service.propose({
          proposer: chat,
          change: pinTo(bot, 0),
          requestKey: 'tool-9',
        })
      ).applied,
    ).not.toBeNull();

    // Never another Bot, a mixed change, a rename, instructions or a create.
    const latest = await current(f, bot.botId);
    for (const change of [
      pinTo(other),
      {
        kind: 'update' as const,
        botId: bot.botId,
        expectedRevision: latest.revision,
        patch: { name: 'Docs lead', pins: { remove: [PROJECT] } },
      },
      {
        kind: 'update' as const,
        botId: bot.botId,
        expectedRevision: latest.revision,
        patch: { description: 'New' },
      },
      {
        kind: 'instructions' as const,
        botId: bot.botId,
        edit: { op: 'append' as const, text: 'Be brief.' },
      },
      { kind: 'create' as const, draft: { name: 'Third' } },
    ]) {
      const proposed = await f.service.propose({ proposer: chat, change });
      expect(proposed.applied).toBeNull();
      expect((await f.service.get(proposed.proposalId))?.state).toBe('open');
      await f.service.decline(proposed.proposalId);
    }
    expect((await current(f, bot.botId)).name).toBe('Docs');
  });

  it('each kind has its own choice: instructions and name changes apply through the same accept, a stopped one waits on its card, and Ask again turns off one kind (CAN-8925)', async () => {
    const f = fixture();
    const bot = await newBot(f, 'Docs');
    f.instructions.personSave(bot.botId, 'Open PRs as drafts.\n');
    const append = (text: string): BotProposalChange => ({
      kind: 'instructions',
      botId: bot.botId,
      edit: { op: 'append', text },
    });
    // Instructions: the person's Apply with the checkbox turns on only that
    // kind for this Bot.
    const first = await f.service.propose({
      proposer: chat,
      change: append('Be brief.'),
    });
    expect(first.applied).toBeNull();
    await f.service.accept(first.proposalId, { dontAskAgain: true });
    expect(await f.service.readAutoApply(bot.botId, 'instructions')).toBe(true);
    expect(await f.service.readAutoApply(bot.botId, 'placement')).toBe(false);
    expect(await f.service.readAutoApply(bot.botId, 'details')).toBe(false);
    expect(JSON.parse(f.proposalsText() ?? '{}')).toMatchObject({
      autoApply: [{ botId: bot.botId, scope: 'instructions' }],
    });
    // The next instructions change applies at once, as the person's accept.
    const auto = await f.service.propose({
      proposer: chat,
      change: append('Link the ticket.'),
    });
    expect(auto.applied).toMatchObject({ botId: bot.botId });
    expect(await f.service.get(auto.proposalId)).toMatchObject({
      state: 'accepted',
      acceptedBy: 'standing_choice',
    });
    expect(f.instructions.text(bot.botId)).toContain('Link the ticket.');
    // Anything that stops it just before its first write leaves the card.
    let checks = 0;
    const stopped = await f.service.propose({
      proposer: chat,
      change: append('Never written.'),
      assertCurrent: () => {
        checks += 1;
        if (checks > 1) throw new Error('context changed');
        return true;
      },
    });
    expect(stopped.applied).toBeNull();
    expect(await f.service.get(stopped.proposalId)).toMatchObject({
      state: 'open',
      acceptStartedAt: null,
    });
    expect(f.instructions.text(bot.botId)).not.toContain('Never written.');
    await f.service.decline(stopped.proposalId);
    // An edit that no longer applies is refused at the call, before any card.
    await expect(
      f.service.propose({
        proposer: chat,
        change: {
          kind: 'instructions',
          botId: bot.botId,
          edit: { op: 'remove', find: 'not in the text' },
        },
      }),
    ).rejects.toMatchObject({ reason: 'instructions_changed' });

    // Name, description and avatar: their own choice; pins still ask.
    const rename = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'update',
        botId: bot.botId,
        expectedRevision: (await current(f, bot.botId)).revision,
        patch: { name: 'Docs lead' },
      },
    });
    expect(rename.applied).toBeNull();
    await f.service.accept(rename.proposalId, { dontAskAgain: true });
    expect(await f.service.readAutoApply(bot.botId, 'details')).toBe(true);
    expect(await f.service.readAutoApply(bot.botId, 'instructions')).toBe(true);
    const described = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'update',
        botId: bot.botId,
        expectedRevision: (await current(f, bot.botId)).revision,
        patch: { description: 'Writes the docs.' },
      },
    });
    expect(described.applied).not.toBeNull();
    expect((await current(f, bot.botId)).description).toBe('Writes the docs.');
    // A stale revision is refused at the call, as for the person's card.
    await expect(
      f.service.propose({
        proposer: chat,
        change: {
          kind: 'update',
          botId: bot.botId,
          expectedRevision: bot.revision,
          patch: { description: 'Stale.' },
        },
      }),
    ).rejects.toMatchObject({ reason: 'revision_conflict' });
    for (const change of [
      pinTo(bot, 0),
      {
        kind: 'update' as const,
        botId: bot.botId,
        expectedRevision: (await current(f, bot.botId)).revision,
        patch: { name: 'Docs 3', pins: { add: [PROJECT] } },
      },
    ]) {
      const proposed = await f.service.propose({ proposer: chat, change });
      expect(proposed.applied).toBeNull();
      await f.service.decline(proposed.proposalId);
    }

    // Ask again for instructions only: details stay on, across a restart.
    await f.service.revokeAutoApply(bot.botId, 'instructions');
    const restarted = f.makeService();
    expect(await restarted.readAutoApply(bot.botId, 'instructions')).toBe(
      false,
    );
    expect(await restarted.readAutoApply(bot.botId, 'details')).toBe(true);
    const asks = await restarted.propose({
      proposer: chat,
      change: append('Ask first.'),
    });
    expect(asks.applied).toBeNull();
    expect((await restarted.get(asks.proposalId))?.state).toBe('open');
  });

  it('Ask again in Bot settings stops it for every proposal not yet applied', async () => {
    const f = fixture();
    const bot = await newBot(f, 'Docs');
    const granted = await f.service.propose({
      proposer: chat,
      change: pinTo(bot),
    });
    await f.service.accept(granted.proposalId, { dontAskAgain: true });
    await f.service.revokeAutoApply(bot.botId);
    expect(await f.service.readAutoApply(bot.botId)).toBe(false);
    // Kept across a restart: a fresh service reads the same file.
    expect(await f.makeService().readAutoApply(bot.botId)).toBe(false);
    const next = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'update',
        botId: bot.botId,
        expectedRevision: 0,
        patch: { showInSidebar: false },
      },
    });
    expect(next.applied).toBeNull();
    expect((await f.service.get(next.proposalId))?.state).toBe('open');
    expect((await current(f, bot.botId)).showInSidebar).toBe(true);
  });

  it('a deleted Bot, or a Bot made later under its ID, never inherits the choice', async () => {
    const f = fixture();
    const bot = await newBot(f, 'Docs');
    const granted = await f.service.propose({
      proposer: chat,
      change: pinTo(bot),
    });
    await f.service.accept(granted.proposalId, { dontAskAgain: true });
    // The stored choice names an earlier Bot under this ID.
    const text = f.proposalsText() ?? '';
    const file: unknown = JSON.parse(text);
    expect(file).toMatchObject({
      autoApply: [{ botId: bot.botId, botCreatedAt: bot.createdAt }],
    });
    f.hooks.onProposalsLoad = undefined;
    const rewritten = text.replace(
      `"botCreatedAt": "${bot.createdAt}"`,
      `"botCreatedAt": "2020-01-01T00:00:00.000Z"`,
    );
    expect(rewritten).not.toBe(text);
    const restarted = (): BotProposalService => {
      // The in-memory file now holds the rewritten choice.
      f.setProposalsText(rewritten);
      return f.makeService();
    };
    const service = restarted();
    expect(await service.readAutoApply(bot.botId)).toBe(false);
    const proposed = await service.propose({
      proposer: chat,
      change: {
        kind: 'update',
        botId: bot.botId,
        expectedRevision: 0,
        patch: { showInSidebar: false },
      },
    });
    expect(proposed.applied).toBeNull();
    // Deleted: nothing is proposable, and the choice reads as off.
    await f.personDelete(await current(f, bot.botId));
    await expect(
      f.service.propose({ proposer: chat, change: pinTo(bot, 0) }),
    ).rejects.toMatchObject({ reason: 'unknown_bot' });
    expect(await f.service.readAutoApply(bot.botId)).toBe(false);
  });

  it('the default Bot never takes the choice: Apply with the checkbox is refused, and a stored choice is not honored', async () => {
    const f = fixture();
    const sidebarOf = (showInSidebar: boolean): BotProposalChange => ({
      kind: 'update',
      botId: APP_ADVISOR_BOT_ID,
      expectedRevision: 0,
      patch: { showInSidebar },
    });
    // The checkbox on a default-Bot card is refused before anything is
    // written, so no choice is saved for it.
    const first = await f.service.propose({
      proposer: chat,
      change: sidebarOf(false),
    });
    const text = f.proposalsText();
    await expect(
      f.service.accept(first.proposalId, { dontAskAgain: true }),
    ).rejects.toMatchObject({ reason: 'invalid_input' });
    expect(f.proposalsText()).toBe(text);
    expect(await f.service.readAutoApply(APP_ADVISOR_BOT_ID)).toBe(false);
    // A plain Apply still applies it.
    await f.service.accept(first.proposalId);
    expect((await current(f, APP_ADVISOR_BOT_ID)).showInSidebar).toBe(false);

    // A choice stored for the default Bot anyway (an older build, a
    // hand-edited file) is never honored: the next change waits on its card.
    const defaultBot = await current(f, APP_ADVISOR_BOT_ID);
    const file = JSON.parse(f.proposalsText() ?? '{}') as Record<
      string,
      unknown
    >;
    f.setProposalsText(
      JSON.stringify({
        ...file,
        autoApply: [
          {
            botId: APP_ADVISOR_BOT_ID,
            botCreatedAt: defaultBot.createdAt,
            grantedAt: new Date().toISOString(),
            proposalId: first.proposalId,
          },
        ],
      }),
    );
    const service = f.makeService();
    expect(await service.readAutoApply(APP_ADVISOR_BOT_ID)).toBe(false);
    const next = await service.propose({
      proposer: chat,
      change: sidebarOf(true),
    });
    expect(next.applied).toBeNull();
    expect((await service.get(next.proposalId))?.state).toBe('open');
    expect((await current(f, APP_ADVISOR_BOT_ID)).showInSidebar).toBe(false);
    // A later grant for another Bot drops the stored default-Bot entry.
    await service.decline(next.proposalId);
    const bot = await newBot(f, 'Docs');
    const granted = await service.propose({
      proposer: chat,
      change: pinTo(bot),
    });
    await service.accept(granted.proposalId, { dontAskAgain: true });
    expect(JSON.parse(f.proposalsText() ?? '{}')).toMatchObject({
      autoApply: [{ botId: bot.botId }],
    });
    expect(await service.readAutoApply(bot.botId)).toBe(true);
  });

  it('a standing-choice apply whose outcome is unknown waits on the card, and Try again finishes it', async () => {
    const f = fixture();
    const bot = await newBot(f, 'Docs');
    const granted = await f.service.propose({
      proposer: chat,
      change: pinTo(bot),
    });
    await f.service.accept(granted.proposalId, { dontAskAgain: true });
    f.hooks.crashAfterBotWrite = true;
    const auto = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'update',
        botId: bot.botId,
        expectedRevision: 0,
        patch: { showInSidebar: false },
      },
    });
    expect(auto.applied).toBeNull();
    expect((await f.service.get(auto.proposalId))?.acceptStartedAt).not.toBe(
      null,
    );
    const writes = f.state.botWrites;
    await f.service.accept(auto.proposalId);
    expect(f.state.botWrites).toBe(writes);
    expect((await f.service.get(auto.proposalId))?.state).toBe('accepted');
  });

  it('a person’s Apply wakes the chat only for a new Bot; an edit applied stays quiet, and a refused one still tells (CAN-8935)', async () => {
    const f = fixture();
    const outcomes = async (proposalId: string): Promise<unknown[]> =>
      ((await f.service.get(proposalId))?.notices ?? []).map((notice) => [
        notice.outcome,
        notice.reason,
      ]);
    // A new Bot: the chat is told, for the first-job offer (CAN-8700).
    const made = await f.service.propose({
      proposer: chat,
      change: { kind: 'create', draft: { name: 'Docs' } },
    });
    const { botId } = await f.service.accept(made.proposalId);
    expect(await outcomes(made.proposalId)).toEqual([['accepted', null]]);
    const bot = await current(f, botId);
    // Edits applied by the person: the card shows them; no notice is owed.
    const renamed = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'update',
        botId: bot.botId,
        expectedRevision: bot.revision,
        patch: { name: 'Docs 2' },
      },
    });
    await f.service.accept(renamed.proposalId);
    const pinned = await f.service.propose({
      proposer: chat,
      change: pinTo(await current(f, bot.botId)),
    });
    await f.service.accept(pinned.proposalId);
    f.instructions.personSave(bot.botId, 'Open PRs as drafts.\n');
    const instructed = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'instructions',
        botId: bot.botId,
        edit: { op: 'append', text: 'Be brief.' },
      },
    });
    await f.service.accept(instructed.proposalId);
    for (const proposalId of [
      renamed.proposalId,
      pinned.proposalId,
      instructed.proposalId,
    ]) {
      expect(await f.service.get(proposalId)).toMatchObject({
        state: 'accepted',
        acceptedBy: 'person',
      });
      expect(await outcomes(proposalId)).toEqual([]);
    }
    expect((await current(f, bot.botId)).name).toBe('Docs 2');
    expect(f.instructions.text(bot.botId)).toContain('Be brief.');
    // A refused edit still tells the chat why, as before.
    const stale = await current(f, bot.botId);
    const described = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'update',
        botId: bot.botId,
        expectedRevision: stale.revision,
        patch: { description: 'Writes docs.' },
      },
    });
    await f.personUpdate(
      bot.botId,
      stale.revision,
      { description: 'Edited.' },
      'person-edit',
    );
    await expect(f.service.accept(described.proposalId)).rejects.toThrow();
    expect(await f.service.get(described.proposalId)).toMatchObject({
      state: 'open',
      lastRefusal: { reason: 'revision_conflict' },
    });
    expect(await outcomes(described.proposalId)).toEqual([
      ['refused', 'revision_conflict'],
    ]);
    // An instructions edit refused while it applies still tells the chat.
    const replaced = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'instructions',
        botId: bot.botId,
        edit: { op: 'replace', find: 'as drafts', replaceWith: 'ready' },
      },
    });
    f.instructions.hooks.beforeSave = (): void =>
      f.instructions.personSave(bot.botId, 'Rewritten.\n');
    await expect(f.service.accept(replaced.proposalId)).rejects.toThrow();
    const refusal = await outcomes(replaced.proposalId);
    expect(refusal).toHaveLength(1);
    expect(refusal[0]).toEqual(['refused', expect.any(String)]);
  });
});

describe('Accept and decline are not reachable by an agent', () => {
  const create = { type: 'bots.propose', kind: 'create', draft: { name: 'X' } };
  const hostChat = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
  const agent = { kind: 'project_agent' as const, ...hostChat };
  const answerPayloads: unknown[] = [
    { type: 'bots.propose', kind: 'accept', proposalId: 'bot_proposal_x' },
    { type: 'bots.propose', kind: 'decline', proposalId: 'bot_proposal_x' },
    {
      type: 'bots.propose',
      kind: 'answer',
      proposalId: 'bot_proposal_x',
      decision: 'accept',
    },
    { ...create, accept: true },
    { ...create, decline: true },
    { ...create, proposalId: 'bot_proposal_x' },
    { ...create, decision: 'accept' },
    { type: 'bots.accept', proposalId: 'bot_proposal_x' },
    { type: 'bots.decline', proposalId: 'bot_proposal_x' },
    { type: 'bots.accept_proposal', proposalId: 'bot_proposal_x' },
    {
      type: 'bots.answer_proposal',
      proposalId: 'bot_proposal_x',
      answer: 'accept',
    },
    { type: 'bots.proposal', action: 'accept', proposalId: 'bot_proposal_x' },
  ];

  beforeEach(() => {
    gate.enabled = true;
    gate.access = true;
    for (const fn of Object.values(spy)) fn.mockClear();
  });

  /** The last propose input; its admission check must be passed through. */
  function proposedWithAdmission(): Omit<ProposeInput, 'assertCurrent'> {
    const input = spy.propose.mock.lastCall?.[0];
    if (!input) throw new Error('propose was not called');
    const { assertCurrent, ...rest } = input;
    expect(typeof assertCurrent).toBe('function');
    return rest;
  }

  function noAnswer(): void {
    expect(spy.accept).not.toHaveBeenCalled();
    expect(spy.decline).not.toHaveBeenCalled();
  }

  it('the action catalog and schemas have no accept or decline', () => {
    expect(
      BOT_ACTION_TYPES.filter((type) => /accept|decline|answer/.test(type)),
    ).toEqual([]);
    for (const payload of answerPayloads) {
      const result = botActionSchema.safeParse(payload);
      // Only a plain create passes (its extra keys are strict-rejected); nothing parses to an answer.
      expect(result.success).toBe(false);
    }
  });

  it('dispatchBotProposeAction rejects every answer-shaped payload before the service', async () => {
    for (const payload of answerPayloads) {
      const response = await dispatchBotProposeAction(payload, agent, {
        chat: hostChat,
      });
      expect(response.ok).toBe(false);
    }
    expect(spy.propose).not.toHaveBeenCalled();
    noAnswer();
  });

  it('a valid proposal only records: the service is asked to propose, never to answer', async () => {
    expect(
      await dispatchBotProposeAction(create, agent, {
        chat: hostChat,
        requestKey: 'tool-1',
      }),
    ).toEqual({ ok: true, result: { proposalId: 'bot_proposal_x' } });
    expect(spy.propose).toHaveBeenCalledTimes(1);
    noAnswer();
  });

  it('the desktop project-bot port reaches only propose', async () => {
    const port = createDesktopProjectBotPort(() =>
      Promise.reject(new Error('admissions are not used')),
    );
    const call = {
      scope: { workspaceId: 'p', worktreeId: 'w', chatId: 'c' },
      toolUseId: 'toolu_1',
      host: unattendedDeliveryHost,
    };
    for (const payload of answerPayloads) {
      const parsed = botActionSchema.safeParse(payload);
      if (parsed.success) await port.dispatch(parsed.data, call);
    }
    expect(spy.propose).not.toHaveBeenCalled();
    const parsed = botsProposeActionSchema.parse(create);
    expect(await port.dispatch(parsed, call)).toEqual({
      ok: true,
      result: { proposalId: 'bot_proposal_x' },
    });
    // The calling chat and tool call come from the host, never the payload.
    expect(proposedWithAdmission()).toEqual({
      proposer: { kind: 'project_agent', ...hostChat },
      change: { kind: 'create', draft: { name: 'X' } },
      requestKey: 'toolu_1',
    });
    noAnswer();
  });

  it('the App Advisor DispatchAction schema and runtime reach only propose', async () => {
    for (const payload of answerPayloads)
      expect(dispatchActionSchema.safeParse({ action: payload }).success).toBe(
        false,
      );
    const runtime = createAppAdvisorToolRuntime(
      {
        getMainWindow: () => null,
        getAppAdvisorWindow: () => null,
        openAppAdvisorWindow: jest.fn(),
        ensureAppAdvisorWindow: jest.fn(),
      },
      {
        projectId: APP_ADVISOR_PROJECT_ID,
        worktreeId: APP_ADVISOR_WORKTREE_ID,
        chatId: 'advisor-chat',
      },
    );
    const { action: proposed } = dispatchActionSchema.parse({ action: create });
    if (proposed.type !== 'bots.propose')
      throw new Error('The DispatchAction schema lost bots.propose.');
    const response = await runtime.dispatchRendererAction(
      proposed,
      undefined,
      'req-1',
    );
    expect(response).toMatchObject({ ok: true, requestId: 'req-1' });
    expect(proposedWithAdmission()).toEqual({
      proposer: {
        kind: 'app_advisor',
        projectId: APP_ADVISOR_PROJECT_ID,
        worktreeId: APP_ADVISOR_WORKTREE_ID,
        chatId: 'advisor-chat',
      },
      change: { kind: 'create', draft: { name: 'X' } },
      requestKey: 'req-1',
    });
    noAnswer();
  });

  it('refuses pipelines, Bots off and access off without writing', async () => {
    expect(
      await dispatchBotProposeAction(
        create,
        { kind: 'pipeline', owner: { kind: 'personal' } },
        { chat: hostChat },
      ),
    ).toMatchObject({ ok: false, error: { code: 'unsupported_action' } });
    gate.enabled = false;
    expect(
      await dispatchBotProposeAction(create, agent, { chat: hostChat }),
    ).toMatchObject({ ok: false, error: { code: 'unsupported_action' } });
    gate.enabled = true;
    gate.access = false;
    expect(
      await dispatchBotProposeAction(create, agent, { chat: hostChat }),
    ).toMatchObject({ ok: false, error: { code: 'advisor_access_disabled' } });
    expect(spy.propose).not.toHaveBeenCalled();
    noAnswer();
  });

  it('access lost between the check and the write: the same refusal, nothing recorded', async () => {
    let wrote = false;
    spy.propose.mockImplementationOnce((input) => {
      gate.access = false;
      // The service asserts the admission just before its write.
      input.assertCurrent?.();
      wrote = true;
      return Promise.resolve({ proposalId: 'bot_proposal_x', applied: null });
    });
    expect(
      await dispatchBotProposeAction(create, agent, { chat: hostChat }),
    ).toEqual({
      ok: false,
      error: { code: 'advisor_access_disabled', message: 'off' },
    });
    expect(wrote).toBe(false);
    noAnswer();
  });

  it('rejects delete and maps an opaque non-registry Bot ID to unknown_bot', async () => {
    expect(
      await dispatchBotProposeAction(
        { type: 'bots.propose', kind: 'delete', botId: 'bot_x' },
        agent,
        { chat: hostChat },
      ),
    ).toMatchObject({ ok: false, error: { code: 'invalid_payload' } });
    expect(
      await dispatchBotProposeAction(
        {
          type: 'bots.propose',
          kind: 'update',
          botId: 'nope',
          expectedRevision: 1,
          patch: { name: 'Y' },
        },
        agent,
        { chat: hostChat },
      ),
    ).toMatchObject({ ok: false, error: { code: 'unknown_bot' } });
    expect(spy.propose).not.toHaveBeenCalled();
  });

  it('records with the host chat and tool call, and maps refusals', async () => {
    expect(
      await dispatchBotProposeAction(
        create,
        { kind: 'app_advisor', chatId: 'c' },
        { chat: hostChat, requestKey: 'tool-1' },
      ),
    ).toEqual({ ok: true, result: { proposalId: 'bot_proposal_x' } });
    expect(proposedWithAdmission()).toEqual({
      proposer: { kind: 'app_advisor', ...hostChat },
      change: { kind: 'create', draft: { name: 'X' } },
      requestKey: 'tool-1',
    });
    spy.propose.mockRejectedValueOnce(new BotProposalError('quota_exceeded'));
    expect(
      await dispatchBotProposeAction(create, agent, { chat: hostChat }),
    ).toMatchObject({ ok: false, error: { code: 'quota_exceeded' } });
    spy.propose.mockRejectedValueOnce(
      new BotProposalError('storage_failed', { outcomeUnknown: true }),
    );
    expect(
      await dispatchBotProposeAction(create, agent, { chat: hostChat }),
    ).toMatchObject({ ok: false, error: { code: 'execution_failed' } });
    // CAN-8702: a stale revision names the current one, so the agent can
    // read the Bot again and propose in the same turn.
    spy.propose.mockRejectedValueOnce(
      new BotProposalError('revision_conflict', { currentRevision: 7 }),
    );
    const stale = await dispatchBotProposeAction(create, agent, {
      chat: hostChat,
    });
    expect(stale).toMatchObject({
      ok: false,
      error: { code: 'validation_failed' },
    });
    expect(stale.error?.message).toContain('revision is now 7');
    expect(stale.error?.message).toContain('expectedRevision 7');
    // Applied at once under the person's standing choice: the agent hears it.
    spy.propose.mockResolvedValueOnce({
      proposalId: 'bot_proposal_x',
      applied: {
        proposalId: 'bot_proposal_x',
        botId: 'bot_01m8pq4vhpajk3kbdp2p8bwj38',
        revision: 9,
      },
    });
    expect(
      await dispatchBotProposeAction(create, agent, { chat: hostChat }),
    ).toEqual({
      ok: true,
      result: { proposalId: 'bot_proposal_x', applied: true, revision: 9 },
    });
    noAnswer();
  });
});

describe('Instructions from a Bot chat (CAN-8696)', () => {
  const BOT = 'bot_01jzzzzzzzzzzzzzzzzzzzzzzz';
  const BOT_PROJECT = 'bot--01jzzzzzzzzzzzzzzzzzzzzzzz';
  const OTHER_BOT = 'bot_01jyyyyyyyyyyyyyyyyyyyyyyy';
  const botChat = { projectId: BOT_PROJECT, worktreeId: 'w', chatId: 'bc' };
  const caller = { kind: 'app_advisor' as const, chatId: 'bc' };
  const append = (text: string, botId = BOT): object => ({
    type: 'bots.propose',
    kind: 'instructions',
    botId,
    edit: { op: 'append', text },
  });
  let memory: MemoryInstructions;
  let live: boolean;

  beforeEach(() => {
    gate.enabled = true;
    gate.access = true;
    live = true;
    for (const fn of Object.values(spy)) fn.mockClear();
    memory = memoryInstructions();
    direct.changes = createBotInstructionsChatChanges({
      io: memory.io,
      isBotLive: () => Promise.resolve(live),
    });
    recordBotChatTurnOrigin({ ...botChat, localPersonTurn: true });
  });

  afterEach(() => {
    endBotChatTurn(botChat);
  });

  it('edits apply to the text as it is; a missing or repeated find changes nothing', () => {
    const text = 'Be brief.\n\nOpen PRs as drafts.\n\nUse tabs.\n';
    expect(
      applyBotInstructionsEdit(text, { op: 'append', text: ' Cite tickets. ' }),
    ).toBe('Be brief.\n\nOpen PRs as drafts.\n\nUse tabs.\n\nCite tickets.\n');
    expect(applyBotInstructionsEdit('', { op: 'append', text: 'One.' })).toBe(
      'One.\n',
    );
    expect(
      applyBotInstructionsEdit(text, {
        op: 'replace',
        find: 'as drafts',
        replaceWith: 'ready for review',
      }),
    ).toBe('Be brief.\n\nOpen PRs ready for review.\n\nUse tabs.\n');
    expect(
      applyBotInstructionsEdit(text, {
        op: 'remove',
        find: 'Open PRs as drafts.\n',
      }),
    ).toBe('Be brief.\n\nUse tabs.\n');
    const refusal = (find: string): string => {
      try {
        applyBotInstructionsEdit(text, { op: 'remove', find });
      } catch (error) {
        return error instanceof BotInstructionsChangeError
          ? error.reason
          : 'other';
      }
      return 'applied';
    };
    expect(refusal('spaces')).toBe('text_not_found');
    expect(refusal('.\n')).toBe('text_ambiguous');
  });

  it("the person's own turn in the Bot's chat saves once per tool call; undo restores it", async () => {
    const saved = await dispatchBotProposeAction(
      append('Open PRs as drafts.'),
      caller,
      {
        chat: botChat,
        requestKey: 'tool-1',
      },
    );
    expect(saved).toMatchObject({ ok: true, result: { saved: true } });
    // A retried call returns the same change and appends nothing more.
    expect(
      await dispatchBotProposeAction(append('Open PRs as drafts.'), caller, {
        chat: botChat,
        requestKey: 'tool-1',
      }),
    ).toEqual(saved);
    expect(memory.text(BOT)).toBe('Be brief.\n\nOpen PRs as drafts.\n');
    expect(memory.saves).toBe(1);
    expect(spy.propose).not.toHaveBeenCalled();
    const changeId =
      saved.ok &&
      saved.result &&
      typeof saved.result === 'object' &&
      'changeId' in saved.result
        ? saved.result.changeId
        : null;
    const undo = {
      type: 'bots.propose',
      kind: 'undo_instructions',
      botId: BOT,
      changeId,
    };
    // Another chat can't undo it.
    expect(
      await dispatchBotProposeAction(undo, caller, {
        chat: { ...botChat, worktreeId: 'w2' },
      }),
    ).toMatchObject({ ok: false });
    expect(
      await dispatchBotProposeAction(undo, caller, { chat: botChat }),
    ).toEqual({
      ok: true,
      result: { undone: true },
    });
    expect(memory.text(BOT)).toBe('Be brief.\n');
    expect(
      await dispatchBotProposeAction(undo, caller, { chat: botChat }),
    ).toMatchObject({
      ok: true,
    });
    expect(memory.saves).toBe(2);
    // Too long: refused with the limit, nothing saved.
    const tooLong = await dispatchBotProposeAction(
      append('x'.repeat(199_999)),
      caller,
      { chat: botChat },
    );
    expect(tooLong).toMatchObject({
      ok: false,
      error: { code: 'validation_failed' },
    });
    expect(JSON.stringify(tooLong)).toContain('200,000');
    expect(memory.saves).toBe(2);
  });

  it("any other turn, another Bot or a turn that stopped being the person's asks with a card", async () => {
    recordBotChatTurnOrigin({ ...botChat, localPersonTurn: false });
    expect(
      await dispatchBotProposeAction(append('From a tool result.'), caller, {
        chat: botChat,
      }),
    ).toEqual({ ok: true, result: { proposalId: 'bot_proposal_x' } });
    expect(spy.propose.mock.lastCall?.[0].change).toEqual({
      kind: 'instructions',
      botId: BOT,
      edit: { op: 'append', text: 'From a tool result.' },
    });
    // Undo is the person's only: no card for it.
    expect(
      await dispatchBotProposeAction(
        {
          type: 'bots.propose',
          kind: 'undo_instructions',
          botId: BOT,
          changeId:
            'bot_instructions_change_00000000-0000-4000-8000-000000000000',
        },
        caller,
        { chat: botChat },
      ),
    ).toMatchObject({ ok: false, error: { code: 'unsupported_action' } });
    recordBotChatTurnOrigin({ ...botChat, localPersonTurn: true });
    // Another Bot's instructions from this chat: a card.
    spy.propose.mockClear();
    await dispatchBotProposeAction(append('Other.', OTHER_BOT), caller, {
      chat: botChat,
    });
    expect(spy.propose).toHaveBeenCalledTimes(1);
    // A non-person input steered in before the write: nothing is saved.
    memory.hooks.beforeSave = (): void => undefined;
    const read = memory.io.read.bind(memory.io);
    memory.io.read = (botId): ReturnType<typeof read> => {
      endBotChatTurn(botChat);
      return read(botId);
    };
    expect(
      await dispatchBotProposeAction(append('Late.'), caller, {
        chat: botChat,
      }),
    ).toMatchObject({ ok: false, error: { code: 'unsupported_action' } });
    memory.io.read = read;
    recordBotChatTurnOrigin({ ...botChat, localPersonTurn: true });
    live = false;
    expect(
      await dispatchBotProposeAction(append('Deleted.'), caller, {
        chat: botChat,
      }),
    ).toMatchObject({ ok: false, error: { code: 'unknown_bot' } });
    expect(memory.saves).toBe(0);
  });

  it('a settings save meanwhile is kept, and undo after another edit is refused', async () => {
    memory.hooks.beforeSave = (): void =>
      memory.personSave(BOT, 'Be brief.\nUse tabs.\n');
    const saved = await dispatchBotProposeAction(
      append('Cite tickets.'),
      caller,
      { chat: botChat },
    );
    expect(memory.text(BOT)).toBe('Be brief.\nUse tabs.\n\nCite tickets.\n');
    const changeId =
      saved.ok &&
      saved.result &&
      typeof saved.result === 'object' &&
      'changeId' in saved.result
        ? saved.result.changeId
        : null;
    memory.personSave(BOT, 'Rewritten in settings.\n');
    const refusalMessage = (response: {
      ok: boolean;
      error?: { code: string; message: string };
    }): string | undefined => response.error?.message;
    const undone = await dispatchBotProposeAction(
      {
        type: 'bots.propose',
        kind: 'undo_instructions',
        botId: BOT,
        changeId,
      },
      caller,
      { chat: botChat },
    );
    expect(undone).toMatchObject({
      ok: false,
      error: { code: 'validation_failed' },
    });
    expect(refusalMessage(undone)).toContain("wasn't undone");
    expect(memory.text(BOT)).toBe('Rewritten in settings.\n');
    // A save that loses the race twice says nothing was saved, not undone.
    memory.hooks.beforeSave = (): void => {
      memory.personSave(BOT, 'First.\n');
      memory.hooks.beforeSave = (): void => memory.personSave(BOT, 'Second.\n');
    };
    const lost = await dispatchBotProposeAction(
      append('Cite tickets.'),
      caller,
      {
        chat: botChat,
      },
    );
    expect(lost).toMatchObject({
      ok: false,
      error: { code: 'validation_failed' },
    });
    expect(refusalMessage(lost)).toContain('nothing was saved');
    expect(memory.text(BOT)).toBe('Second.\n');
  });

  it('accepting a card applies the edit as it is then, once; create carries starting instructions', async () => {
    const f = fixture();
    const { botId } = await f.service.accept(
      (
        await f.service.propose({
          proposer: chat,
          change: {
            kind: 'create',
            draft: { name: 'Drafts', instructions: 'Open PRs as drafts.\n' },
          },
        })
      ).proposalId,
    );
    expect(f.instructions.text(botId)).toBe('Open PRs as drafts.\n');
    // Text that isn't there is refused at propose.
    await expect(
      f.service.propose({
        proposer: chat,
        change: {
          kind: 'instructions',
          botId,
          edit: { op: 'remove', find: 'spaces' },
        },
      }),
    ).rejects.toMatchObject({ reason: 'instructions_changed' });
    const replace = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'instructions',
        botId,
        edit: {
          op: 'replace',
          find: 'as drafts',
          replaceWith: 'ready for review',
        },
      },
    });
    const appendCard = await f.service.propose({
      proposer: chat,
      change: {
        kind: 'instructions',
        botId,
        edit: { op: 'append', text: 'Cite tickets.' },
      },
    });
    // The person rewrites them in settings first: the replace no longer applies.
    f.instructions.personSave(botId, 'Use tabs.\n');
    await expect(f.service.accept(replace.proposalId)).rejects.toMatchObject({
      reason: 'instructions_changed',
    });
    expect((await f.service.get(replace.proposalId))?.lastRefusal?.reason).toBe(
      'instructions_changed',
    );
    // An accept that died after its save finishes without a second append.
    f.instructions.hooks.crashAfterSave = true;
    await expect(f.service.accept(appendCard.proposalId)).rejects.toMatchObject(
      {
        outcomeUnknown: true,
      },
    );
    await f.makeService().accept(appendCard.proposalId);
    expect(f.instructions.text(botId)).toBe('Use tabs.\n\nCite tickets.\n');
  });

  it('a resumed accept decides from what its first attempt saved, never from the edit text', async () => {
    const f = fixture();
    const { botId } = await f.service.accept(
      (
        await f.service.propose({
          proposer: chat,
          change: { kind: 'create', draft: { name: 'Notes' } },
        })
      ).proposalId,
    );
    const card = async (
      edit:
        | { op: 'append'; text: string }
        | { op: 'replace'; find: string; replaceWith: string },
    ): Promise<string> =>
      (
        await f.service.propose({
          proposer: chat,
          change: { kind: 'instructions', botId, edit },
        })
      ).proposalId;
    const interrupted = async (
      proposalId: string,
      hook: 'crashAfterSave' | 'crashBeforeSave',
    ): Promise<void> => {
      f.instructions.hooks[hook] = true;
      await expect(f.service.accept(proposalId)).rejects.toMatchObject({
        outcomeUnknown: true,
      });
    };

    // A replacement that contains the text it replaces saves once.
    f.instructions.personSave(botId, 'Be concise.\n');
    const replace = await card({
      op: 'replace',
      find: 'Be concise.',
      replaceWith: 'Be concise. Use bullets.',
    });
    await interrupted(replace, 'crashAfterSave');
    await f.makeService().accept(replace);
    expect(f.instructions.text(botId)).toBe('Be concise. Use bullets.\n');

    // An append whose text already ends the instructions, interrupted before
    // its save landed, still saves on the retry.
    f.instructions.personSave(botId, 'Cite tickets.\n');
    const append = await card({ op: 'append', text: 'Cite tickets.' });
    await interrupted(append, 'crashBeforeSave');
    await f.makeService().accept(append);
    expect(f.instructions.text(botId)).toBe('Cite tickets.\n\nCite tickets.\n');

    // Saved, then edited elsewhere before the retry: refused, nothing written.
    f.instructions.personSave(botId, 'Be concise.\n');
    const again = await card({
      op: 'replace',
      find: 'Be concise.',
      replaceWith: 'Be concise. Use bullets.',
    });
    await interrupted(again, 'crashAfterSave');
    f.instructions.personSave(botId, 'Be concise. Use bullets. Use tabs.\n');
    await expect(f.makeService().accept(again)).rejects.toMatchObject({
      reason: 'instructions_changed',
    });
    expect(f.instructions.text(botId)).toBe(
      'Be concise. Use bullets. Use tabs.\n',
    );
  });
});
