/**
 * CAN-8128 golden: an agent proposes a Bot change with bots.propose, Electron
 * main records it, and only the person's accept changes a Bot. Covers the
 * proposal record (main-owned file, bounds, expiry, crash replay), the
 * dispatch entry points an agent can reach, and the absence of any agent
 * route to accept or decline.
 */
import { createHash, randomUUID } from 'node:crypto';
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

// CAN-9525: the Bot storage guard, failing on demand as when the Bot's
// folder can't be read; otherwise the real one.
const storage: { guardError: Error | null } = { guardError: null };
// CAN-9525 rule M: main's shared-copy wiring over an in-memory Bot (when
// `mainShare.bot` is set; otherwise the real files), and the plugin catalog
// loads it must never make. `loadMarketplaces` is the load that can write
// `globalPluginSelections` and broadcast the change.
const mainShare: {
  bot: BotRecord | null;
  selections: ChatTabPluginSelections | null;
} = { bot: null, selections: null };
const catalogLoads = {
  shareable: jest.fn(),
  marketplaces: jest.fn(),
};
jest.mock('../bot-home', (): object => {
  const actual = jest.requireActual<typeof BotHome>('../bot-home');
  return {
    ...actual,
    guardCustomBotStorage: (
      ...args: Parameters<typeof actual.guardCustomBotStorage>
    ): Promise<void> =>
      storage.guardError === null
        ? actual.guardCustomBotStorage(...args)
        : Promise.reject(storage.guardError),
    readBotInstructions: (
      ...args: Parameters<typeof actual.readBotInstructions>
    ): ReturnType<typeof actual.readBotInstructions> =>
      mainShare.bot === null
        ? actual.readBotInstructions(...args)
        : Promise.resolve({ content: 'Be helpful.' } as Awaited<
            ReturnType<typeof actual.readBotInstructions>
          >),
  };
});
jest.mock('../visibility', (): object => {
  const actual = jest.requireActual<typeof Visibility>('../visibility');
  return {
    ...actual,
    readVisibleBot: (botId: string): Promise<BotRecord> =>
      mainShare.bot === null
        ? actual.readVisibleBot(botId)
        : Promise.resolve(mainShare.bot),
  };
});
jest.mock('../bot-settings', (): object => {
  const actual = jest.requireActual<typeof BotSettings>('../bot-settings');
  return {
    ...actual,
    readBotSettings: (
      ...args: Parameters<typeof actual.readBotSettings>
    ): ReturnType<typeof actual.readBotSettings> => {
      if (mainShare.selections === null) return actual.readBotSettings(...args);
      const defaults = actual.normalizeBotSettings(undefined);
      return Promise.resolve({
        ...defaults,
        definition: {
          ...defaults.definition,
          pluginSelections: mainShare.selections,
        },
      });
    },
  };
});
jest.mock('../../plugins/shareable-plugin-resolution', (): object => ({
  ...jest.requireActual<object>('../../plugins/shareable-plugin-resolution'),
  // What an older build resolved through: the person's own GitHub and
  // built-in skills, which an organization's namesake would match.
  loadShareablePluginCatalog: (): Promise<object> => {
    catalogLoads.shareable();
    return Promise.resolve({
      skills: [
        {
          name: 'review',
          sourceId: 'github:acme:tools',
          shareableSource: { type: 'github', repo: 'acme/tools' },
        },
        {
          name: 'notes',
          sourceId: 'builtin:app',
          shareableSource: { type: 'builtin', id: 'app' },
        },
      ],
      marketplaces: [],
    });
  },
}));
jest.mock('../../plugins/plugin-service', (): object => ({
  ...jest.requireActual<object>('../../plugins/plugin-service'),
  loadMarketplaces: (): Promise<object> => {
    catalogLoads.marketplaces();
    return Promise.resolve({ success: false });
  },
}));

import type * as Admission from '../bot-effect-admission';
import type * as BotHome from '../bot-home';
import type * as BotSettings from '../bot-settings';
import type * as Visibility from '../visibility';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import { BotHomeUnavailableError, customBotLifecycleProbe } from '../bot-home';
import type * as DiscoveryErrors from '../../project-discovery/errors';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { getCustomBotSettingsFilePath } from '../../lib/paths';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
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
import { createBotRegistryStore, getBotRegistryStore } from '../registry-store';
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
import type { IpcMainInvokeEvent } from 'electron';
import {
  botSharePath,
  sharedBotIdForCreateKey,
  SHARED_BOT_CREATE_STOPPED_CODE,
  SHARED_BOT_DOCUMENT_VERSION,
  type SharedBotDetail,
  type SharedBotDocument,
  type SharedBotPublicShareInfo,
} from '@canopy/protocol/bots';
import type {
  BotSharePublishResponse,
  BotShareStopResponse,
} from '@canopy/desktop-shared/lib/bot-share';
import { createBotShareHandlers } from '../../ipc/bot-share';
import { buildSharedBotDocument } from '../share/build-shared-bot-document';
import { buildMainSharedBotDocument } from '../share/main-bot-share';
import {
  botShareClient,
  type PublishedPublicLink,
} from '../share/bot-share-client';
import {
  botSettingsForWrite,
  BotSettingsUnreadableError,
  normalizeBotSettings,
  parseBotShareForCleanup,
  readBotSettings,
  readBotShareForCleanup,
  recordBotShare,
  updateBotSettings,
  type BotSettingsFile,
  type BotShareCleanupRead,
  type BotShareRecord,
} from '../bot-settings';
import {
  CanopyCloudClientError,
  type CanopyCloudCredentialContext,
} from '../../canopy-cloud/client';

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

/**
 * CAN-9525 round 3: sharing a Bot from its menu. Rule V: every cloud write
 * is tied to the exact version the person reviewed (content hash and
 * audience revision), so a change made elsewhere is refused with nothing
 * written. Rule U: only a confirmed state counts as done or gone.
 */
