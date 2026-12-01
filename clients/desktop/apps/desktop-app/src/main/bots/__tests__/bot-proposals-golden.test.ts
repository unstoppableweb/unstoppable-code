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
  propose: jest.fn<Promise<{ proposalId: string }>, [ProposeInput]>(() =>
    Promise.resolve({ proposalId: 'bot_proposal_x' }),
  ),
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
jest.mock('../proposals-host', (): object => ({
  getBotProposalService: (): typeof spy => spy,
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
import {
  BotProposalError,
  createBotProposalStore,
  type BotProposalStore,
  type BotProposer,
} from '../proposal-store';
import {
  BOT_PROPOSAL_MAX_OPEN_PER_CHAT,
  createBotProposalService,
  type BotProposalService,
} from '../proposals';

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
  proposalsFile: string;
}

function fixture(
  opts: { archived?: boolean | null; dir?: string } = {},
): Fixture {
  const state = {
    enabled: true,
    archived: opts.archived === undefined ? false : opts.archived,
    now: Date.UTC(2026, 10, 27),
    botWrites: 0,
  };
  let bots: string | undefined;
  let proposals: string | undefined;
  const projectExists = (id: string): Promise<boolean> =>
    Promise.resolve(id === PROJECT || id === OTHER);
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
  const runtime = createDesktopRuntime({
    botsHost: { store: registry, visibility, postCreate: [] },
  });
  const hooks: Fixture['hooks'] = { crashAfterBotWrite: false };
  const wrapped: Pick<Runtime, 'instruction' | 'query'> = {
    instruction: async (operation, input, options) => {
      const result = await runtime.instruction(operation, input, options);
      if (hooks.crashAfterBotWrite) {
        hooks.crashAfterBotWrite = false;
        throw new Error('process died after the Bot write');
      }
      const key = options?.metadata?.idempotencyKey ?? '';
      await hooks.afterWrite?.(operation, key.slice(key.lastIndexOf(':') + 1));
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
  const makeService = (): BotProposalService =>
    createBotProposalService({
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
    proposalsFile,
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

  it('stale revision is accepted at propose and refused at accept', async () => {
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
      return Promise.resolve({ proposalId: 'bot_proposal_x' });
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
    noAnswer();
  });
});
