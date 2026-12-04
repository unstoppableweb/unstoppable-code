/**
 * CAN-7405 golden (BOTS-26 slice 2): a custom Bot's settings. The form model
 * sends only what differs from the Bot as it is now, at its current
 * revision, and never calls the Bot's own name taken. Main's window routes
 * admit only this computer's app window (Remote Control blocked), edit
 * through `core.bots.update` and `core.bots.pins.set` as the person, refuse
 * the default Bot, pass a stale revision on as a conflict, and delete
 * through `core.bots.delete`, the one delete owner (BOTS-27): refused while
 * a chat runs, otherwise only after the archive stopped everything the Bot
 * was doing, its schedules say why they are off and its Tasks reached the
 * archive. An archive that could not stop it deletes nothing; a Task that
 * could not be archived leaves the Bot archived, and a retry finishes. A custom Bot's own chat retention
 * decides its auto-archive, and unreadable settings archive nothing.
 * "Insert orchestration guidance" adds its paragraphs once.
 */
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
import {
  BOT_ORCHESTRATION_GUIDANCE,
  withOrchestrationGuidance,
} from '@canopy/app-core/bots';
import {
  botEditRequest,
  botIdentityDraft,
  validateBotIdentity,
} from '@canopy/app-state/bots';
import { IPC_REMOTE_DISPOSITIONS } from '@canopy/desktop-shared/remote-control/channel-dispositions';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { BotEditResponse } from '@canopy/desktop-shared/lib/bot-proposals';
import {
  BOT_GRANTS,
  type BotRecord,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_BOT_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import { createDesktopRuntime } from '../../canopy-runtime/desktop-runtime';
import { createBotSettingsHandlers } from '../../ipc/bot-settings';
import { collectAutoArchiveCandidates } from '../../lib/auto-archive';
import {
  BOT_TURNS_RUNNING_REASON,
  createBotArchiveService,
  type BotActivityStop,
} from '../archive';
import { createBotDeletionService } from '../deletion';
import type { BotSettingsFile } from '../bot-settings';
import { createBotRegistryStore } from '../registry-store';
import { createBotVisibility } from '../visibility';

const PROJECT = 'workspace-one';
const OTHER_PROJECT = 'workspace-two';

function enoent(): Error {
  return Object.assign(new Error('missing'), { code: 'ENOENT' });
}

const NO_PLUGINS = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
  mcpServerRefs: [],
};

function settingsFile(
  archiveRetentionDays: number | null,
  autoArchiveDays: number | null,
): BotSettingsFile {
  return {
    version: 1,
    archiveRetentionDays,
    autoArchiveDays,
    definition: { definitionVersion: 1, pluginSelections: NO_PLUGINS },
  };
}

type Handlers = ReturnType<typeof createBotSettingsHandlers>;

interface Fixture {
  /** The order things happened in: stops, then registry writes. */
  journal: string[];
  hooks: {
    failStop: boolean;
    turnRunning: boolean;
    failTask: boolean;
  };
  settings: Map<string, BotSettingsFile>;
  /** Bot ids with the pin and sidebar proposal choice on (CAN-8702). */
  autoApply: Set<string>;
  list: () => Promise<BotRecord[]>;
  create: (name: string) => Promise<BotRecord>;
  handlers: (trusted?: boolean) => Handlers;
}