describe('Bot share: reviewed version only, confirmed state only (CAN-9525)', () => {
  const SHARE_BOT = 'bot_01m989c9m0zc6vwdz24r4730bx';
  const SHARED_ID = '11111111-1111-4111-8111-111111111111';
  const T1 = '2026-12-07T10:00:00.000Z';
  const T2 = '2026-12-07T11:00:00.000Z';
  // The revision a public link moves the cloud row to.
  const T3 = '2026-12-07T12:00:00.000Z';
  const event = {} as unknown as IpcMainInvokeEvent;
  const document: SharedBotDocument = {
    version: SHARED_BOT_DOCUMENT_VERSION,
    id: SHARE_BOT,
    name: 'Release helper',
    description: null,
    glyph: { kind: 'default' },
    instructions: 'Be helpful.',
    plugins: [],
    routines: [],
  };
  const row = (over: Partial<SharedBotDetail> = {}): SharedBotDetail => ({
    id: SHARED_ID,
    name: 'Release helper',
    description: null,
    contentHash: 'h1',
    shareScope: 'private',
    owner: { type: 'user', id: 'u1', name: null },
    createdAt: T1,
    updatedAt: T1,
    createdBy: { id: 'u1', name: null, email: null },
    canUpdate: true,
    canDelete: true,
    publicShare: null,
    bot: document,
    ...over,
  });
  const link: SharedBotPublicShareInfo = {
    externalId: 'ext-1',
    pinnedContentHash: 'h1',
    upToDate: true,
    sharePath: '/s/bots/ext-1',
    createdAt: T1,
    updatedAt: T1,
  };
  const record = (over: Partial<BotShareRecord> = {}): BotShareRecord => ({
    sharedBotId: SHARED_ID,
    audience: 'public',
    publishedContentHash: 'h1',
    externalId: null,
    publishedAt: T1,
    includePlugins: true,
    accountId: 'u1',
    pendingAudience: null,
    pendingCreate: null,
    ...over,
  });
  // The local Bot the real builder reads, for the rows that fail its
  // settings read.
  const sharedBot: BotRecord = {
    botId: SHARE_BOT,
    kind: 'custom',
    name: 'Release helper',
    description: null,
    glyph: { kind: 'default' },
    pins: [],
    showInSidebar: true,
    pinnedToTop: false,
    primaryChatId: null,
    primaryRevision: 0,
    createdAt: T1,
    updatedAt: T1,
    revision: 1,
    deletedAt: null,
  };
  // Rule N (c): the account every review below is under.
  const ACCOUNT_ID = 'u1';
  const credential: CanopyCloudCredentialContext = {
    baseUrl: 'https://cloud.test',
    apiKey: 'key-u1',
    account: {
      id: ACCOUNT_ID,
      name: 'Ada',
      email: 'ada@example.test',
      role: 'ADMIN',
    },
  };
  const notFound = (): CanopyCloudClientError =>
    new CanopyCloudClientError('http-error', 'Bot not found', 404);

  type ShareHandlers = ReturnType<typeof createBotShareHandlers>;
  type HookStep = 'build' | 'credential' | 'save' | 'settings';
  interface Reviewed {
    readonly contentHash: string;
    readonly updatedAt: string;
    readonly publicShareId: string | null;
  }
  interface ShareHarness {
    readonly handlers: ShareHandlers;
    readonly client: {
      readonly get: jest.Mock<Promise<SharedBotDetail>, []>;
      readonly create: jest.Mock<
        Promise<SharedBotDetail>,
        Parameters<typeof botShareClient.create>
      >;
      readonly update: jest.Mock<
        Promise<SharedBotDetail>,
        Parameters<typeof botShareClient.update>
      >;
      readonly publishPublic: jest.Mock<
        Promise<PublishedPublicLink>,
        [string, Reviewed, CanopyCloudCredentialContext]
      >;
      readonly remove: jest.Mock<
        Promise<void>,
        Parameters<typeof botShareClient.remove>
      >;
      readonly fence: jest.Mock<
        Promise<void>,
        Parameters<typeof botShareClient.fence>
      >;
    };
    /** The cloud row each read returns, in order; the last one repeats. */
    readonly reads: (SharedBotDetail | Error)[];
    readonly writes: string[];
    readonly settings: () => BotSettingsFile;
    /** Overrides the share record read; null goes back to the stored one. */
    readonly setCleanupRead: (next: BotShareCleanupRead | null) => void;
    /**
     * Makes reading the settings file fail with `error`: on every lenient
     * read, or only on the shared copy's build (the real builder).
     */
    readonly failSettingsRead: (
      error: Error,
      during: 'every_read' | 'build',
    ) => void;
    /** Makes the nth settings save (counted from 1) fail. */
    readonly failSave: (call: number) => void;
    /** Reads the share record with the real strict reader and its guard. */
    readonly useRealShareReader: () => void;
    /** The dialog's preview: the hash Share would send now. */
    readonly preview: () => Promise<string>;
    /** Turns Bots on or off in Labs (the live gate). */
    readonly setEnabled: (enabled: boolean) => void;
    /**
     * Runs `run` once (and waits for it), while the next build or credential
     * read is pending, or right after the next forward settings save lands
     * (`save`).
     */
    readonly during: (step: HookStep, run: () => void | Promise<void>) => void;
    /** Signs in as another account (rule N c), or out with null. */
    readonly signIn: (next: CanopyCloudCredentialContext | null) => void;
    /** Replaces this computer's share record, as another window would. */
    readonly replaceRecord: (next: BotShareRecord | null) => void;
    /**
     * Makes the Bot's instructions longer than the shared format allows, so
     * the real builder refuses every preview.
     */
    readonly oversize: () => void;
  }

  function share(
    start: {
      stored?: BotShareRecord | null;
      /**
       * A real custom Bot whose settings the handlers read and write through
       * the production settings writers and their availability guard; the
       * live gate is then the Labs gate they read.
       */
      realBot?: BotId;
    } = {},
  ): ShareHarness {
    const realBot = start.realBot;
    let settings: BotSettingsFile = {
      ...normalizeBotSettings(undefined),
      share: start.stored ?? null,
    };
    let cleanupRead: BotShareCleanupRead | null = null;
    let realShareReader = false;
    let settingsError: {
      error: Error;
      during: 'every_read' | 'build';
    } | null = null;
    let oversized = false;
    const failingSaves = new Set<number>();
    let saves = 0;
    let enabled = true;
    let signedInAs: CanopyCloudCredentialContext | null = credential;
    const hooks = new Map<HookStep, () => void | Promise<void>>();
    const runHook = async (step: HookStep): Promise<void> => {
      const run = hooks.get(step);
      hooks.delete(step);
      await run?.();
    };
    const writes: string[] = [];
    const reads: (SharedBotDetail | Error)[] = [];
    const client: ShareHarness['client'] = {
      get: jest.fn((): Promise<SharedBotDetail> => {
        const next = reads.length > 1 ? reads.shift() : reads[0];
        if (next === undefined) return Promise.reject(notFound());
        if (next instanceof Error) return Promise.reject(next);
        return Promise.resolve(next);
      }),
      create: jest.fn<
        Promise<SharedBotDetail>,
        Parameters<typeof botShareClient.create>
      >((): Promise<SharedBotDetail> => {
        writes.push('create');
        return Promise.resolve(row());
      }),
      update: jest.fn<
        Promise<SharedBotDetail>,
        Parameters<typeof botShareClient.update>
      >((): Promise<SharedBotDetail> => {
        writes.push('update');
        return Promise.resolve(row({ updatedAt: T2 }));
      }),
      publishPublic: jest.fn(
        (
          _id: string,
          expected: Reviewed,
          sentAs: CanopyCloudCredentialContext,
        ): Promise<PublishedPublicLink> => {
          writes.push(
            `publish:${expected.contentHash}:${sentAs.account?.id ?? ''}`,
          );
          return Promise.resolve({ publicShare: link, revision: T3 });
        },
      ),
      remove: jest.fn<Promise<void>, Parameters<typeof botShareClient.remove>>(
        (): Promise<void> => {
          writes.push('remove');
          return Promise.resolve();
        },
      ),
      fence: jest.fn<Promise<void>, Parameters<typeof botShareClient.fence>>(
        (): Promise<void> => {
          writes.push('fence');
          return Promise.resolve();
        },
      ),
    };
    const handlers = createBotShareHandlers({
      isTrustedSender: () => true,
      isEnabled: () => (realBot === undefined ? enabled : gate.enabled),
      build: async (botId, include) => {
        await runHook('build');
        if (oversized)
          return buildSharedBotDocument(botId, include, {
            readBot: () => Promise.resolve(sharedBot),
            readInstructions: () => Promise.resolve('x'.repeat(200_001)),
            readPluginSelections: () =>
              Promise.resolve({
                collectionIds: [],
                skillRefs: [],
                pluginRefs: [],
                mcpServerRefs: [],
              }),
          });
        if (settingsError === null) return { document, excluded: [] };
        const { error } = settingsError;
        return buildSharedBotDocument(botId, include, {
          readBot: () => Promise.resolve(sharedBot),
          readInstructions: () => Promise.resolve(document.instructions),
          readPluginSelections: () => Promise.reject(error),
        });
      },
      readSettings: async (botId) => {
        if (realBot !== undefined) return readBotSettings(botId);
        await runHook('settings');
        if (settingsError?.during === 'every_read') throw settingsError.error;
        return settings;
      },
      lifecycleProbe: () =>
        realBot === undefined
          ? Promise.resolve(() => null)
          : customBotLifecycleProbe(),
      readShareForCleanup: (botId) =>
        realShareReader || realBot !== undefined
          ? readBotShareForCleanup(botId)
          : Promise.resolve(
              cleanupRead ?? { status: 'read', share: settings.share },
            ),
      updateSettings: async (botId, patch, options) => {
        if (realBot !== undefined) {
          const saved = await updateBotSettings(botId, patch, options);
          await runHook('save');
          return saved;
        }
        saves += 1;
        if (failingSaves.has(saves)) throw new Error('The disk is full.');
        settings = {
          ...settings,
          ...(patch.share === undefined ? {} : { share: patch.share }),
        };
        await runHook('save');
        return settings;
      },
      recordShare: (botId, recorded, options) => {
        if (realBot !== undefined)
          return recordBotShare(botId, recorded, options);
        saves += 1;
        if (failingSaves.has(saves))
          return Promise.reject(new Error('The disk is full.'));
        settings = { ...settings, share: recorded };
        return Promise.resolve(settings);
      },
      resolveCredential: async () => {
        await runHook('credential');
        return signedInAs;
      },
      client,
      webUrl: (path) => `https://cloud.test${path}`,
    });
    return {
      handlers,
      client,
      reads,
      writes,
      settings: (): BotSettingsFile => settings,
      setCleanupRead: (next: BotShareCleanupRead | null): void => {
        cleanupRead = next;
      },
      failSettingsRead: (error, during): void => {
        settingsError = { error, during };
      },
      failSave: (call: number): void => {
        failingSaves.add(call);
      },
      useRealShareReader: (): void => {
        realShareReader = true;
      },
      preview: async (): Promise<string> =>
        (await handlers.getState(event, { botId: SHARE_BOT }))
          .currentContentHash,
      setEnabled: (next: boolean): void => {
        if (realBot === undefined) enabled = next;
        else gate.enabled = next;
      },
      during: (step, run): void => {
        hooks.set(step, run);
      },
      signIn: (next): void => {
        signedInAs = next;
      },
      replaceRecord: (next): void => {
        settings = { ...settings, share: next };
      },
      oversize: (): void => {
        oversized = true;
      },
    };
  }

  function refusal(
    response: BotSharePublishResponse,
  ): Extract<BotSharePublishResponse, { ok: false }> {
    if (response.ok) throw new Error('expected a refusal');
    return response;
  }

  function stopReason(response: BotShareStopResponse): string {
    return response.ok ? 'ok' : response.reason;
  }

  // Rule Q′ (CAN-9589): the cloud's keyed create and fence.
  const sha1 = (data: Uint8Array): Uint8Array =>
    createHash('sha1').update(data).digest();
  const TEAM_SHARE = {
    botId: SHARE_BOT,
    audience: 'team',
    teamId: 'team-1',
    include: { plugins: true, routines: false },
    expectedAccountId: ACCOUNT_ID,
  } as const;
  const lostReply = (): CanopyCloudClientError =>
    new CanopyCloudClientError('network-error', 'socket hang up');
  const stoppedReply = (): CanopyCloudClientError =>
    new CanopyCloudClientError(
      'http-error',
      'This share was stopped.',
      409,
      SHARED_BOT_CREATE_STOPPED_CODE,
      undefined,
      true,
    );
  /**
   * What happens to a create: `ok`; `lost`, its reply lost after it
   * landed; `delayed`, its reply lost and the create held back, to land
   * only at `cloud.deliverDelayed()`; or a refusal.
   */
  type Reply = 'ok' | 'lost' | 'delayed' | CanopyCloudClientError;
  /**
   * The cloud's keyed create and fence (rule Q′): a key is claimed once,
   * forever. The first create under a key makes one share (its id named
   * by the account and the key) and a repeat returns it; a claimed key
   * with no share answers `share_stopped`. The fence claims the key and
   * deletes its share. `fenceReplies` says what happens to each fence:
   * `lost`, its reply lost after it landed; `unsent`, it failed before
   * reaching the cloud.
   */
  function keyedCloud(
    f: ShareHarness,
    replies: Reply[],
    fenceReplies: ('ok' | 'lost' | 'unsent')[] = [],
  ): {
    readonly live: Map<string, SharedBotDetail>;
    readonly keys: string[];
    readonly deliverDelayed: () => Promise<SharedBotDetail | Error>;
  } {
    const live = new Map<string, SharedBotDetail>();
    const claimed = new Set<string>();
    const keys: string[] = [];
    const delayed: (() => SharedBotDetail | Error)[] = [];
    const land = (
      accountId: string,
      body: { readonly createKey: string; readonly shareScope?: string },
    ): SharedBotDetail | Error => {
      const id = sharedBotIdForCreateKey(accountId, body.createKey, sha1);
      if (claimed.has(body.createKey)) {
        return live.get(id) ?? stoppedReply();
      }
      claimed.add(body.createKey);
      const made = row({
        id,
        shareScope: body.shareScope === 'team' ? 'team' : 'private',
      });
      live.set(id, made);
      return made;
    };
    f.client.create.mockImplementation((body, sentAs) => {
      keys.push(body.createKey);
      f.writes.push('create');
      const reply = replies.shift() ?? 'ok';
      if (reply instanceof Error) return Promise.reject(reply);
      const accountId = sentAs.account?.id ?? '';
      if (reply === 'delayed') {
        delayed.push(() => land(accountId, body));
        return Promise.reject(lostReply());
      }
      const landed = land(accountId, body);
      if (landed instanceof Error) return Promise.reject(landed);
      if (reply === 'lost') return Promise.reject(lostReply());
      return Promise.resolve(landed);
    });
    f.client.remove.mockImplementation((id) => {
      f.writes.push('remove');
      live.delete(id);
      return Promise.resolve();
    });
    f.client.fence.mockImplementation((key, sentAs) => {
      f.writes.push('fence');
      const reply = fenceReplies.shift() ?? 'ok';
      if (reply === 'unsent') return Promise.reject(lostReply());
      claimed.add(key);
      live.delete(sharedBotIdForCreateKey(sentAs.account?.id ?? '', key, sha1));
      return reply === 'lost' ? Promise.reject(lostReply()) : Promise.resolve();
    });
    return {
      live,
      keys,
      deliverDelayed: () =>
        Promise.resolve(delayed.shift()?.() ?? new Error('nothing held')),
    };
  }
  describe('rule V: a change made elsewhere is refused, nothing written', () => {
    it('rule U′: an update never creates. Publish update for a share stopped elsewhere, one with no reviewed copy, or an unfinished create is refused: no create, fence or link call', async () => {
      const update = {
        botId: SHARE_BOT,
        expectedAccountId: ACCOUNT_ID,
        audience: 'public',
        include: { plugins: true, routines: false },
        update: true,
      } as const;
      const reviewedCopy = {
        expectedSharedBotId: SHARED_ID,
        expectedContentHash: 'h1',
        expectedUpdatedAt: T1,
        expectedPublicShareId: 'ext-1',
      };
      // Another window stopped the share: its record is gone. The dialog's
      // check had failed, so it names no share; or it names the stopped one.
      const f = share();
      const preview = await f.preview();
      for (const named of [{}, reviewedCopy]) {
        const response = refusal(
          await f.handlers.publish(event, {
            ...update,
            ...named,
            previewContentHash: preview,
          }),
        );
        expect(response.reason).toBe('changed_elsewhere');
      }
      expect(f.client.create).not.toHaveBeenCalled();
      expect(f.client.publishPublic).not.toHaveBeenCalled();
      expect(f.writes).toEqual([]);
      expect(f.settings().share ?? null).toBeNull();
      // A share whose create didn't finish is not a share to update: no
      // fence and no new create.
      const pending = record({
        pendingCreate: {
          key: 'k1',
          body: { bot: document, shareScope: 'private' },
        },
      });
      // The same Bot's preview: a share read now would fence that create.
      const g = share({ stored: pending });
      const refused = refusal(
        await g.handlers.publish(event, {
          ...update,
          expectedSharedBotId: SHARED_ID,
          previewContentHash: preview,
        }),
      );
      expect(refused.reason).toBe('changed_elsewhere');
      expect(g.client.create).not.toHaveBeenCalled();
      expect(g.client.publishPublic).not.toHaveBeenCalled();
      expect(g.writes).toEqual([]);
      expect(g.settings().share).toEqual(pending);
      // Control: the same update of the live share it reviewed updates it
      // and keeps its link.
      const h = share({ stored: record({ externalId: 'ext-1' }) });
      h.reads.push(row({ publicShare: link }));
      h.client.update.mockResolvedValueOnce(
        row({ updatedAt: T2, publicShare: link }),
      );
      const hPreview = await h.preview();
      const kept = await h.handlers.publish(event, {
        ...update,
        ...reviewedCopy,
        previewContentHash: hPreview,
      });
      expect(kept.ok).toBe(true);
      expect(h.client.create).not.toHaveBeenCalled();
      expect(h.client.update).toHaveBeenCalledTimes(1);
    });

    it('refuses the first public link when the cloud copy changed after it was saved', async () => {
      const f = share();
      const preview = await f.preview();
      // The copy is saved (h1), then another window edits it before the link.
      f.reads.push(row({ contentHash: 'h2', updatedAt: T2 }));
      const response = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'public',
          include: { plugins: true, routines: false },
          previewContentHash: preview,
        }),
      );
      expect(response.reason).toBe('changed_elsewhere');
      expect(response.message).toBe('Changed elsewhere. Review again.');
      expect(f.writes).toEqual(['create']);
      expect(f.client.publishPublic).not.toHaveBeenCalled();
      // A partial result: the saved copy is recorded and returned.
      expect(response.savedShare?.sharedBotId).toBe(SHARED_ID);
      expect(f.settings().share?.sharedBotId).toBe(SHARED_ID);
    });

    it('sends the reviewed hash with the link, and the cloud compare refuses a later change', async () => {
      const f = share();
      const preview = await f.preview();
      f.reads.push(row());
      f.client.publishPublic.mockRejectedValueOnce(
        new CanopyCloudClientError(
          'http-error',
          'Bot has changed since it was loaded',
          409,
        ),
      );
      const response = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'public',
          include: { plugins: true, routines: false },
          previewContentHash: preview,
        }),
      );
      expect(f.client.publishPublic).toHaveBeenCalledWith(
        SHARED_ID,
        { contentHash: 'h1', updatedAt: T1, publicShareId: null },
        credential,
      );
      expect(response.reason).toBe('changed_elsewhere');
      expect(response.savedShare?.sharedBotId).toBe(SHARED_ID);
    });

    it('refuses a link retry when the cloud copy changed since it was shared', async () => {
      const f = share({ stored: record() });
      f.reads.push(row({ contentHash: 'h2', updatedAt: T2 }));
      const response = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          retryPublicLink: true,
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
        }),
      );
      expect(response.reason).toBe('changed_elsewhere');
      expect(f.writes).toEqual([]);
      expect(f.settings().share).toEqual(record());
    });

    it('a review that saw a public link revoked since by an older server (same revision) is refused: nothing is updated or published again', async () => {
      // The dialog reviewed h1 at T1 with link ext-1. A server before rule
      // R1 then revoked the link without moving the revision.
      const reviewedWithLink = {
        expectedSharedBotId: SHARED_ID,
        expectedContentHash: 'h1',
        expectedUpdatedAt: T1,
        expectedPublicShareId: 'ext-1',
      };
      const f = share({ stored: record({ externalId: 'ext-1' }) });
      f.reads.push(row({ publicShare: null }));
      const preview = await f.preview();
      const shared = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'public',
          include: { plugins: true, routines: false },
          ...reviewedWithLink,
          previewContentHash: preview,
        }),
      );
      expect(shared.reason).toBe('changed_elsewhere');
      const retried = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          retryPublicLink: true,
          ...reviewedWithLink,
        }),
      );
      expect(retried.reason).toBe('changed_elsewhere');
      expect(f.client.update).not.toHaveBeenCalled();
      expect(f.client.publishPublic).not.toHaveBeenCalled();
      expect(f.writes).toEqual([]);
      expect(f.settings().share).toEqual(record({ externalId: 'ext-1' }));
      // The same review, with the link still there, is sent with its link
      // for the cloud to compare under its row lock.
      const g = share({ stored: record({ externalId: 'ext-1' }) });
      g.reads.push(row({ publicShare: link }));
      g.client.update.mockResolvedValueOnce(
        row({ updatedAt: T2, publicShare: link }),
      );
      const kept = await g.handlers.publish(event, {
        botId: SHARE_BOT,
        expectedAccountId: ACCOUNT_ID,
        audience: 'public',
        include: { plugins: true, routines: false },
        ...reviewedWithLink,
        previewContentHash: await g.preview(),
      });
      expect(kept.ok).toBe(true);
      expect(g.client.update).toHaveBeenCalledWith(
        SHARED_ID,
        expect.objectContaining({ expectedPublicShareId: 'ext-1' }),
        credential,
      );
    });

    it('a link retry publishes only the version the dialog reviewed: a newer share saved elsewhere is refused, and nothing is published', async () => {
      // This dialog's share (h1 at T1) failed its link; another window then
      // saved a newer public share (h2 at T2), and this computer recorded it.
      const f = share({
        stored: record({ publishedContentHash: 'h2', publishedAt: T2 }),
      });
      f.reads.push(row({ contentHash: 'h2', updatedAt: T2 }));
      const stale = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          retryPublicLink: true,
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
        }),
      );
      expect(stale.reason).toBe('changed_elsewhere');
      expect(f.client.publishPublic).not.toHaveBeenCalled();
      expect(f.writes).toEqual([]);
      // A retry from a review of the newer share publishes exactly that
      // one, and the record takes the link's new revision.
      const current = await f.handlers.publish(event, {
        botId: SHARE_BOT,
        expectedAccountId: ACCOUNT_ID,
        retryPublicLink: true,
        expectedSharedBotId: SHARED_ID,
        expectedContentHash: 'h2',
        expectedUpdatedAt: T2,
        expectedPublicShareId: null,
      });
      expect(current.ok).toBe(true);
      expect(f.client.publishPublic).toHaveBeenCalledWith(
        SHARED_ID,
        { contentHash: 'h2', updatedAt: T2, publicShareId: null },
        credential,
      );
      expect(f.settings().share).toEqual(
        record({
          publishedContentHash: 'h2',
          publishedAt: T3,
          externalId: 'ext-1',
        }),
      );
    });

    it('a link reply without the revision (a server that didn’t check the reviewed version) is not saved as a confirmed public link', async () => {
      const f = share();
      const preview = await f.preview();
      f.reads.push(row());
      // The real client, over a reply with no `botUpdatedAt`.
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ publicShare: link }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      f.client.publishPublic.mockImplementationOnce((id, reviewed, sentAs) =>
        botShareClient.publishPublic(id, reviewed, sentAs),
      );
      try {
        const response = refusal(
          await f.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            audience: 'public',
            include: { plugins: true, routines: false },
            previewContentHash: preview,
          }),
        );
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        // The reviewed version, its public link included (none yet).
        const sent = fetchSpy.mock.calls[0]?.[1]?.body;
        expect(typeof sent === 'string' ? JSON.parse(sent) : sent).toEqual({
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
        });
        expect(response.reason).toBe('unconfirmed');
        expect(response.savedShare?.link).toBeNull();
        // The share is recorded (Stop still finds it), its link is not.
        expect(f.settings().share).toEqual(record({ externalId: null }));
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('a link retry after an audience move to public whose reply was lost follows the cloud row, and saves the public audience', async () => {
      // The move from Team to public committed (T2) but its reply was lost:
      // the record still says Team, with public pending.
      const f = share({
        stored: record({ audience: 'team', pendingAudience: 'public' }),
      });
      f.reads.push(row({ updatedAt: T2 }));
      const response = await f.handlers.publish(event, {
        botId: SHARE_BOT,
        expectedAccountId: ACCOUNT_ID,
        retryPublicLink: true,
        expectedSharedBotId: SHARED_ID,
        expectedContentHash: 'h1',
        expectedUpdatedAt: T2,
        expectedPublicShareId: null,
      });
      expect(response.ok).toBe(true);
      expect(f.client.publishPublic).toHaveBeenCalledWith(
        SHARED_ID,
        { contentHash: 'h1', updatedAt: T2, publicShareId: null },
        credential,
      );
      expect(f.settings().share).toEqual(
        record({ publishedAt: T3, externalId: 'ext-1' }),
      );
      // A cloud row that isn't public refuses the retry, with nothing sent.
      const g = share({ stored: record() });
      g.reads.push(row({ shareScope: 'team', updatedAt: T2 }));
      const refused = refusal(
        await g.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          retryPublicLink: true,
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T2,
          expectedPublicShareId: null,
        }),
      );
      expect(refused.message).toBe(
        'This Bot isn’t shared with a public link anymore. Close and reopen Share.',
      );
      expect(g.writes).toEqual([]);
    });

    it('a link retry whose publish fails answers the cloud row it confirmed (public, its revision, no link), and a retry from that answer succeeds', async () => {
      // The move from Team to public committed (T2), its reply was lost.
      const f = share({
        stored: record({ audience: 'team', pendingAudience: 'public' }),
      });
      f.reads.push(row({ updatedAt: T2 }));
      f.client.publishPublic.mockRejectedValueOnce(
        new CanopyCloudClientError('network-error', 'Network error'),
      );
      const first = await f.handlers.publish(event, {
        botId: SHARE_BOT,
        expectedAccountId: ACCOUNT_ID,
        retryPublicLink: true,
        expectedSharedBotId: SHARED_ID,
        expectedContentHash: 'h1',
        expectedUpdatedAt: T2,
        expectedPublicShareId: null,
      });
      if (!first.ok) throw new Error('expected the link to be left to retry');
      expect(first.publicLinkFailed).toBe(true);
      expect(first.share).toEqual(
        expect.objectContaining({
          audience: 'public',
          publishedAt: T2,
          link: null,
        }),
      );
      const second = await f.handlers.publish(event, {
        botId: SHARE_BOT,
        expectedAccountId: ACCOUNT_ID,
        retryPublicLink: true,
        expectedSharedBotId: SHARED_ID,
        expectedContentHash: 'h1',
        expectedUpdatedAt: first.share.publishedAt,
        expectedPublicShareId: null,
      });
      expect(second.ok).toBe(true);
      expect(f.settings().share).toEqual(
        record({ publishedAt: T3, externalId: 'ext-1' }),
      );
    });

    it('against a hosted server older than the reviewed routes, no guarded write is accepted and the desktop says so', async () => {
      // An older server: its original routes write without comparing the
      // reviewed version; it has no reviewed routes (Next's HTML 404).
      const accepted: string[] = [];
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockImplementation((input, init) => {
          const url =
            input instanceof Request
              ? input.url
              : input instanceof URL
                ? input.href
                : input;
          const method = init?.method ?? 'GET';
          const json = (body: unknown): Response =>
            new Response(JSON.stringify(body), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          if (method === 'PUT' && url.endsWith(`/api/v1/bots/${SHARED_ID}`)) {
            accepted.push('update');
            return Promise.resolve(json(row({ updatedAt: T2 })));
          }
          if (
            method === 'POST' &&
            url.endsWith(`/api/v1/bots/${SHARED_ID}/public-share`)
          ) {
            accepted.push('publish');
            return Promise.resolve(json({ publicShare: link }));
          }
          return Promise.resolve(
            new Response('<!DOCTYPE html><title>404</title>', {
              status: 404,
              headers: { 'Content-Type': 'text/html' },
            }),
          );
        });
      try {
        // An audience update (Team to Anyone with the link).
        const f = share({ stored: record({ audience: 'team' }) });
        f.reads.push(row({ shareScope: 'team' }));
        f.client.update.mockImplementationOnce((id, body, sentAs) =>
          botShareClient.update(id, body, sentAs),
        );
        const preview = await f.preview();
        const updated = refusal(
          await f.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            audience: 'public',
            include: { plugins: true, routines: false },
            expectedSharedBotId: SHARED_ID,
            expectedContentHash: 'h1',
            expectedUpdatedAt: T1,
            expectedPublicShareId: null,
            previewContentHash: preview,
          }),
        );
        // Nothing reached a route that writes without the compare.
        expect(accepted).toEqual([]);
        expect(updated.reason).toBe('failed');
        expect(updated.message).toBe(
          'The cloud can’t take this change yet, so nothing was changed. Try again later.',
        );
        expect(f.settings().share).toEqual(record({ audience: 'team' }));
        // A public link retry.
        const g = share({ stored: record() });
        g.reads.push(row());
        g.client.publishPublic.mockImplementationOnce((id, reviewed, sentAs) =>
          botShareClient.publishPublic(id, reviewed, sentAs),
        );
        const retried = refusal(
          await g.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            retryPublicLink: true,
            expectedSharedBotId: SHARED_ID,
            expectedContentHash: 'h1',
            expectedUpdatedAt: T1,
            expectedPublicShareId: null,
          }),
        );
        expect(accepted).toEqual([]);
        expect(retried.message).toBe(
          'Shared, but the cloud can’t publish its public link yet. Try again later.',
        );
        expect(retried.savedShare?.link).toBeNull();
        expect(g.settings().share).toEqual(record());
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('refuses a Publish update when the audience changed elsewhere', async () => {
      const f = share({ stored: record({ audience: 'team' }) });
      // The dialog showed the Team share at T1 ...
      f.reads.push(row({ shareScope: 'team' }));
      const preview = await f.preview();
      // ... then another window moved it to an organization (same content).
      f.reads.length = 0;
      f.reads.push(row({ shareScope: 'organization', updatedAt: T2 }));
      const response = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'team',
          teamId: '22222222-2222-4222-8222-222222222222',
          include: { plugins: true, routines: false },
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
          previewContentHash: preview,
        }),
      );
      expect(response.reason).toBe('changed_elsewhere');
      expect(f.writes).toEqual([]);
      expect(f.settings().share).toEqual(record({ audience: 'team' }));
    });

    it('refuses a share from a dialog that saw no share when one was recorded since', async () => {
      // Another window shared the Bot with a team after this dialog's
      // preview, which had no cloud copy to send back.
      const f = share({ stored: record({ audience: 'team' }) });
      f.reads.push(row({ shareScope: 'team' }));
      const preview = await f.preview();
      const response = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'public',
          include: { plugins: true, routines: false },
          previewContentHash: preview,
        }),
      );
      expect(response.reason).toBe('changed_elsewhere');
      expect(f.writes).toEqual([]);
    });

    it('sends the reviewed revision with an update, and the cloud compare refuses an audience moved elsewhere after the reread', async () => {
      const f = share({ stored: record() });
      f.reads.push(row());
      const preview = await f.preview();
      // The reread still matches; then another window narrows the audience
      // (same content, a later revision) before this update reaches the
      // cloud, whose compare under the row lock refuses it.
      f.client.update.mockRejectedValueOnce(
        new CanopyCloudClientError(
          'http-error',
          'Bot has changed since it was loaded',
          409,
        ),
      );
      const response = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'team',
          teamId: '22222222-2222-4222-8222-222222222222',
          include: { plugins: true, routines: false },
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
          previewContentHash: preview,
        }),
      );
      expect(f.client.update).toHaveBeenCalledWith(
        SHARED_ID,
        expect.objectContaining({
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
        }),
        credential,
      );
      expect(response.reason).toBe('changed_elsewhere');
      expect(response.message).toBe('Changed elsewhere. Review again.');
      expect(f.writes).toEqual([]);
      // Rule U: the refused update left the record as it was.
      expect(f.settings().share).toEqual(record());
    });

    it('refuses a stale publish after Stop in another window: no share is created again', async () => {
      // This dialog reviewed the shared copy; another window then stopped
      // sharing, which cleared the record.
      const f = share({ stored: null });
      const preview = await f.preview();
      const response = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'public',
          include: { plugins: true, routines: false },
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
          previewContentHash: preview,
        }),
      );
      expect(response.reason).toBe('changed_elsewhere');
      expect(f.writes).toEqual([]);
      expect(f.client.create).not.toHaveBeenCalled();
      expect(f.settings().share).toBeNull();
    });
  });

  describe('rule U: only a confirmed state counts as done or gone', () => {
    it('keeps the record after a lost audience reply, so a later 404 never clears it', async () => {
      const f = share({ stored: record() });
      f.reads.push(row());
      const preview = await f.preview();
      // The move to a team commits in the cloud, but its reply is lost.
      f.client.update.mockRejectedValueOnce(
        new CanopyCloudClientError('network-error', 'socket hang up'),
      );
      const moved = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'team',
          teamId: '22222222-2222-4222-8222-222222222222',
          include: { plugins: true, routines: false },
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
          previewContentHash: preview,
        }),
      );
      expect(moved.reason).toBe('failed');
      expect(f.settings().share?.pendingAudience).toBe('team');
      // The publisher then leaves the team: Stop gets a 404.
      f.client.remove.mockRejectedValueOnce(notFound());
      const stopped = await f.handlers.stop(event, {
        botId: SHARE_BOT,
        expectedSharedBotId: SHARED_ID,
      });
      expect(stopReason(stopped)).toBe('unconfirmed');
      expect(f.settings().share?.sharedBotId).toBe(SHARED_ID);
    });

    it('never reports Stop as done when the share record can’t be read', async () => {
      for (const unreadable of [
        { status: 'unreadable' },
        { status: 'malformed_share' },
      ] as const) {
        const f = share({ stored: record() });
        f.setCleanupRead(unreadable);
        const stopped = await f.handlers.stop(event, {
          botId: SHARE_BOT,
          expectedSharedBotId: SHARED_ID,
        });
        expect(stopReason(stopped)).toBe('share_state_unreadable');
        expect(f.writes).toEqual([]);
        expect(f.settings().share).toEqual(record());
      }
      // The lenient reads show these as "not shared"; Stop's read doesn't.
      expect(parseBotShareForCleanup('{"version":1,')).toEqual({
        status: 'unreadable',
      });
      expect(
        parseBotShareForCleanup(JSON.stringify({ share: { audience: 'x' } })),
      ).toEqual({ status: 'malformed_share' });
      expect(
        parseBotShareForCleanup(
          JSON.stringify({ share: { ...record(), pendingAudience: 'x' } }),
        ),
      ).toEqual({ status: 'malformed_share' });
      expect(parseBotShareForCleanup(JSON.stringify({ version: 1 }))).toEqual({
        status: 'read',
        share: null,
      });
      // Forget this share is the person's deliberate way on: nothing is sent.
      const f = share({ stored: record() });
      f.setCleanupRead({ status: 'malformed_share' });
      expect(
        await f.handlers.stop(event, {
          botId: SHARE_BOT,
          expectedSharedBotId: null,
          forget: true,
        }),
      ).toEqual({ ok: true });
      expect(f.writes).toEqual([]);
      expect(f.settings().share).toBeNull();
    });

    it('refuses another account’s Stop as other_account; Forget clears only the record', async () => {
      const f = share({ stored: record({ accountId: 'u2' }) });
      const stopped = await f.handlers.stop(event, {
        botId: SHARE_BOT,
        expectedSharedBotId: SHARED_ID,
      });
      expect(stopReason(stopped)).toBe('other_account');
      expect(f.writes).toEqual([]);
      expect(f.settings().share?.accountId).toBe('u2');
      // Delete anyway: the record goes, the other account's share is untouched.
      expect(
        await f.handlers.stop(event, {
          botId: SHARE_BOT,
          expectedSharedBotId: SHARED_ID,
          forget: true,
        }),
      ).toEqual({ ok: true });
      expect(f.writes).toEqual([]);
      expect(f.settings().share).toBeNull();
    });

    it('reads another account’s share as other_account, not a load failure: its message, the record’s known link, no cloud read', async () => {
      const f = share({
        stored: record({ accountId: 'u2', externalId: 'ext-1' }),
      });
      const state = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(state.remote).toEqual({
        status: 'other_account',
        message:
          'This Bot was shared from another account. Log in to that account to change or stop its sharing.',
      });
      expect(state.share?.link).toBe(
        `https://cloud.test${botSharePath(SHARED_ID)}`,
      );
      expect(f.client.get).not.toHaveBeenCalled();
      expect(f.writes).toEqual([]);
      // Without a confirmed link, none is shown.
      const unlinked = share({ stored: record({ accountId: 'u2' }) });
      const read = await unlinked.handlers.getState(event, {
        botId: SHARE_BOT,
      });
      expect(read.remote.status).toBe('other_account');
      expect(read.share?.link).toBeNull();
    });

    it('reads a damaged publisher account as a malformed record: Stop refuses with no cloud call, and other saves keep it', async () => {
      for (const accountId of [42, '', 'x'.repeat(513)]) {
        const raw = JSON.stringify({
          version: 1,
          share: { ...record(), accountId },
        });
        const read = parseBotShareForCleanup(raw);
        expect(read).toEqual({ status: 'malformed_share' });
        const f = share({ stored: record() });
        f.setCleanupRead(read);
        const stopped = await f.handlers.stop(event, {
          botId: SHARE_BOT,
          expectedSharedBotId: SHARED_ID,
        });
        expect(stopReason(stopped)).toBe('share_state_unreadable');
        expect(f.client.remove).not.toHaveBeenCalled();
        expect(f.writes).toEqual([]);
        // A retention save copies the record through as stored.
        expect(
          JSON.parse(
            botSettingsForWrite(raw, { archiveRetentionDays: 30 }).text,
          ),
        ).toEqual(
          expect.objectContaining({ share: { ...record(), accountId } }),
        );
      }
      // A record from an earlier build, with no account, still reads.
      const legacy: Record<string, unknown> = { ...record() };
      delete legacy['accountId'];
      for (const stored of [legacy, { ...legacy, accountId: null }])
        expect(
          parseBotShareForCleanup(
            JSON.stringify({ version: 1, share: stored }),
          ),
        ).toEqual({ status: 'read', share: record({ accountId: null }) });
    });

    it('never reads an unreadable share record as not shared before a share', async () => {
      for (const unreadable of [
        { status: 'unreadable' },
        { status: 'malformed_share' },
      ] as const) {
        // The lenient settings read shows no share; the share read can't
        // tell, so nothing may be shared as if this were a first share.
        const f = share();
        const preview = await f.preview();
        f.setCleanupRead(unreadable);
        await expect(
          f.handlers.getState(event, { botId: SHARE_BOT }),
        ).rejects.toThrow('Couldn’t read whether this Bot is shared');
        const shared = refusal(
          await f.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            audience: 'public',
            include: { plugins: true, routines: false },
            previewContentHash: preview,
          }),
        );
        expect(shared.reason).toBe('share_state_unreadable');
        const retried = refusal(
          await f.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            retryPublicLink: true,
            expectedSharedBotId: SHARED_ID,
            expectedContentHash: 'h1',
            expectedUpdatedAt: T1,
            expectedPublicShareId: null,
          }),
        );
        expect(retried.reason).toBe('share_state_unreadable');
        expect(f.writes).toEqual([]);
        expect(f.settings().share).toBeNull();
      }
    });

    it('answers an unreadable settings file with share_state_unreadable, before any cloud call', async () => {
      const denied = (): Error =>
        Object.assign(new Error('permission denied'), { code: 'EACCES' });
      const publishFirst = (
        f: ShareHarness,
        preview: string,
      ): Promise<BotSharePublishResponse> =>
        f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'public',
          include: { plugins: true, routines: false },
          previewContentHash: preview,
        });
      const retryLink = (f: ShareHarness): Promise<BotSharePublishResponse> =>
        f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          retryPublicLink: true,
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
        });
      // The file can't be read at all: the share read reports it first.
      for (const stored of [null, record()]) {
        const f = share({ stored });
        const preview = await f.preview();
        // The preview's own cloud read is not part of the answer.
        f.client.get.mockClear();
        f.setCleanupRead({ status: 'unreadable' });
        f.failSettingsRead(denied(), 'every_read');
        expect(refusal(await publishFirst(f, preview)).reason).toBe(
          'share_state_unreadable',
        );
        expect(refusal(await retryLink(f)).reason).toBe(
          'share_state_unreadable',
        );
        expect(f.client.get).not.toHaveBeenCalled();
        expect(f.writes).toEqual([]);
        expect(f.settings().share).toEqual(stored);
      }
      // The share read passed, then the file fails while the shared copy is
      // built (or on the next settings read): the same refusal, nothing sent.
      for (const during of ['build', 'every_read'] as const) {
        const f = share();
        const preview = await f.preview();
        f.failSettingsRead(denied(), during);
        expect(refusal(await publishFirst(f, preview)).reason).toBe(
          'share_state_unreadable',
        );
        expect(f.client.get).not.toHaveBeenCalled();
        expect(f.writes).toEqual([]);
        expect(f.settings().share).toBeNull();
      }
    });

    it('answers a Bot folder the storage guard can’t read with share_state_unreadable, before any cloud call; its refusals stay refusals', async () => {
      for (const stored of [null, record()]) {
        const f = share({ stored });
        const preview = await f.preview();
        // The preview's own cloud read is not part of the answer.
        f.client.get.mockClear();
        f.useRealShareReader();
        storage.guardError = Object.assign(new Error('permission denied'), {
          code: 'EACCES',
        });
        try {
          const shared = refusal(
            await f.handlers.publish(event, {
              botId: SHARE_BOT,
              expectedAccountId: ACCOUNT_ID,
              audience: 'public',
              include: { plugins: true, routines: false },
              previewContentHash: preview,
            }),
          );
          expect(shared.reason).toBe('share_state_unreadable');
          expect(
            stopReason(
              await f.handlers.stop(event, {
                botId: SHARE_BOT,
                expectedSharedBotId: SHARED_ID,
              }),
            ),
          ).toBe('share_state_unreadable');
          // A lifecycle refusal is the guard's own answer, not "unreadable",
          // typed (rule N), never a thrown error.
          storage.guardError = new BotHomeUnavailableError('archived');
          expect(
            await f.handlers.stop(event, {
              botId: SHARE_BOT,
              expectedSharedBotId: SHARED_ID,
            }),
          ).toEqual({
            ok: false,
            reason: 'failed',
            message: 'This Bot is archived.',
          });
        } finally {
          storage.guardError = null;
        }
        expect(f.client.get).not.toHaveBeenCalled();
        expect(f.writes).toEqual([]);
        expect(f.settings().share).toEqual(stored);
      }
    });

    it('records a first public share before its link: when the save after the link fails, Stop still finds and removes it', async () => {
      const f = share();
      const preview = await f.preview();
      f.reads.push(row());
      // What a restart would read the moment the link goes out.
      let recordedAtPublish: BotShareRecord | null = null;
      f.client.publishPublic.mockImplementationOnce(() => {
        recordedAtPublish = f.settings().share;
        f.writes.push('publish');
        return Promise.resolve({ publicShare: link, revision: T3 });
      });
      // The pending create (rule Q) and the save before the link land; the
      // one after the link fails.
      f.failSave(3);
      const published = await f.handlers.publish(event, {
        botId: SHARE_BOT,
        expectedAccountId: ACCOUNT_ID,
        audience: 'public',
        include: { plugins: true, routines: false },
        previewContentHash: preview,
      });
      expect(recordedAtPublish).toEqual(
        record({ externalId: null, pendingAudience: 'public' }),
      );
      const response = refusal(published);
      expect(response.reason).toBe('failed');
      expect(response.savedShare?.sharedBotId).toBe(SHARED_ID);
      // The earlier record is kept, never removed with the share live.
      expect(f.settings().share).toEqual(
        record({ externalId: null, pendingAudience: 'public' }),
      );
      expect(f.writes).toEqual(['create', 'publish']);
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: SHARED_ID,
          }),
        ),
      ).toBe('ok');
      expect(f.writes).toEqual(['create', 'publish', 'remove']);
      expect(f.settings().share).toBeNull();
    });

    it('a first public share this computer can’t record is removed before any link exists', async () => {
      const f = share();
      const preview = await f.preview();
      f.reads.push(row());
      // The save after the create (the first is the pending create, rule Q).
      f.failSave(2);
      const response = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'public',
          include: { plugins: true, routines: false },
          previewContentHash: preview,
        }),
      );
      expect(response.message).toBe(
        'Couldn’t save the share on this computer, so it was undone. Try again.',
      );
      expect(f.writes).toEqual(['create', 'remove']);
      expect(f.client.publishPublic).not.toHaveBeenCalled();
      expect(f.settings().share).toBeNull();
    });

    it('returns the saved share when the copy saved but its public link was refused', async () => {
      const f = share();
      const preview = await f.preview();
      f.reads.push(row());
      f.client.publishPublic.mockRejectedValueOnce(
        new CanopyCloudClientError(
          'http-error',
          'Log in to share Bots.',
          403,
          undefined,
          undefined,
          true,
        ),
      );
      const response = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'public',
          include: { plugins: true, routines: false },
          previewContentHash: preview,
        }),
      );
      expect(response.reason).toBe('failed');
      expect(response.message).toBe('Log in to share Bots.');
      expect(response.savedShare).toEqual(
        expect.objectContaining({ sharedBotId: SHARED_ID, audience: 'public' }),
      );
      expect(f.settings().share?.sharedBotId).toBe(SHARED_ID);
    });
    it('a link retry whose cloud copy answers “not found” is unconfirmed, and nothing is published', async () => {
      const retry = (f: ShareHarness): Promise<BotSharePublishResponse> =>
        f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          retryPublicLink: true,
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
        });
      // The reread: the share isn't found, or this account lost access.
      const f = share({ stored: record() });
      f.reads.push(notFound());
      const reread = refusal(await retry(f));
      expect(reread.reason).toBe('unconfirmed');
      expect(reread.savedShare).toBeUndefined();
      expect(f.client.publishPublic).not.toHaveBeenCalled();
      expect(f.writes).toEqual([]);
      expect(f.settings().share).toEqual(record());
      // The reviewed route's own "not found" for the share: the same.
      const g = share({ stored: record() });
      g.reads.push(row());
      g.client.publishPublic.mockRejectedValueOnce(
        new CanopyCloudClientError(
          'http-error',
          'Bot not found',
          404,
          undefined,
          undefined,
          true,
        ),
      );
      expect(refusal(await retry(g)).reason).toBe('unconfirmed');
      expect(g.writes).toEqual([]);
      expect(g.settings().share).toEqual(record());
    });

    it('a 404 never confirms a share gone: Stop keeps the record, the read says unconfirmed', async () => {
      // A public share this account published, no change pending: another
      // device may have moved it to a team this account has since left.
      const f = share({ stored: record() });
      f.reads.push(notFound());
      const state = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(state.remote).toEqual({ status: 'unconfirmed' });
      f.client.remove.mockRejectedValueOnce(notFound());
      const stopped = await f.handlers.stop(event, {
        botId: SHARE_BOT,
        expectedSharedBotId: SHARED_ID,
      });
      expect(stopReason(stopped)).toBe('unconfirmed');
      expect(f.settings().share).toEqual(record());
      // Only the cloud's own delete confirms it.
      expect(
        await f.handlers.stop(event, {
          botId: SHARE_BOT,
          expectedSharedBotId: SHARED_ID,
        }),
      ).toEqual({
        ok: true,
      });
      expect(f.settings().share).toBeNull();
    });

    it('a cloud read with no public link returns no link; the cached one stands in only when the cloud can’t be read', async () => {
      const f = share({ stored: record({ externalId: 'ext-1' }) });
      f.reads.push(row({ publicShare: null }));
      const revoked = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(revoked.remote.status).toBe('ok');
      expect(revoked.share?.link).toBeNull();
      // The hosted link is the Bot's own path, whatever the public-share
      // row's ID (a revoke and republish gives the row a new one).
      f.reads.length = 0;
      f.reads.push(
        row({
          publicShare: { ...link, sharePath: botSharePath(SHARED_ID) },
        }),
      );
      const online = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(online.share?.link).toBe(
        `https://cloud.test${botSharePath(SHARED_ID)}`,
      );
      for (const failure of [
        new CanopyCloudClientError('http-error', 'Bad gateway', 502),
        notFound(),
      ]) {
        f.reads.length = 0;
        f.reads.push(failure);
        const offline = await f.handlers.getState(event, { botId: SHARE_BOT });
        expect(offline.remote.status).not.toBe('ok');
        expect(offline.share?.link).toBe(online.share?.link);
      }
    });

    it('a successful cloud read is the share’s state: an audience committed elsewhere shows the cloud’s audience and link, not the record’s', async () => {
      const f = share();
      const hash = await f.preview();
      // The record says Team: its update to an organization committed in
      // the cloud, but the reply was lost.
      f.setCleanupRead({
        status: 'read',
        share: record({ audience: 'team', pendingAudience: 'organization' }),
      });
      f.reads.push(
        row({ shareScope: 'organization', contentHash: hash, updatedAt: T2 }),
      );
      const moved = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(moved.share).toEqual({
        sharedBotId: SHARED_ID,
        audience: 'organization',
        publishedAt: T2,
        includePlugins: true,
        link: `https://cloud.test${botSharePath(SHARED_ID)}`,
      });
      // What the cloud holds is what this computer would send.
      expect(moved.changedSinceShared).toBe(false);
      // A private cloud row is the public audience, with the cloud's link.
      f.reads.length = 0;
      f.reads.push(
        row({
          contentHash: hash,
          updatedAt: T3,
          publicShare: { ...link, sharePath: '/s/bots/ext-2' },
        }),
      );
      const linked = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(linked.share).toEqual(
        expect.objectContaining({
          audience: 'public',
          publishedAt: T3,
          link: 'https://cloud.test/s/bots/ext-2',
        }),
      );
    });

    it('a refused update puts the pending audience back; an unknown outcome keeps it', async () => {
      const f = share({ stored: record() });
      f.reads.push(row());
      const preview = await f.preview();
      const moveToTeam = async (): Promise<BotSharePublishResponse> =>
        f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'team',
          teamId: '22222222-2222-4222-8222-222222222222',
          include: { plugins: true, routines: false },
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
          previewContentHash: preview,
        });
      f.client.update.mockRejectedValueOnce(
        new CanopyCloudClientError('http-error', 'No permission', 403),
      );
      expect(refusal(await moveToTeam()).reason).toBe('failed');
      expect(f.settings().share).toEqual(record());
      f.client.update.mockRejectedValueOnce(
        new CanopyCloudClientError('http-error', 'Bad gateway', 502),
      );
      expect(refusal(await moveToTeam()).reason).toBe('failed');
      expect(f.settings().share).toEqual(record({ pendingAudience: 'team' }));
    });

    it('the reviewed update’s own 404 for the share is unconfirmed: the pending audience goes back and nothing else is sent', async () => {
      // The reread succeeds; the publisher then loses access before the
      // reviewed update, which answers the cloud's own "not found".
      const f = share({ stored: record() });
      f.reads.push(row());
      const preview = await f.preview();
      f.client.update.mockRejectedValueOnce(
        new CanopyCloudClientError(
          'http-error',
          'Bot not found',
          404,
          undefined,
          undefined,
          true,
        ),
      );
      const moved = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          audience: 'team',
          teamId: '22222222-2222-4222-8222-222222222222',
          include: { plugins: true, routines: false },
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
          previewContentHash: preview,
        }),
      );
      expect(moved.reason).toBe('unconfirmed');
      expect(f.settings().share).toEqual(record());
      expect(f.client.update).toHaveBeenCalledTimes(1);
      expect(f.client.create).not.toHaveBeenCalled();
      expect(f.client.publishPublic).not.toHaveBeenCalled();
      expect(f.client.remove).not.toHaveBeenCalled();
      expect(f.writes).toEqual([]);
    });

    it('a retention or plugins save keeps a damaged share record as stored, and never writes over an unreadable file', () => {
      const damaged = { audience: 'everyone', sharedBotId: SHARED_ID };
      const raw = JSON.stringify({ version: 1, share: damaged });
      const defaults = normalizeBotSettings(undefined);
      for (const patch of [
        { archiveRetentionDays: 30 },
        { pluginSelections: defaults.definition.pluginSelections },
      ]) {
        const written: unknown = JSON.parse(
          botSettingsForWrite(raw, patch).text,
        );
        expect(written).toEqual(expect.objectContaining({ share: damaged }));
        // A well-formed record is kept too, and none appears from nowhere.
        expect(
          JSON.parse(
            botSettingsForWrite(JSON.stringify({ share: record() }), patch)
              .text,
          ),
        ).toEqual(expect.objectContaining({ share: record() }));
        expect(JSON.parse(botSettingsForWrite(null, patch).text)).toEqual(
          expect.objectContaining({ share: null }),
        );
        for (const unreadable of ['{"version":1,', '[]'])
          expect(() => botSettingsForWrite(unreadable, patch)).toThrow(
            BotSettingsUnreadableError,
          );
      }
      // Only an explicit share (Stop sharing, Forget this share) replaces it.
      expect(
        JSON.parse(botSettingsForWrite(raw, { share: null }).text),
      ).toEqual(expect.objectContaining({ share: null }));
    });
  });

  describe('rule N: every queued write re-checks what was reviewed, at the moment it writes', () => {
    const SHARED_B = '33333333-3333-4333-8333-333333333333';
    const TEAM = '22222222-2222-4222-8222-222222222222';
    const reviewedA = {
      expectedSharedBotId: SHARED_ID,
      expectedContentHash: 'h1',
      expectedUpdatedAt: T1,
      expectedPublicShareId: null,
    };

    it('a stale Stop, Forget, update or link retry for share A never touches share B made since: changed_elsewhere, and Stop still reaches B', async () => {
      const f = share({ stored: record({ audience: 'team' }) });
      // One window forgets A.
      expect(
        await f.handlers.stop(event, {
          botId: SHARE_BOT,
          expectedSharedBotId: SHARED_ID,
          forget: true,
        }),
      ).toEqual({ ok: true });
      expect(f.settings().share).toBeNull();
      // Another window reviews a fresh "no share" state and creates B.
      f.client.create.mockImplementationOnce(() => {
        f.writes.push('create');
        return Promise.resolve(
          row({ id: SHARED_B, shareScope: 'team', updatedAt: T2 }),
        );
      });
      const preview = await f.preview();
      const created = await f.handlers.publish(event, {
        botId: SHARE_BOT,
        expectedAccountId: ACCOUNT_ID,
        audience: 'team',
        teamId: TEAM,
        include: { plugins: true, routines: false },
        previewContentHash: preview,
      });
      expect(created.ok).toBe(true);
      const recordB = f.settings().share;
      expect(recordB?.sharedBotId).toBe(SHARED_B);
      f.client.get.mockClear();
      // Dialogs still showing A act late.
      for (const forget of [true, undefined]) {
        expect(
          stopReason(
            await f.handlers.stop(event, {
              botId: SHARE_BOT,
              expectedSharedBotId: SHARED_ID,
              ...(forget === true ? { forget } : {}),
            }),
          ),
        ).toBe('changed_elsewhere');
      }
      // A dialog that saw an unreadable record can't forget B either.
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: null,
            forget: true,
          }),
        ),
      ).toBe('changed_elsewhere');
      expect(
        refusal(
          await f.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            audience: 'public',
            include: { plugins: true, routines: false },
            ...reviewedA,
            previewContentHash: preview,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      expect(
        refusal(
          await f.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            retryPublicLink: true,
            ...reviewedA,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      // Nothing was read, sent or written for A.
      expect(f.client.get).not.toHaveBeenCalled();
      expect(f.writes).toEqual(['create']);
      expect(f.settings().share).toEqual(recordB);
      // Stop for B, as reviewed, still reaches B in the cloud.
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: SHARED_B,
          }),
        ),
      ).toBe('ok');
      expect(f.client.remove).toHaveBeenCalledWith(SHARED_B, credential);
      expect(f.writes).toEqual(['create', 'remove']);
      expect(f.settings().share).toBeNull();
    });

    it('Bots turned off during the link retry’s reread: experiment_off, and no public link is sent', async () => {
      const f = share({ stored: record() });
      f.client.get.mockImplementationOnce(() => {
        f.setEnabled(false);
        return Promise.resolve(row());
      });
      const response = refusal(
        await f.handlers.publish(event, {
          botId: SHARE_BOT,
          expectedAccountId: ACCOUNT_ID,
          retryPublicLink: true,
          ...reviewedA,
        }),
      );
      expect(response.reason).toBe('experiment_off');
      expect(f.client.get).toHaveBeenCalledTimes(1);
      expect(f.client.publishPublic).not.toHaveBeenCalled();
      expect(f.writes).toEqual([]);
      expect(f.settings().share).toEqual(record());
    });

    it('Bots turned off mid-operation stops every other write before it is sent: create, update, Stop and a queued Forget', async () => {
      // Share: turned off while the copy is built.
      const c = share();
      const preview = await c.preview();
      c.during('build', () => c.setEnabled(false));
      expect(
        refusal(
          await c.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            audience: 'team',
            teamId: TEAM,
            include: { plugins: true, routines: false },
            previewContentHash: preview,
          }),
        ).reason,
      ).toBe('experiment_off');
      expect(c.client.create).not.toHaveBeenCalled();
      expect(c.settings().share).toBeNull();
      // Update: turned off during the reread of the reviewed copy.
      const u = share({ stored: record() });
      const updatePreview = await u.preview();
      u.client.get.mockImplementationOnce(() => {
        u.setEnabled(false);
        return Promise.resolve(row());
      });
      expect(
        refusal(
          await u.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            audience: 'team',
            teamId: TEAM,
            include: { plugins: true, routines: false },
            ...reviewedA,
            previewContentHash: updatePreview,
          }),
        ).reason,
      ).toBe('experiment_off');
      expect(u.client.update).not.toHaveBeenCalled();
      // Not even marked pending.
      expect(u.settings().share).toEqual(record());
      // Stop: turned off while the credential is read.
      const s = share({ stored: record() });
      s.during('credential', () => s.setEnabled(false));
      expect(
        stopReason(
          await s.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: SHARED_ID,
          }),
        ),
      ).toBe('experiment_off');
      expect(s.client.remove).not.toHaveBeenCalled();
      expect(s.settings().share).toEqual(record());
      // Forget: queued behind a link retry, and turned off before it runs.
      const q = share({ stored: record() });
      let release: (detail: SharedBotDetail) => void = () => undefined;
      q.client.get.mockImplementationOnce(
        () =>
          new Promise<SharedBotDetail>((resolve) => {
            release = resolve;
          }),
      );
      const retry = q.handlers.publish(event, {
        botId: SHARE_BOT,
        expectedAccountId: ACCOUNT_ID,
        retryPublicLink: true,
        ...reviewedA,
      });
      const forget = q.handlers.stop(event, {
        botId: SHARE_BOT,
        expectedSharedBotId: SHARED_ID,
        forget: true,
      });
      // Both passed the gate before they were queued.
      await new Promise((resolve) => setImmediate(resolve));
      q.setEnabled(false);
      release(row());
      expect(refusal(await retry).reason).toBe('experiment_off');
      expect(stopReason(await forget)).toBe('experiment_off');
      expect(q.client.publishPublic).not.toHaveBeenCalled();
      expect(q.writes).toEqual([]);
      expect(q.settings().share).toEqual(record());
    });

    it('a stale Delete anyway after the record was replaced forgets nothing: changed_elsewhere, and the new share stays recorded', async () => {
      const f = share({ stored: record({ audience: 'team' }) });
      // Stop of A gets a 404: the confirm offers Forget for A.
      f.client.remove.mockRejectedValueOnce(notFound());
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: SHARED_ID,
          }),
        ),
      ).toBe('unconfirmed');
      // While the offer is open, A is cleared and the Bot shared again as B.
      f.replaceRecord(record({ sharedBotId: SHARED_B, audience: 'public' }));
      // Delete anyway names A.
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: SHARED_ID,
            forget: true,
          }),
        ),
      ).toBe('changed_elsewhere');
      expect(f.settings().share?.sharedBotId).toBe(SHARED_B);
      expect(f.writes).toEqual([]);
    });

    it('rule N (c): a share reviewed under one account is never written under another: changed_elsewhere, and nothing is sent', async () => {
      const other: CanopyCloudCredentialContext = {
        ...credential,
        apiKey: 'key-u2',
        account: {
          id: 'u2',
          name: 'Bo',
          email: 'bo@example.test',
          role: 'ADMIN',
        },
      };
      // Reviewed under u1, confirmed after switching to u2.
      const f = share();
      const preview = await f.preview();
      f.signIn(other);
      expect(
        refusal(
          await f.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            audience: 'public',
            include: { plugins: true, routines: false },
            previewContentHash: preview,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      // Switched while the copy is built: the create is never sent.
      const b = share();
      const buildPreview = await b.preview();
      b.during('build', () => b.signIn(other));
      expect(
        refusal(
          await b.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            audience: 'public',
            include: { plugins: true, routines: false },
            previewContentHash: buildPreview,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      // Signed out during the reread before a link retry: no link.
      const r = share({ stored: record() });
      r.client.get.mockImplementationOnce(() => {
        r.signIn(null);
        return Promise.resolve(row());
      });
      expect(
        refusal(
          await r.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            retryPublicLink: true,
            ...reviewedA,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      for (const h of [f, b, r]) {
        expect(h.writes).toEqual([]);
        expect(h.client.create).not.toHaveBeenCalled();
        expect(h.client.publishPublic).not.toHaveBeenCalled();
      }
      expect(f.settings().share).toBeNull();
      expect(b.settings().share).toBeNull();
      expect(r.settings().share).toEqual(record());
    });

    it('rule N′: the account switches while the last settings read is awaited: changed_elsewhere, and no create, update or link is sent', async () => {
      const other: CanopyCloudCredentialContext = {
        ...credential,
        apiKey: 'key-u2',
        account: {
          id: 'u2',
          name: 'Bo',
          email: 'bo@example.test',
          role: 'ADMIN',
        },
      };
      // A first share: the switch lands during the settings read of the
      // check made after the pending create is saved, immediately before
      // the create.
      const c = share();
      const preview = await c.preview();
      c.during('save', () => c.during('settings', () => c.signIn(other)));
      expect(
        refusal(
          await c.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            audience: 'public',
            include: { plugins: true, routines: false },
            previewContentHash: preview,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      // An update: the switch lands during the settings read after the
      // reread.
      const u = share({ stored: record() });
      const updatePreview = await u.preview();
      u.client.get.mockImplementationOnce(() => {
        u.during('settings', () => u.signIn(other));
        return Promise.resolve(row());
      });
      expect(
        refusal(
          await u.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            audience: 'public',
            include: { plugins: true, routines: false },
            ...reviewedA,
            previewContentHash: updatePreview,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      // A link retry: the same, before the link is published.
      const l = share({ stored: record() });
      l.client.get.mockImplementationOnce(() => {
        l.during('settings', () => l.signIn(other));
        return Promise.resolve(row());
      });
      expect(
        refusal(
          await l.handlers.publish(event, {
            botId: SHARE_BOT,
            expectedAccountId: ACCOUNT_ID,
            retryPublicLink: true,
            ...reviewedA,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      for (const h of [c, u, l]) {
        expect(h.writes).toEqual([]);
        expect(h.client.create).not.toHaveBeenCalled();
        expect(h.client.update).not.toHaveBeenCalled();
        expect(h.client.publishPublic).not.toHaveBeenCalled();
      }
      // Nothing was sent, so nothing is recorded or left pending.
      expect(c.settings().share).toBeNull();
      expect(u.settings().share).toEqual(record());
      expect(l.settings().share).toEqual(record());
    });

    it('rule N (a′): a Bot whose preview fails (instructions over the shared-format limit) still names its share from the record; Stop with that id removes it, so Delete goes on', async () => {
      const f = share({ stored: record({ audience: 'team' }) });
      f.oversize();
      await expect(f.preview()).rejects.toThrow();
      // The record-only read (the window's api.bots.shareGetRecord, on the
      // get-state channel) builds nothing and asks no cloud.
      expect(
        await f.handlers.getRecord(event, {
          botId: SHARE_BOT,
          recordOnly: true,
        }),
      ).toEqual({ sharedBotId: SHARED_ID });
      expect(f.client.get).not.toHaveBeenCalled();
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: SHARED_ID,
          }),
        ),
      ).toBe('ok');
      expect(f.writes).toEqual(['remove']);
      expect(f.settings().share).toBeNull();
      // An unreadable record is a refusal, never "not shared": the gate
      // offers Delete anyway.
      f.setCleanupRead({ status: 'unreadable' });
      await expect(
        f.handlers.getRecord(event, { botId: SHARE_BOT, recordOnly: true }),
      ).rejects.toThrow();
    });

    it('rule N (a″): a share published after Archive’s opening read is stopped at Confirm, which reads the record again', async () => {
      const f = share();
      const read = (): Promise<{ sharedBotId: string | null }> =>
        f.handlers.getRecord(event, { botId: SHARE_BOT, recordOnly: true });
      // The confirm opens: not shared.
      expect(await read()).toEqual({ sharedBotId: null });
      // Another window shares the Bot before Confirm.
      const preview = await f.preview();
      expect(
        (
          await f.handlers.publish(event, {
            botId: SHARE_BOT,
            audience: 'team',
            teamId: TEAM,
            include: { plugins: false, routines: false },
            expectedAccountId: ACCOUNT_ID,
            previewContentHash: preview,
          })
        ).ok,
      ).toBe(true);
      // Confirm (ticked by default) reads the record again and stops it.
      const atConfirm = await read();
      expect(atConfirm.sharedBotId).not.toBeNull();
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: atConfirm.sharedBotId,
          }),
        ),
      ).toBe('ok');
      expect(f.writes).toEqual(['create', 'remove']);
      expect(f.settings().share).toBeNull();
    });

    describe('the record of a cloud write that landed is saved even when Bots were turned off meanwhile (production settings writer and Labs gate)', () => {
      let root: string;
      let previousDataDir: string | undefined;
      beforeAll(() => {
        previousDataDir = process.env.CANOPY_DATA_DIR;
        root = mkdtempSync(join(tmpdir(), 'can-9525-rule-n-'));
        process.env.CANOPY_DATA_DIR = root;
        resetResolvedCanopyDataDirForTests();
      });
      afterEach(() => {
        gate.enabled = true;
      });
      afterAll(() => {
        if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
        else process.env.CANOPY_DATA_DIR = previousDataDir;
        resetResolvedCanopyDataDirForTests();
        rmSync(root, { recursive: true, force: true });
      });

      /** A custom Bot in the real registry, its settings on disk. */
      async function realBot(name: string): Promise<BotId> {
        gate.enabled = true;
        const store = getBotRegistryStore();
        await store.load();
        return (
          await store.create({
            name,
            description: null,
            glyph: { kind: 'default' },
            pins: [],
            showInSidebar: true,
            pinnedToTop: false,
          })
        ).botId;
      }

      it('Stop: Bots turned off while the delete is in flight; the delete lands, the record is cleared, and a retried Stop after Bots come back finds no share', async () => {
        const botId = await realBot('Stop helper');
        await updateBotSettings(botId, { share: record() });
        const f = share({ realBot: botId });
        f.client.remove.mockImplementationOnce((): Promise<void> => {
          f.writes.push('remove');
          f.setEnabled(false);
          return Promise.resolve();
        });
        expect(
          stopReason(
            await f.handlers.stop(event, {
              botId,
              expectedSharedBotId: SHARED_ID,
            }),
          ),
        ).toBe('ok');
        expect(f.writes).toEqual(['remove']);
        // The gate still holds every forward settings write.
        await expect(
          updateBotSettings(botId, { share: null }),
        ).rejects.toBeInstanceOf(BotHomeUnavailableError);
        f.setEnabled(true);
        expect(await readBotShareForCleanup(botId)).toEqual({
          status: 'read',
          share: null,
        });
        expect(
          stopReason(
            await f.handlers.stop(event, {
              botId,
              expectedSharedBotId: SHARED_ID,
            }),
          ),
        ).toBe('ok');
        const state = await f.handlers.getState(event, { botId });
        expect(state.share).toBeNull();
        expect(state.remote).toEqual({ status: 'none' });
        expect(f.client.remove).toHaveBeenCalledTimes(1);
        expect(f.client.get).not.toHaveBeenCalled();
      });

      describe('rule Q′: a deleted Bot’s pending create is only fenced', () => {
        for (const forget of [false, true]) {
          it(`${forget ? 'Forget' : 'Stop'}: no create is sent, the key is fenced, and no share stays live`, async () => {
            const botId = await realBot(
              forget ? 'Fenced forget helper' : 'Fenced stop helper',
            );
            const f = share({ realBot: botId });
            const cloud = keyedCloud(f, ['lost']);
            const preview = (await f.handlers.getState(event, { botId }))
              .currentContentHash;
            refusal(
              await f.handlers.publish(event, {
                ...TEAM_SHARE,
                botId,
                previewContentHash: preview,
              }),
            );
            const id = sharedBotIdForCreateKey('u1', cloud.keys[0] ?? '', sha1);
            expect(cloud.live.has(id)).toBe(true);
            const store = getBotRegistryStore();
            const live = store.snapshot().find((bot) => bot.botId === botId);
            await store.delete(botId, live?.revision ?? 0);
            // The share read refuses a deleted Bot before any resend.
            await expect(
              f.handlers.getState(event, { botId }),
            ).rejects.toThrow();
            expect(
              stopReason(
                await f.handlers.stop(event, {
                  botId,
                  expectedSharedBotId: id,
                  ...(forget ? { forget: true as const } : {}),
                }),
              ),
            ).toBe('ok');
            expect(f.writes).toEqual(['create', 'fence']);
            expect(f.client.create).toHaveBeenCalledTimes(1);
            expect(cloud.live.size).toBe(0);
          });
        }
      });

      it('Share: Bots turned off while the create is in flight; the new share is recorded, not undone', async () => {
        const botId = await realBot('Share helper');
        const f = share({ realBot: botId });
        const preview = (await f.handlers.getState(event, { botId }))
          .currentContentHash;
        f.client.create.mockImplementationOnce((): Promise<SharedBotDetail> => {
          f.writes.push('create');
          f.setEnabled(false);
          return Promise.resolve(row());
        });
        const response = await f.handlers.publish(event, {
          botId,
          expectedAccountId: ACCOUNT_ID,
          audience: 'team',
          teamId: TEAM,
          include: { plugins: true, routines: false },
          previewContentHash: preview,
        });
        expect(response.ok).toBe(true);
        expect(f.writes).toEqual(['create']);
        f.setEnabled(true);
        const stored = await readBotShareForCleanup(botId);
        expect(
          stored.status === 'read' ? stored.share?.sharedBotId : null,
        ).toBe(SHARED_ID);
      });

      it('rule Z: an Archive that starts during the account lookup before a create, update or link: refused, and nothing is sent', async () => {
        const archive = (botId: BotId) => async (): Promise<void> => {
          await getBotRegistryStore().setArchiveState(
            botId,
            'active',
            'archiving',
          );
        };
        const archived = {
          reason: 'failed',
          message: 'This Bot is archived.',
        };
        // A first share: during the lookup in the check made after the
        // pending create is saved, immediately before the create.
        const createBot = await realBot('Rule Z create');
        const c = share({ realBot: createBot });
        const createPreview = (
          await c.handlers.getState(event, { botId: createBot })
        ).currentContentHash;
        c.during('save', () => c.during('credential', archive(createBot)));
        expect(
          refusal(
            await c.handlers.publish(event, {
              botId: createBot,
              expectedAccountId: ACCOUNT_ID,
              audience: 'team',
              teamId: TEAM,
              include: { plugins: true, routines: false },
              previewContentHash: createPreview,
            }),
          ),
        ).toMatchObject(archived);
        // An update: during the lookup after the cloud reread.
        const updateBot = await realBot('Rule Z update');
        await updateBotSettings(updateBot, {
          share: record({ audience: 'team' }),
        });
        const u = share({ realBot: updateBot });
        const updatePreview = (
          await u.handlers.getState(event, { botId: updateBot })
        ).currentContentHash;
        u.client.get.mockImplementationOnce(() => {
          u.during('credential', archive(updateBot));
          return Promise.resolve(row({ shareScope: 'team' }));
        });
        expect(
          refusal(
            await u.handlers.publish(event, {
              botId: updateBot,
              expectedAccountId: ACCOUNT_ID,
              audience: 'team',
              teamId: TEAM,
              include: { plugins: true, routines: false },
              ...reviewedA,
              previewContentHash: updatePreview,
            }),
          ),
        ).toMatchObject(archived);
        // A link retry: during the lookup before the link is published.
        const linkBot = await realBot('Rule Z link');
        await updateBotSettings(linkBot, { share: record() });
        const l = share({ realBot: linkBot });
        l.client.get.mockImplementationOnce(() => {
          l.during('credential', archive(linkBot));
          return Promise.resolve(row());
        });
        expect(
          refusal(
            await l.handlers.publish(event, {
              botId: linkBot,
              expectedAccountId: ACCOUNT_ID,
              retryPublicLink: true,
              ...reviewedA,
            }),
          ),
        ).toMatchObject(archived);
        for (const h of [c, u, l]) {
          expect(h.writes).toEqual([]);
          expect(h.client.create).not.toHaveBeenCalled();
          expect(h.client.update).not.toHaveBeenCalled();
          expect(h.client.publishPublic).not.toHaveBeenCalled();
        }
        // Nothing was sent: no share recorded, and the others unchanged.
        expect(await readBotShareForCleanup(createBot)).toEqual({
          status: 'read',
          share: null,
        });
        expect(await readBotShareForCleanup(updateBot)).toEqual({
          status: 'read',
          share: record({ audience: 'team' }),
        });
        expect(await readBotShareForCleanup(linkBot)).toEqual({
          status: 'read',
          share: record(),
        });
      });

      describe('rule N matrix: every forward write, at each of its admission points, under each refusal (production settings reader and availability guard)', () => {
        type Refusal = 'identity' | 'labs_off' | 'archived';
        type Outcome = 'refused' | 'allowed';
        /** The record a row leaves: as it started, the other share, the share created, or none. */
        type Left = 'initial' | 'other' | 'created' | 'none';
        const OTHER = '44444444-4444-4444-8444-444444444444';
        const reviewedA = {
          expectedSharedBotId: SHARED_ID,
          expectedContentHash: 'h1',
          expectedUpdatedAt: T1,
          expectedPublicShareId: null,
          // Rule N (c): the account the dialog reviewed under.
          expectedAccountId: ACCOUNT_ID,
        };
        const refusedAs: Record<
          Refusal,
          { readonly reason: string; readonly message: string }
        > = {
          identity: {
            reason: 'changed_elsewhere',
            message: 'Changed elsewhere. Review again.',
          },
          labs_off: {
            reason: 'experiment_off',
            message: 'Bots are turned off in Labs.',
          },
          archived: { reason: 'failed', message: 'This Bot is archived.' },
        };
        interface MatrixRow {
          readonly op: string;
          readonly point: string;
          readonly start: 'none' | 'team' | 'public' | 'malformed';
          /** Arranges for `fire` to run at the point, then runs the op. */
          readonly act: (
            f: ShareHarness,
            botId: BotId,
            fire: () => Promise<void>,
          ) => Promise<BotSharePublishResponse | BotShareStopResponse>;
          /** Cloud writes sent before the point. */
          readonly sentBefore: readonly string[];
          /** A pending mark was written before the point. */
          readonly pendingMark: boolean;
          /** A share landed before the point (`savedShare` is its record). */
          readonly landed: boolean;
          /** An archived Bot passes (Stop and Forget): the op's own success. */
          readonly archived: Outcome;
          readonly allowedWrites?: readonly string[];
          readonly left: Record<Refusal, Left>;
        }
        const team = {
          audience: 'team' as const,
          teamId: TEAM,
          include: { plugins: true, routines: false },
          expectedAccountId: ACCOUNT_ID,
        };
        const rows: readonly MatrixRow[] = [
          {
            op: 'Share (create)',
            point: 'before the create, after the build',
            start: 'none',
            act: async (f, botId, fire) => {
              const previewContentHash = await previewOf(f, botId);
              f.during('build', fire);
              return f.handlers.publish(event, {
                botId,
                ...team,
                previewContentHash,
              });
            },
            sentBefore: [],
            pendingMark: false,
            landed: false,
            archived: 'refused',
            left: { identity: 'other', labs_off: 'none', archived: 'none' },
          },
          {
            op: 'Update',
            point: 'before the pending mark, after the cloud reread',
            start: 'team',
            act: async (f, botId, fire) => {
              const previewContentHash = await previewOf(f, botId);
              f.client.get.mockImplementationOnce(async () => {
                await fire();
                return row({ shareScope: 'team' });
              });
              return f.handlers.publish(event, {
                botId,
                ...team,
                ...reviewedA,
                previewContentHash,
              });
            },
            sentBefore: [],
            pendingMark: false,
            landed: false,
            archived: 'refused',
            left: {
              identity: 'other',
              labs_off: 'initial',
              archived: 'initial',
            },
          },
          {
            op: 'Update',
            point: 'before the PUT, after the pending mark',
            start: 'team',
            act: async (f, botId, fire) => {
              const previewContentHash = await previewOf(f, botId);
              f.reads.push(row({ shareScope: 'team' }));
              f.during('save', fire);
              return f.handlers.publish(event, {
                botId,
                ...team,
                ...reviewedA,
                previewContentHash,
              });
            },
            sentBefore: [],
            pendingMark: true,
            landed: false,
            archived: 'refused',
            // Another share's record is not this mark to put back.
            left: {
              identity: 'other',
              labs_off: 'initial',
              archived: 'initial',
            },
          },
          {
            op: 'Public link after a first public share',
            point: 'before the link publish, after its reread',
            start: 'none',
            act: async (f, botId, fire) => {
              const previewContentHash = await previewOf(f, botId);
              f.client.get.mockImplementationOnce(async () => {
                await fire();
                return row();
              });
              return f.handlers.publish(event, {
                botId,
                audience: 'public',
                include: { plugins: true, routines: false },
                expectedAccountId: ACCOUNT_ID,
                previewContentHash,
              });
            },
            sentBefore: ['create'],
            pendingMark: false,
            landed: true,
            archived: 'refused',
            // The record of the create that landed is always saved.
            left: {
              identity: 'created',
              labs_off: 'created',
              archived: 'created',
            },
          },
          {
            op: 'Link retry',
            point: 'before the link publish, after its reread',
            start: 'public',
            act: (f, botId, fire) => {
              f.client.get.mockImplementationOnce(async () => {
                await fire();
                return row();
              });
              return f.handlers.publish(event, {
                botId,
                retryPublicLink: true,
                ...reviewedA,
              });
            },
            sentBefore: [],
            pendingMark: false,
            landed: false,
            archived: 'refused',
            left: {
              identity: 'other',
              labs_off: 'initial',
              archived: 'initial',
            },
          },
          {
            op: 'Stop',
            point: 'before the DELETE, after the credential read',
            start: 'public',
            act: (f, botId, fire) => {
              f.during('credential', fire);
              return f.handlers.stop(event, {
                botId,
                expectedSharedBotId: SHARED_ID,
              });
            },
            sentBefore: [],
            pendingMark: false,
            landed: false,
            archived: 'allowed',
            allowedWrites: ['remove'],
            left: { identity: 'other', labs_off: 'initial', archived: 'none' },
          },
          {
            op: 'Forget',
            point: 'before the record clear, while queued',
            start: 'public',
            act: (f, botId, fire) => queuedForget(f, botId, fire, SHARED_ID),
            sentBefore: [],
            pendingMark: false,
            landed: false,
            archived: 'allowed',
            allowedWrites: [],
            left: { identity: 'other', labs_off: 'initial', archived: 'none' },
          },
          {
            op: 'Forget (malformed record)',
            point: 'before the record drop, while queued',
            start: 'malformed',
            act: (f, botId, fire) => queuedForget(f, botId, fire, null),
            sentBefore: [],
            pendingMark: false,
            landed: false,
            archived: 'allowed',
            allowedWrites: [],
            left: { identity: 'other', labs_off: 'initial', archived: 'none' },
          },
        ];

        /**
         * Forget, queued behind a link retry that holds the per-Bot queue
         * (its credential read is pending); `fire` runs while it waits. The
         * retry is refused or fails on its own and sends nothing.
         */
        async function queuedForget(
          f: ShareHarness,
          botId: BotId,
          fire: () => Promise<void>,
          expectedSharedBotId: string | null,
        ): Promise<BotShareStopResponse> {
          let release: () => void = () => undefined;
          const waiting = new Promise<void>((resolve) => {
            release = resolve;
          });
          f.during('credential', () => waiting);
          const held = f.handlers.publish(event, {
            botId,
            retryPublicLink: true,
            ...reviewedA,
          });
          const forget = f.handlers.stop(event, {
            botId,
            expectedSharedBotId,
            forget: true,
          });
          // Both passed the gate before they were queued.
          await new Promise((resolve) => setImmediate(resolve));
          await fire();
          release();
          await held;
          return forget;
        }

        async function previewOf(
          f: ShareHarness,
          botId: BotId,
        ): Promise<string> {
          return (await f.handlers.getState(event, { botId }))
            .currentContentHash;
        }

        async function refuse(
          f: ShareHarness,
          botId: BotId,
          kind: Refusal,
        ): Promise<void> {
          if (kind === 'labs_off') f.setEnabled(false);
          else if (kind === 'archived')
            await getBotRegistryStore().setArchiveState(
              botId,
              'active',
              'archiving',
            );
          else
            await recordBotShare(botId, record({ sharedBotId: OTHER }), {
              allowArchived: true,
            });
        }

        let botCount = 0;
        for (const r of rows)
          for (const kind of ['identity', 'labs_off', 'archived'] as const) {
            const outcome: Outcome =
              kind === 'archived' ? r.archived : 'refused';
            it(`${r.op}, ${r.point}: ${kind} → ${outcome === 'refused' ? refusedAs[kind].reason : 'ok'}`, async () => {
              botCount += 1;
              const botId = await realBot(`Matrix ${botCount}`);
              const initial =
                r.start === 'team'
                  ? record({ audience: 'team' })
                  : r.start === 'public'
                    ? record()
                    : null;
              if (initial !== null)
                await updateBotSettings(botId, { share: initial });
              if (r.start === 'malformed') {
                await updateBotSettings(botId, { share: null });
                writeFileSync(
                  getCustomBotSettingsFilePath(botId),
                  JSON.stringify({ share: { sharedBotId: 42 } }),
                );
              }
              const f = share({ realBot: botId });
              const response = await r.act(f, botId, () =>
                refuse(f, botId, kind),
              );
              f.setEnabled(true);
              const after = await readBotShareForCleanup(botId);
              if (outcome === 'allowed') {
                expect(response).toEqual({ ok: true });
                expect(f.writes).toEqual(r.allowedWrites);
              } else {
                // The typed refusal, never a thrown error.
                expect(response).toMatchObject({
                  ok: false,
                  ...refusedAs[kind],
                });
                // Nothing is sent after the refusal.
                expect(f.writes).toEqual(r.sentBefore);
                expect(f.client.publishPublic).not.toHaveBeenCalled();
                expect(f.client.update).not.toHaveBeenCalled();
                expect(f.client.remove).not.toHaveBeenCalled();
                // The share that landed comes back as the partial result.
                expect(
                  'savedShare' in response
                    ? response.savedShare?.sharedBotId
                    : undefined,
                ).toBe(r.landed ? SHARED_ID : undefined);
              }
              const left = r.left[kind];
              if (left === 'initial' && r.start === 'malformed')
                expect(after).toEqual({ status: 'malformed_share' });
              else if (left === 'initial')
                // A pending mark written before the point is put back.
                expect(after).toEqual({ status: 'read', share: initial });
              else if (left === 'other')
                expect(
                  after.status === 'read' ? after.share?.sharedBotId : null,
                ).toBe(OTHER);
              else if (left === 'created')
                expect(after).toMatchObject({
                  status: 'read',
                  share: { sharedBotId: SHARED_ID, pendingAudience: null },
                });
              else expect(after).toEqual({ status: 'read', share: null });
              if (r.pendingMark && left === 'initial')
                expect(
                  after.status === 'read' ? after.share?.pendingAudience : '',
                ).toBeNull();
            });
          }
      });
    });
  });

  describe('rule Q′: a create key is claimed once, and Stop never creates (CAN-9589)', () => {
    const lostCreate = async (
      f: ShareHarness,
      cloud: { readonly keys: string[] },
    ): Promise<string> => {
      const preview = await f.preview();
      const response = refusal(
        await f.handlers.publish(event, {
          ...TEAM_SHARE,
          previewContentHash: preview,
        }),
      );
      const key = cloud.keys[0] ?? '';
      const id = sharedBotIdForCreateKey('u1', key, sha1);
      // The share may be live: its pending record is the share the dialog
      // shows, so Stop sharing has something to reach.
      expect(response).toMatchObject({
        reason: 'failed',
        savedShare: { sharedBotId: id, audience: 'team' },
      });
      expect(f.settings().share).toMatchObject({
        sharedBotId: id,
        pendingAudience: 'team',
        pendingCreate: { key, body: { shareScope: 'team', teamId: 'team-1' } },
      });
      return id;
    };

    it('the create reply is lost, then Stop: no create is sent, one fence; Stop succeeds and no share stays live', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['lost']);
      const id = await lostCreate(f, cloud);
      expect(cloud.live.has(id)).toBe(true);
      f.writes.length = 0;
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: id,
          }),
        ),
      ).toBe('ok');
      expect(f.writes).toEqual(['fence']);
      expect(f.client.fence).toHaveBeenCalledWith(cloud.keys[0], credential);
      expect(f.client.create).toHaveBeenCalledTimes(1);
      expect(cloud.live.size).toBe(0);
      expect(f.settings().share).toBeNull();
    });

    it('the original create is held back past Stop: when it lands it makes nothing, and no share stays live', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['delayed']);
      const id = await lostCreate(f, cloud);
      expect(cloud.live.size).toBe(0);
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: id,
          }),
        ),
      ).toBe('ok');
      expect(f.writes).toEqual(['create', 'fence']);
      const late = await cloud.deliverDelayed();
      expect(late).toMatchObject({
        status: 409,
        serverCode: SHARED_BOT_CREATE_STOPPED_CODE,
      });
      expect(cloud.live.size).toBe(0);
      expect(f.settings().share).toBeNull();
    });

    it('a stale Stop or Forget (another share reviewed) with a pending create: changed_elsewhere, and nothing is sent', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['lost']);
      await lostCreate(f, cloud);
      const pending = f.settings().share;
      f.writes.length = 0;
      for (const forget of [false, true]) {
        expect(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: SHARED_ID,
            ...(forget ? { forget: true as const } : {}),
          }),
        ).toEqual({
          ok: false,
          reason: 'changed_elsewhere',
          message: 'Changed elsewhere. Review again.',
        });
      }
      // The link retry of another share doesn't resend it either.
      expect(
        refusal(
          await f.handlers.publish(event, {
            botId: SHARE_BOT,
            retryPublicLink: true,
            expectedSharedBotId: SHARED_ID,
            expectedAccountId: ACCOUNT_ID,
            expectedContentHash: 'h1',
            expectedUpdatedAt: T1,
            expectedPublicShareId: null,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      expect(f.writes).toEqual([]);
      expect(f.client.get).not.toHaveBeenCalled();
      expect(f.settings().share).toEqual(pending);
    });

    it('the fence reply is lost: Stop is a typed failure, and the pending create is kept', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['lost'], ['lost']);
      const id = await lostCreate(f, cloud);
      const pending = f.settings().share;
      const stopped = await f.handlers.stop(event, {
        botId: SHARE_BOT,
        expectedSharedBotId: id,
      });
      expect(stopped).toEqual({
        ok: false,
        reason: 'failed',
        message: 'Couldn’t confirm the earlier share. Try again.',
      });
      expect(f.writes).toEqual(['create', 'fence']);
      expect(f.settings().share).toEqual(pending);
      // Stop again: the fence is idempotent, and this one is confirmed.
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: id,
          }),
        ),
      ).toBe('ok');
      expect(f.writes).toEqual(['create', 'fence', 'fence']);
      expect(cloud.live.size).toBe(0);
      expect(f.settings().share).toBeNull();
    });

    it('rule N (a′) with rule Q′: the stop gate’s record-only read names a pending create’s share, and Stop with that name fences it', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['lost']);
      const id = await lostCreate(f, cloud);
      // No resend, no preview, no cloud read: only the record.
      expect(
        await f.handlers.getRecord(event, {
          botId: SHARE_BOT,
          recordOnly: true,
        }),
      ).toEqual({ sharedBotId: id });
      expect(f.writes).toEqual(['create']);
      expect(f.client.get).not.toHaveBeenCalled();
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: id,
          }),
        ),
      ).toBe('ok');
      expect(f.writes).toEqual(['create', 'fence']);
      expect(cloud.live.size).toBe(0);
      expect(f.settings().share).toBeNull();
    });

    it('rule N (c) with rule Q′: an account switch right before the create is sent clears the pending create, and nothing is sent', async () => {
      const f = share();
      const cloud = keyedCloud(f, []);
      const preview = await f.preview();
      const other: CanopyCloudCredentialContext = {
        ...credential,
        apiKey: 'key-u2',
        account: {
          id: 'u2',
          name: 'Bo',
          email: 'bo@example.test',
          role: 'ADMIN',
        },
      };
      // The operation's start and the first admission check read u1; the
      // check after the pending create is saved reads u2.
      f.during('credential', () =>
        f.during('credential', () =>
          f.during('credential', () => f.signIn(other)),
        ),
      );
      expect(
        refusal(
          await f.handlers.publish(event, {
            ...TEAM_SHARE,
            previewContentHash: preview,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      expect(cloud.keys).toEqual([]);
      expect(f.writes).toEqual([]);
      // Nothing was sent, so nothing is left pending to fence.
      expect(f.settings().share).toBeNull();
    });

    for (const forget of [false, true])
      it(`rule N (c) with rule Q′: an account switch right before the fence of ${forget ? 'Forget' : 'Stop'} is changed_elsewhere; nothing is sent and the pending create stays`, async () => {
        const f = share();
        const cloud = keyedCloud(f, ['lost']);
        const id = await lostCreate(f, cloud);
        const pending = f.settings().share;
        const other: CanopyCloudCredentialContext = {
          ...credential,
          apiKey: 'key-u2',
          account: {
            id: 'u2',
            name: 'Bo',
            email: 'bo@example.test',
            role: 'ADMIN',
          },
        };
        // The fence's account read is u1; the admission check right before
        // the fence reads u2.
        f.during('credential', () =>
          f.during('credential', () => f.signIn(other)),
        );
        expect(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: id,
            ...(forget ? { forget: true as const } : {}),
          }),
        ).toEqual({
          ok: false,
          reason: 'changed_elsewhere',
          message: 'Changed elsewhere. Review again.',
        });
        expect(f.writes).toEqual(['create']);
        expect(f.client.fence).not.toHaveBeenCalled();
        expect(f.settings().share).toEqual(pending);
      });

    it('a definite 4xx on create: the pending create is cleared', async () => {
      const f = share();
      const cloud = keyedCloud(f, [
        new CanopyCloudClientError(
          'http-error',
          'You aren’t a member of this team.',
          403,
          undefined,
          undefined,
          true,
        ),
      ]);
      const preview = await f.preview();
      const response = refusal(
        await f.handlers.publish(event, {
          ...TEAM_SHARE,
          previewContentHash: preview,
        }),
      );
      expect(response).toEqual({
        ok: false,
        reason: 'failed',
        message: 'You aren’t a member of this team.',
      });
      expect(cloud.keys).toHaveLength(1);
      expect(cloud.live.size).toBe(0);
      expect(f.settings().share).toBeNull();
    });

    it('the create reply is lost, then Forget: no create is sent; the fence removes the share and the record is dropped', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['lost']);
      const id = await lostCreate(f, cloud);
      expect(
        stopReason(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: id,
            forget: true,
          }),
        ),
      ).toBe('ok');
      expect(f.writes).toEqual(['create', 'fence']);
      expect(cloud.live.size).toBe(0);
      expect(f.settings().share).toBeNull();
    });
  });

  describe('rule Q″: a create is sent at most once; an unknown one is only ever fenced (CAN-9589)', () => {
    const CANCELLED = 'earlier_share_cancelled';
    const lostCreate = async (
      f: ShareHarness,
      cloud: { readonly keys: string[] },
    ): Promise<string> => {
      const preview = await f.preview();
      refusal(
        await f.handlers.publish(event, {
          ...TEAM_SHARE,
          previewContentHash: preview,
        }),
      );
      const id = sharedBotIdForCreateKey('u1', cloud.keys[0] ?? '', sha1);
      expect(f.settings().share?.pendingCreate?.key).toBe(cloud.keys[0]);
      return id;
    };

    it('the create reply is lost, then the share read: no create is resent, one fence, and the Bot reads as not shared, its earlier share cancelled', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['lost']);
      const id = await lostCreate(f, cloud);
      expect(cloud.live.has(id)).toBe(true);
      f.writes.length = 0;
      const state = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(f.writes).toEqual(['fence']);
      expect(f.client.create).toHaveBeenCalledTimes(1);
      expect(state.share).toBeNull();
      expect(state.remote).toEqual({ status: 'none' });
      expect(state.notice).toBe(CANCELLED);
      expect(state.earlierShareFailure).toBeUndefined();
      expect(cloud.live.size).toBe(0);
      expect(f.settings().share).toBeNull();
      // The notice is a one-time note: the next read has none.
      expect(
        (await f.handlers.getState(event, { botId: SHARE_BOT })).notice,
      ).toBeUndefined();
    });

    it('the create reply is lost, then Share: one fence, then one create with a new key', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['lost']);
      // The dialog's preview, read before the create (a read now would
      // fence it).
      const preview = await f.preview();
      const id = await lostCreate(f, cloud);
      f.writes.length = 0;
      const shared = await f.handlers.publish(event, {
        ...TEAM_SHARE,
        expectedSharedBotId: id,
        previewContentHash: preview,
      });
      expect(shared.ok).toBe(true);
      expect(f.writes).toEqual(['fence', 'create']);
      const [first, second] = cloud.keys;
      expect(cloud.keys).toHaveLength(2);
      expect(second).not.toBe(first);
      const made = sharedBotIdForCreateKey('u1', second ?? '', sha1);
      expect([...cloud.live.keys()]).toEqual([made]);
      expect(f.settings().share).toMatchObject({
        sharedBotId: made,
        audience: 'team',
        pendingAudience: null,
        pendingCreate: null,
      });
    });

    it('a Share not reviewed for the pending create: changed_elsewhere, and nothing is sent', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['lost']);
      const preview = await f.preview();
      await lostCreate(f, cloud);
      const pending = f.settings().share;
      f.writes.length = 0;
      expect(
        refusal(
          await f.handlers.publish(event, {
            ...TEAM_SHARE,
            previewContentHash: preview,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      expect(f.writes).toEqual([]);
      expect(f.client.create).toHaveBeenCalledTimes(1);
      expect(f.settings().share).toEqual(pending);
    });

    it('a stale Update (another share reviewed) with a pending create: changed_elsewhere, and no network call at all', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['lost']);
      const preview = await f.preview();
      await lostCreate(f, cloud);
      const pending = f.settings().share;
      f.writes.length = 0;
      f.client.get.mockClear();
      expect(
        refusal(
          await f.handlers.publish(event, {
            ...TEAM_SHARE,
            expectedSharedBotId: SHARED_ID,
            expectedContentHash: 'h1',
            expectedUpdatedAt: T1,
            expectedPublicShareId: null,
            previewContentHash: preview,
          }),
        ).reason,
      ).toBe('changed_elsewhere');
      expect(f.writes).toEqual([]);
      expect(f.client.get).not.toHaveBeenCalled();
      expect(f.client.create).toHaveBeenCalledTimes(1);
      expect(f.client.fence).not.toHaveBeenCalled();
      expect(f.settings().share).toEqual(pending);
    });

    it('the fence fails before reaching the cloud during Stop, then the share read: no create is sent, the fence is tried again, and an unknown fence is a typed failure, never shared', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['lost'], ['unsent', 'unsent', 'ok']);
      const id = await lostCreate(f, cloud);
      const pending = f.settings().share;
      expect(
        await f.handlers.stop(event, {
          botId: SHARE_BOT,
          expectedSharedBotId: id,
        }),
      ).toEqual({
        ok: false,
        reason: 'failed',
        message: 'Couldn’t confirm the earlier share. Try again.',
      });
      expect(f.settings().share).toEqual(pending);
      const unknown = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(f.writes).toEqual(['create', 'fence', 'fence']);
      expect(unknown.earlierShareFailure).toEqual({
        reason: 'failed',
        message: 'Couldn’t confirm the earlier share. Try again.',
      });
      expect(unknown.remote).toEqual({ status: 'unavailable' });
      expect(unknown.notice).toBeUndefined();
      expect(f.client.get).not.toHaveBeenCalled();
      expect(f.settings().share).toEqual(pending);
      const cancelled = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(f.writes).toEqual(['create', 'fence', 'fence', 'fence']);
      expect(f.client.create).toHaveBeenCalledTimes(1);
      expect(cancelled.notice).toBe(CANCELLED);
      expect(cancelled.share).toBeNull();
      expect(cloud.live.size).toBe(0);
      expect(f.settings().share).toBeNull();
    });

    it('a create refused at its last check, after its pending create was saved: nothing is sent, and the share read fences it without a create', async () => {
      const f = share();
      const cloud = keyedCloud(f, []);
      const preview = await f.preview();
      f.during('save', () => {
        f.setCleanupRead({ status: 'unreadable' });
      });
      expect(
        refusal(
          await f.handlers.publish(event, {
            ...TEAM_SHARE,
            previewContentHash: preview,
          }),
        ).reason,
      ).toBe('share_state_unreadable');
      expect(f.writes).toEqual([]);
      const key = f.settings().share?.pendingCreate?.key;
      expect(key).toEqual(expect.any(String));
      f.setCleanupRead(null);
      const state = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(f.writes).toEqual(['fence']);
      expect(f.client.fence).toHaveBeenCalledWith(key, credential);
      expect(f.client.create).not.toHaveBeenCalled();
      expect(cloud.keys).toEqual([]);
      expect(state.share).toBeNull();
      expect(state.notice).toBe(CANCELLED);
      expect(f.settings().share).toBeNull();
    });

    it('a create held back past the read’s fence: when it lands it makes nothing', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['delayed']);
      await lostCreate(f, cloud);
      const state = await f.handlers.getState(event, { botId: SHARE_BOT });
      expect(state.notice).toBe(CANCELLED);
      expect(await cloud.deliverDelayed()).toMatchObject({
        status: 409,
        serverCode: SHARED_BOT_CREATE_STOPPED_CODE,
      });
      expect(cloud.live.size).toBe(0);
      expect(f.client.create).toHaveBeenCalledTimes(1);
      expect(f.settings().share).toBeNull();
    });

    it('a read that observed pending create A, with Stop A and a lost Share B run before it fences: it shows B and fences nothing', async () => {
      const f = share();
      const cloud = keyedCloud(f, ['lost', 'lost']);
      const a = await lostCreate(f, cloud);
      f.writes.length = 0;
      // The read has observed A; Stop A, then Share B whose reply is
      // lost, run before its queued fence.
      f.during('credential', async () => {
        expect(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: a,
          }),
        ).toEqual({ ok: true });
        const preview = await f.preview();
        refusal(
          await f.handlers.publish(event, {
            ...TEAM_SHARE,
            previewContentHash: preview,
          }),
        );
      });
      const state = await f.handlers.getState(event, { botId: SHARE_BOT });
      const b = sharedBotIdForCreateKey('u1', cloud.keys[1] ?? '', sha1);
      expect(f.writes).toEqual(['fence', 'create']);
      expect(f.client.fence).toHaveBeenCalledTimes(1);
      expect(f.client.fence).toHaveBeenCalledWith(cloud.keys[0], credential);
      expect(state.share?.sharedBotId).toBe(b);
      expect(state.remote).toEqual({ status: 'unavailable' });
      expect(state.notice).toBeUndefined();
      expect(state.earlierShareFailure).toBeUndefined();
      expect([...cloud.live.keys()]).toEqual([b]);
      expect(f.settings().share?.pendingCreate?.key).toBe(cloud.keys[1]);
    });

    it('a pending create with no account, a key that isn’t a UUID, or an id its account and key don’t derive reads as malformed_share: Stop refuses with no fence, Forget clears it, other saves keep it', async () => {
      const key = '3f2b8c1e-6d4a-4b7e-9c21-5a8e0f7d1b43';
      const pending = (
        over: Partial<BotShareRecord>,
        pendingKey: string,
      ): Record<string, unknown> => ({
        ...record({
          sharedBotId: sharedBotIdForCreateKey('u1', key, sha1),
          audience: 'team',
          pendingAudience: 'team',
          ...over,
        }),
        pendingCreate: {
          key: pendingKey,
          body: { bot: document, shareScope: 'team', teamId: 'team-1' },
        },
      });
      // A pending create as the writer saves it reads.
      expect(
        parseBotShareForCleanup(
          JSON.stringify({ version: 1, share: pending({}, key) }),
        ).status,
      ).toBe('read');
      for (const stored of [
        pending({ accountId: null }, key),
        pending({}, 'not-a-uuid'),
        pending({ sharedBotId: SHARED_ID }, key),
        pending({ accountId: 'u2' }, key),
      ]) {
        const raw = JSON.stringify({ version: 1, share: stored });
        const read = parseBotShareForCleanup(raw);
        expect(read).toEqual({ status: 'malformed_share' });
        const f = share({ stored: record() });
        f.setCleanupRead(read);
        expect(
          stopReason(
            await f.handlers.stop(event, {
              botId: SHARE_BOT,
              expectedSharedBotId: SHARED_ID,
            }),
          ),
        ).toBe('share_state_unreadable');
        expect(f.client.fence).not.toHaveBeenCalled();
        expect(f.client.remove).not.toHaveBeenCalled();
        expect(f.writes).toEqual([]);
        expect(
          await f.handlers.stop(event, {
            botId: SHARE_BOT,
            expectedSharedBotId: null,
            forget: true,
          }),
        ).toEqual({ ok: true });
        expect(f.client.fence).not.toHaveBeenCalled();
        expect(f.writes).toEqual([]);
        expect(f.settings().share).toBeNull();
        // A retention save copies the record through as stored.
        expect(
          JSON.parse(
            botSettingsForWrite(raw, { archiveRetentionDays: 30 }).text,
          ),
        ).toEqual(expect.objectContaining({ share: stored }));
      }
    });
  });

  describe('rule M: the shared copy reads no plugin catalog', () => {
    const ORG = { type: 'organization' as const, organizationId: 'org-1' };
    const selections = (
      over: Partial<ChatTabPluginSelections> = {},
    ): ChatTabPluginSelections => ({
      ...normalizeBotSettings(undefined).definition.pluginSelections,
      ...over,
    });
    function buildMain(
      stored: ChatTabPluginSelections,
      plugins: boolean,
    ): ReturnType<typeof buildMainSharedBotDocument> {
      mainShare.bot = sharedBot;
      mainShare.selections = stored;
      return buildMainSharedBotDocument(SHARE_BOT, {
        plugins,
        routines: false,
      });
    }
    beforeEach(() => {
      catalogLoads.shareable.mockClear();
      catalogLoads.marketplaces.mockClear();
    });
    afterEach(() => {
      mainShare.bot = null;
      mainShare.selections = null;
    });

    it('building a preview, with Plugins unchecked and checked, never loads the plugin catalog, so global plugin preferences stay as they are', async () => {
      const stored = selections({
        skillRefs: [{ sourceId: 'github:Acme:Tools', skillName: 'review' }],
        pluginRefs: [{ marketplaceId: 'acme/plugins', pluginName: 'lint' }],
        collectionIds: ['my-collection'],
      });
      const unchecked = await buildMain(stored, false);
      expect(catalogLoads.shareable).not.toHaveBeenCalled();
      expect(catalogLoads.marketplaces).not.toHaveBeenCalled();
      expect(unchecked.document.plugins).toEqual([]);
      expect(unchecked.excluded).toEqual([]);
      const checked = await buildMain(stored, true);
      expect(checked.document.plugins).toEqual([
        {
          type: 'skill',
          source: { type: 'github', repo: 'acme/tools' },
          skill_name: 'review',
        },
      ]);
      // A marketplace plugin's portable form needs the catalog: it stays
      // behind (CAN-9658), as does anything only on this computer.
      expect(checked.excluded).toEqual([
        { kind: 'plugin', label: 'lint', reason: 'local-only' },
        { kind: 'plugin', label: 'my-collection', reason: 'local-only' },
      ]);
      expect(catalogLoads.shareable).not.toHaveBeenCalled();
      expect(catalogLoads.marketplaces).not.toHaveBeenCalled();
    });

    it('leaves out an organization’s selection that has a personal namesake, and shares the personal one as itself', async () => {
      const built = await buildMain(
        selections({
          skillRefs: [
            { sourceId: 'github:acme:tools', skillName: 'review', owner: ORG },
            { sourceId: 'github:acme:tools', skillName: 'review' },
            { sourceId: 'builtin:app', skillName: 'notes', owner: ORG },
            { sourceId: 'builtin:app', skillName: 'notes' },
            { sourceId: 'custom:app', skillName: 'mine' },
          ],
          pluginRefs: [
            { marketplaceId: 'builtin/app', pluginName: 'docs', owner: ORG },
          ],
        }),
        true,
      );
      expect(built.excluded).toEqual([
        { kind: 'plugin', label: 'review', reason: 'local-only' },
        { kind: 'plugin', label: 'notes', reason: 'local-only' },
        { kind: 'plugin', label: 'mine', reason: 'local-only' },
        { kind: 'plugin', label: 'docs', reason: 'local-only' },
      ]);
      // The document keeps its references in canonical (sorted) order.
      expect(built.document.plugins).toEqual([
        {
          type: 'skill',
          source: { type: 'builtin', id: 'app' },
          skill_name: 'notes',
        },
        {
          type: 'skill',
          source: { type: 'github', repo: 'acme/tools' },
          skill_name: 'review',
        },
      ]);
      // An organization's selection alone is never shared as a personal one.
      const orgOnly = await buildMain(
        selections({
          skillRefs: [
            { sourceId: 'github:acme:tools', skillName: 'review', owner: ORG },
          ],
        }),
        true,
      );
      expect(orgOnly.document.plugins).toEqual([]);
      expect(catalogLoads.shareable).not.toHaveBeenCalled();
      expect(catalogLoads.marketplaces).not.toHaveBeenCalled();
    });
  });
});