function fixture(): Fixture {
  const journal: string[] = [];
  const hooks = { failStop: false, turnRunning: false, failTask: false };
  let bots: string | undefined;
  const projectExists = (id: string): Promise<boolean> =>
    Promise.resolve(id === PROJECT || id === OTHER_PROJECT);
  const registry = createBotRegistryStore({
    filePath: '/s/bots.json',
    now: () => new Date(Date.UTC(2026, 10, 30)),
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
      return Promise.resolve();
    },
  });
  const visibility = createBotVisibility({
    store: registry,
    isEnabled: () => gate.enabled,
    projectExists,
  });
  // One running turn per Bot until its stop runs.
  const running = new Set<string>();
  const archive = createBotArchiveService({
    store: registry,
    isEnabled: () => gate.enabled,
    log: () => undefined,
    timeoutMs: 1_000,
    beginStops: (target): BotActivityStop[] => [
      {
        kind: 'turns',
        count: () => Promise.resolve(running.has(target.botId) ? 1 : 0),
        stop: () => {
          if (hooks.failStop) return Promise.reject(new Error('stuck turn'));
          running.delete(target.botId);
          journal.push(`stop ${target.botId}`);
          return Promise.resolve();
        },
        commit: () => Promise.resolve(),
        rollback: () => Promise.resolve(),
      },
    ],
  });
  // Each Bot has one Task until it is archived.
  const archivedTasks = new Set<string>();
  const deletion = createBotDeletionService({
    store: registry,
    archive,
    isEnabled: () => gate.enabled,
    log: () => undefined,
    hasRunningTurns: () => Promise.resolve(hooks.turnRunning),
    listTasks: (projectId) =>
      Promise.resolve(archivedTasks.has(projectId) ? [] : ['task-1']),
    archiveTask: (projectId, entryId) => {
      if (hooks.failTask) return Promise.reject(new Error('capture failed'));
      archivedTasks.add(projectId);
      journal.push(`archive ${entryId}`);
      return Promise.resolve();
    },
    tombstone: (botId, revision) => {
      journal.push('tombstone');
      return registry.delete(botId, revision, {
        scope: 'd'.repeat(64),
        fingerprint: String(revision).padStart(64, '0'),
      });
    },
    markSchedulesDeleted: () => {
      journal.push('schedules off');
      return Promise.resolve([]);
    },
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
  type Runtime = ReturnType<typeof createDesktopRuntime>;
  const journaled: Pick<Runtime, 'instruction' | 'query'> = {
    instruction: async (operation, input, options) => {
      journal.push(operation);
      return runtime.instruction(operation, input, options);
    },
    query: (operation, input, options) =>
      runtime.query(operation, input, options),
  };
  const person: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'golden',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [BOT_GRANTS.read, BOT_GRANTS.write],
  };
  const list = async (): Promise<BotRecord[]> =>
    (await runtime.query('core.bots.list', {}, { caller: person })).bots;
  const create = async (name: string): Promise<BotRecord> => {
    const metadata = { idempotencyKey: `create-${name}` };
    const { bot } = await runtime.instruction(
      'core.bots.create',
      { name, _meta: metadata },
      { caller: person, metadata },
    );
    running.add(bot.botId);
    return bot;
  };
  const settings = new Map<string, BotSettingsFile>();
  // CAN-8702, CAN-8925: `<botId>:<kind>` for each kind of proposal that
  // applies without asking.
  const autoApply = new Set<string>();
  const handlers = (trusted = true): Handlers =>
    createBotSettingsHandlers({
      readProposalAutoApply: (botId: BotId, scope: string) =>
        Promise.resolve(autoApply.has(`${botId}:${scope}`)),
      revokeProposalAutoApply: (botId: BotId, scope: string) => {
        autoApply.delete(`${botId}:${scope}`);
        return Promise.resolve();
      },
      isTrustedSender: () => trusted,
      isEnabled: () => gate.enabled,
      runtime: () => journaled,
      readInstructions: () =>
        Promise.resolve({ content: '# Bot\n', revision: '1' }),
      saveInstructions: () => Promise.resolve('2'),
      readSettings: (botId: BotId) =>
        Promise.resolve(settings.get(botId) ?? settingsFile(null, null)),
      updateSettings: (botId: BotId, patch) => {
        const current = settings.get(botId) ?? settingsFile(null, null);
        const next: BotSettingsFile = {
          ...current,
          ...(patch.archiveRetentionDays === undefined
            ? {}
            : { archiveRetentionDays: patch.archiveRetentionDays }),
          ...(patch.autoArchiveDays === undefined
            ? {}
            : { autoArchiveDays: patch.autoArchiveDays }),
          definition: {
            ...current.definition,
            ...(patch.pluginSelections === undefined
              ? {}
              : { pluginSelections: patch.pluginSelections }),
          },
        };
        settings.set(botId, next);
        return Promise.resolve(next);
      },
    });
  return { journal, hooks, settings, autoApply, list, create, handlers };
}

const event = {} as IpcMainInvokeEvent;

function edited(response: BotEditResponse): BotRecord {
  if (!response.ok) throw new Error(`refused: ${response.reason}`);
  return response.bot;
}

function liveCustom(bots: readonly BotRecord[]): BotRecord[] {
  return bots.filter((bot) => bot.kind === 'custom' && bot.deletedAt === null);
}

beforeEach(() => {
  gate.enabled = true;
});

describe('Bot settings form model', () => {
  it('sends only what changed, at the Bot’s revision, and never calls its own name taken', async () => {
    const f = fixture();
    const bot = await f.create('Docs keeper');
    const other = await f.create('Night watch');
    const draft = botIdentityDraft(bot);
    expect(botEditRequest(bot, draft, 'k')).toBeNull();
    expect(validateBotIdentity(bot, draft, [bot, other]).name).toBeNull();
    expect(
      validateBotIdentity(bot, { ...draft, name: 'NIGHT WATCH' }, [bot, other])
        .name,
    ).toBe('taken');
    expect(
      botEditRequest(
        bot,
        { ...draft, name: ' Docs lead ', pins: [PROJECT] },
        'k1',
      ),
    ).toEqual({
      botId: bot.botId,
      expectedRevision: bot.revision,
      idempotencyKey: 'k1',
      name: 'Docs lead',
      pins: [PROJECT],
    });
    // A blank description clears it; an unchanged one is not sent.
    expect(
      botEditRequest(
        { ...bot, description: 'Keeps docs.' },
        { ...draft, description: '  ' },
        'k2',
      ),
    ).toMatchObject({ description: null });
  });

  it('inserts the orchestration guidance once, after what is there', () => {
    const once = withOrchestrationGuidance('Only triage.\n');
    expect(once.startsWith('Only triage.\n\n')).toBe(true);
    for (const paragraph of BOT_ORCHESTRATION_GUIDANCE)
      expect(once).toContain(paragraph);
    expect(withOrchestrationGuidance(once)).toBe(once);
  });
});

describe('Bot settings window routes', () => {
  it('are blocked for Remote Control and refuse any sender but this computer’s app window', async () => {
    expect([
      IPC_CHANNELS.botsEdit,
      IPC_CHANNELS.botsDelete,
      IPC_CHANNELS.botsSettingsLoad,
      IPC_CHANNELS.botsSettingsSave,
    ]).toEqual([
      'bots:edit',
      'bots:delete',
      'bots:settings:load',
      'bots:settings:save',
    ]);
    expect([
      IPC_REMOTE_DISPOSITIONS.botsEdit,
      IPC_REMOTE_DISPOSITIONS.botsDelete,
      IPC_REMOTE_DISPOSITIONS.botsSettingsLoad,
      IPC_REMOTE_DISPOSITIONS.botsSettingsSave,
    ]).toEqual(['blocked', 'blocked', 'blocked', 'blocked']);
    const f = fixture();
    const bot = await f.create('Docs keeper');
    const remote = f.handlers(false);
    await expect(
      remote.edit(event, {
        botId: bot.botId,
        expectedRevision: bot.revision,
        idempotencyKey: 'key-remote',
        name: 'Taken over',
      }),
    ).rejects.toThrow(/app window/);
    await expect(remote.remove(event, { botId: bot.botId })).rejects.toThrow(
      /app window/,
    );
    await expect(remote.load(event, { botId: bot.botId })).rejects.toThrow(
      /app window/,
    );
    await expect(
      remote.save(event, {
        botId: bot.botId,
        kind: 'retention',
        autoArchiveDays: 1,
      }),
    ).rejects.toThrow(/app window/);
    expect(f.journal).toEqual([]);
    expect(f.settings.size).toBe(0);
    expect(liveCustom(await f.list())[0]?.name).toBe('Docs keeper');
  });

  it('edits the name, avatar and pins as the person, and a stale revision is a conflict', async () => {
    const f = fixture();
    const bot = await f.create('Docs keeper');
    const handlers = f.handlers();
    const saved = edited(
      await handlers.edit(event, {
        botId: bot.botId,
        expectedRevision: bot.revision,
        idempotencyKey: 'key-edit',
        name: 'Docs lead',
        glyph: {
          kind: 'emoji',
          emoji: '📚',
          color: { kind: 'theme', key: 'categorical-1' },
        },
        pins: [PROJECT, OTHER_PROJECT],
      }),
    );
    expect(f.journal).toEqual(['core.bots.update', 'core.bots.pins.set']);
    expect(saved).toMatchObject({ name: 'Docs lead', glyph: { emoji: '📚' } });
    expect(saved.pins.map((pin) => pin.projectId)).toEqual([
      PROJECT,
      OTHER_PROJECT,
    ]);
    expect(
      await handlers.edit(event, {
        botId: bot.botId,
        expectedRevision: bot.revision,
        idempotencyKey: 'key-stale',
        name: 'Overwrite',
      }),
    ).toEqual({ ok: false, reason: 'revision_conflict' });
    expect(liveCustom(await f.list())[0]?.name).toBe('Docs lead');
  });

  it('never edits or deletes the default Bot, and writes nothing with Bots off', async () => {
    const f = fixture();
    const bot = await f.create('Docs keeper');
    const handlers = f.handlers();
    expect(
      await handlers.edit(event, {
        botId: APP_ADVISOR_BOT_ID,
        expectedRevision: 1,
        idempotencyKey: 'key-remote',
        description: 'Renamed',
      }),
    ).toEqual({ ok: false, reason: 'default_bot_protected' });
    expect(await handlers.remove(event, { botId: APP_ADVISOR_BOT_ID })).toEqual(
      { ok: false, reason: 'default_bot_protected', message: null },
    );
    await expect(
      handlers.load(event, { botId: APP_ADVISOR_BOT_ID }),
    ).rejects.toThrow(/Invalid/);
    gate.enabled = false;
    expect(await handlers.remove(event, { botId: bot.botId })).toMatchObject({
      ok: false,
      reason: 'experiment_off',
    });
    await expect(handlers.load(event, { botId: bot.botId })).rejects.toThrow(
      /Labs/,
    );
    expect(f.journal).toEqual([]);
  });

  it('deletes only after the archive stopped everything the Bot was doing', async () => {
    const f = fixture();
    const bot = await f.create('Docs keeper');
    const keep = await f.create('Night watch');
    const response = await f.handlers().remove(event, { botId: bot.botId });
    expect(response.ok).toBe(true);
    expect(f.journal).toEqual([
      'core.bots.delete',
      `stop ${bot.botId}`,
      'archive task-1',
      'tombstone',
      // BOTS-27: the deleted reason is true only once the Bot is tombstoned.
      'schedules off',
    ]);
    expect(liveCustom(await f.list()).map((entry) => entry.botId)).toEqual([
      keep.botId,
    ]);
  });

  it('deletes nothing when the archive could not stop the Bot', async () => {
    const f = fixture();
    const bot = await f.create('Docs keeper');
    f.hooks.failStop = true;
    const response = await f.handlers().remove(event, { botId: bot.botId });
    expect(response).toMatchObject({
      ok: false,
      reason: 'archive_incomplete',
    });
    expect(f.journal).toEqual(['core.bots.delete']);
    const [still] = liveCustom(await f.list());
    expect(still?.botId).toBe(bot.botId);
    expect(still?.archive?.state ?? 'active').toBe('active');
  });

  it('refuses while a chat runs, and finishes a delete that stopped at a Task', async () => {
    const f = fixture();
    const bot = await f.create('Docs keeper');
    f.hooks.turnRunning = true;
    expect(await f.handlers().remove(event, { botId: bot.botId })).toEqual({
      ok: false,
      reason: 'turns_running',
      message: BOT_TURNS_RUNNING_REASON,
    });
    expect(f.journal).toEqual(['core.bots.delete']);
    expect(liveCustom(await f.list())[0]?.archive).toBeUndefined();

    f.hooks.turnRunning = false;
    f.hooks.failTask = true;
    expect(
      await f.handlers().remove(event, { botId: bot.botId }),
    ).toMatchObject({ ok: false, reason: 'tasks_incomplete' });
    const [archived] = liveCustom(await f.list());
    expect(archived?.archive?.state).toBe('archived');
    // A delete that stopped at a Task wrote no deleted reason.
    expect(f.journal).not.toContain('schedules off');

    f.hooks.failTask = false;
    const retried = await f.handlers().remove(event, { botId: bot.botId });
    expect(retried.ok).toBe(true);
    expect(liveCustom(await f.list())).toEqual([]);
    expect(f.journal.slice(-3)).toEqual([
      'archive task-1',
      'tombstone',
      'schedules off',
    ]);
  });

  it('loads and saves a custom Bot’s retention and plugins, opening with the default retention', async () => {
    const f = fixture();
    const bot = await f.create('Docs keeper');
    const handlers = f.handlers();
    expect(await handlers.load(event, { botId: bot.botId })).toEqual({
      instructions: { content: '# Bot\n', revision: '1' },
      archiveRetentionDays: 7,
      autoArchiveDays: null,
      pluginSelections: NO_PLUGINS,
      proposalAutoApply: {
        placement: false,
        instructions: false,
        details: false,
      },
    });
    expect(
      await handlers.save(event, {
        botId: bot.botId,
        kind: 'retention',
        autoArchiveDays: 2,
      }),
    ).toEqual({
      kind: 'retention',
      archiveRetentionDays: 7,
      autoArchiveDays: 2,
    });
    expect(f.settings.get(bot.botId)?.archiveRetentionDays).toBeNull();
    expect(
      await handlers.save(event, {
        botId: bot.botId,
        kind: 'retention',
        archiveRetentionDays: 30,
        autoArchiveDays: 3,
      }),
    ).toEqual({
      kind: 'retention',
      archiveRetentionDays: 30,
      autoArchiveDays: 3,
    });
    await expect(
      handlers.save(event, {
        botId: bot.botId,
        kind: 'retention',
        autoArchiveDays: 0,
      }),
    ).rejects.toThrow(/Invalid/);
    expect(f.settings.get(bot.botId)?.autoArchiveDays).toBe(3);
  });

  it('shows a Bot’s choice for each kind of proposal and only turns one off at a time (CAN-8702, CAN-8925)', async () => {
    const f = fixture();
    const bot = await f.create('Docs keeper');
    const handlers = f.handlers();
    f.autoApply.add(`${bot.botId}:placement`);
    f.autoApply.add(`${bot.botId}:instructions`);
    expect(
      (await handlers.load(event, { botId: bot.botId })).proposalAutoApply,
    ).toEqual({ placement: true, instructions: true, details: false });
    // Only a proposal card's Apply turns it on; settings can't.
    await expect(
      handlers.save(event, {
        botId: bot.botId,
        kind: 'proposal_auto_apply',
        scope: 'details',
        enabled: true,
      }),
    ).rejects.toThrow(/Invalid/);
    // A kind is named; an unknown one is refused.
    for (const scope of [undefined, 'create']) {
      await expect(
        handlers.save(event, {
          botId: bot.botId,
          kind: 'proposal_auto_apply',
          ...(scope === undefined ? {} : { scope }),
          enabled: false,
        }),
      ).rejects.toThrow(/Invalid/);
    }
    // Not this computer's app window: nothing changes.
    await expect(
      f.handlers(false).save(event, {
        botId: bot.botId,
        kind: 'proposal_auto_apply',
        scope: 'instructions',
        enabled: false,
      }),
    ).rejects.toThrow(/app window/);
    expect(f.autoApply.has(`${bot.botId}:instructions`)).toBe(true);
    expect(
      await handlers.save(event, {
        botId: bot.botId,
        kind: 'proposal_auto_apply',
        scope: 'instructions',
        enabled: false,
      }),
    ).toEqual({
      kind: 'proposal_auto_apply',
      scope: 'instructions',
      enabled: false,
    });
    // The other kind stays on.
    expect(
      (await handlers.load(event, { botId: bot.botId })).proposalAutoApply,
    ).toEqual({ placement: true, instructions: false, details: false });
  });
});

describe('Custom Bot chat retention', () => {
  it('auto-archives a custom Bot’s chats on its own setting, and nothing when it can’t be read', async () => {
    const botId: BotId = 'bot_01jbz3m4q5r6s7t8v9w0x1y2z3';
    const item = {
      id: projectIdForBotId(botId),
      name: 'Docs keeper',
      type: 'cowork',
      // The workspace's own value never decides for a custom Bot.
      autoArchiveDays: 1,
      worktrees: [],
    } as unknown as SidebarItem;
    const readWorkEntries = (): ReturnType<
      Parameters<typeof collectAutoArchiveCandidates>[0]['readWorkEntries']
    > =>
      Promise.resolve({
        entries: [
          {
            id: 'entry-1',
            title: 'Old chat',
            createdAt: '2026-11-01T00:00:00.000Z',
          },
        ],
      } as unknown as Awaited<
        ReturnType<
          Parameters<typeof collectAutoArchiveCandidates>[0]['readWorkEntries']
        >
      >);
    const base = {
      listSidebarItems: () => Promise.resolve([item]),
      readWorkEntries,
      readAppAdvisorSettings: () =>
        Promise.resolve({ archiveRetentionDays: 7, autoArchiveDays: 1 }),
    } as unknown as Parameters<typeof collectAutoArchiveCandidates>[0];
    const onOwn = await collectAutoArchiveCandidates({
      ...base,
      readCustomBotRetention: () =>
        Promise.resolve({ archiveRetentionDays: 30, autoArchiveDays: 5 }),
    });
    const ofBot = (
      candidates: Awaited<ReturnType<typeof collectAutoArchiveCandidates>>,
    ): number[] =>
      candidates
        .filter((candidate) => candidate.workspaceId === item.id)
        .map((candidate) => candidate.inactivityDays);
    expect(ofBot(onOwn)).toEqual([5]);
    const unreadable = await collectAutoArchiveCandidates({
      ...base,
      readCustomBotRetention: () => Promise.resolve(null),
    });
    expect(ofBot(unreadable)).toEqual([]);
  });
});
