/**
 * Shared module mocks and fixtures for the Bot proposal goldens, split from
 * bot-proposals-golden (CAN-9918). Each golden imports this module before
 * any other module: its `jest.mock` calls register the mocks every golden
 * relies on, and the state they read is exported here so cases can drive it.
 */
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
// Load the automations service's import cycle from this side first, as the
// single golden did: the `../../automations/service` mock below spreads the
// real module, and a golden that reached that module first would re-enter
// the mock while the real module is still loading.
import '../../lib/worktree-service';

export const gate = { enabled: true, access: true };
export type ProposeInput = Parameters<BotProposalService['propose']>[0];
export const spy = {
  propose: jest.fn<
    Promise<{
      proposalId: string;
      applied: { proposalId: string; botId: string; revision: number } | null;
    }>,
    [ProposeInput]
  >(() => Promise.resolve({ proposalId: 'bot_proposal_x', applied: null })),
  accept: jest.fn(() => Promise.resolve()),
  decline: jest.fn(() => Promise.resolve()),
  undo: jest.fn(() => Promise.resolve()),
  get: jest.fn(() => Promise.resolve(undefined)),
  setAlwaysAllowBotChanges: jest.fn(() => Promise.resolve()),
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
export const direct: { changes: BotInstructionsChatChanges | null } = {
  changes: null,
};
// CAN-9909: the approvals route a test fills in; the factory keeps this one
// object across jest.resetModules, so a handler loaded before a reset sees it.
export const approvalsRoute: {
  list: ((params: unknown) => Promise<unknown>) | null;
  answer: ((params: unknown, chat: unknown) => Promise<unknown>) | null;
} = { list: null, answer: null };
export function daemonBotsRouteMockFactory(): object {
  return {
    listBotApprovalsInDaemon: (params: unknown): Promise<unknown> =>
      approvalsRoute.list === null
        ? Promise.reject(new Error('no approvals route'))
        : approvalsRoute.list(params),
    answerBotApprovalInDaemon: (
      params: unknown,
      chat: unknown,
    ): Promise<unknown> =>
      approvalsRoute.answer === null
        ? Promise.reject(new Error('no approvals route'))
        : approvalsRoute.answer(params, chat),
    createBotProposalInDaemon: (
      params: {
        proposer: ProposeInput['proposer'];
        change: ProposeInput['change'];
        requestKey?: string;
      },
      options?: { assertCurrent?: () => true; signal?: AbortSignal },
    ) =>
      spy.propose({
        proposer: params.proposer,
        change: params.change,
        ...(params.requestKey !== undefined
          ? { requestKey: params.requestKey }
          : {}),
        ...(options?.assertCurrent !== undefined
          ? { assertCurrent: options.assertCurrent }
          : {}),
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      }),
    getBotInstructionsChatChanges: (): BotInstructionsChatChanges => {
      if (direct.changes === null) throw new Error('no instructions changes');
      return direct.changes;
    },
  };
}
jest.mock('../../lib/daemon-bots-route', () => daemonBotsRouteMockFactory());

// CAN-9525: the Bot storage guard, failing on demand as when the Bot's
// folder can't be read; otherwise the real one.
export const storage: { guardError: Error | null } = { guardError: null };
// CAN-9525 rule M: main's shared-copy wiring over an in-memory Bot (when
// `mainShare.bot` is set; otherwise the real files), this computer's cached
// plugin catalog (`mainShare.cache`, what the cache-only read answers; a
// never-refreshed one by default), and the catalog loads it must never make.
// `loadMarketplaces` is the load that can write `globalPluginSelections` and
// broadcast the change.
export const mainShare: {
  bot: BotRecord | null;
  selections: ChatTabPluginSelections | null;
  cache: IPCResult<PluginsCache> | null;
} = { bot: null, selections: null, cache: null };
export const catalogLoads = {
  shareable: jest.fn(),
  marketplaces: jest.fn(),
  /** The cache-only read, which refreshes and writes nothing. */
  cached: jest.fn(),
};
export function botHomeMockFactory(): object {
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
}
jest.mock('../bot-home', () => botHomeMockFactory());
export function botVisibilityMockFactory(): object {
  const actual = jest.requireActual<typeof Visibility>('../visibility');
  return {
    ...actual,
    readVisibleBot: (botId: string): Promise<BotRecord> =>
      mainShare.bot === null
        ? actual.readVisibleBot(botId)
        : Promise.resolve(mainShare.bot),
  };
}
jest.mock('../visibility', () => botVisibilityMockFactory());
/**
 * CAN-10290: when set, main's Bot settings read answers from it. A golden
 * that loads main in an isolated registry gets this file's settings mock
 * there too (Jest reuses a mock it already made), so it can't `doMock` the
 * read; it sets this instead and clears it when done.
 */
export const botSettingsRead: {
  read: typeof BotSettings.readBotSettings | null;
} = { read: null };
export function botSettingsMockFactory(): object {
  const actual = jest.requireActual<typeof BotSettings>('../bot-settings');
  return {
    ...actual,
    readBotSettings: (
      ...args: Parameters<typeof actual.readBotSettings>
    ): ReturnType<typeof actual.readBotSettings> => {
      if (botSettingsRead.read !== null) return botSettingsRead.read(...args);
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
}
jest.mock('../bot-settings', () => botSettingsMockFactory());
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
  loadMarketplacesCacheOnly: (): Promise<IPCResult<PluginsCache>> => {
    catalogLoads.cached();
    return Promise.resolve(
      mainShare.cache ?? {
        success: true,
        data: { version: 2, lastRefreshed: '', marketplaces: [] },
      },
    );
  },
}));
// CAN-9528: the schedules main's Share list reads (when
// `shareSchedules.stored` is set; otherwise the real service), under the
// caller context it names. `all` adds schedules only `allActivities()` sees
// (another context's). The authorized workflow-target read is faked per
// row, as `readShareWorkflow`: a row in `allowed` gets the target the real
// derivation reads from its stored pipeline and inputs, and, when that
// target is a Bot, the text of that same read (CAN-9550); any other row
// gets neither, as when the owner or definition check refuses it.
// `afterTargets` runs once the target reads are done, before the
// projection: main reads `allActivities()` between the two.
// `pipelineReads` names each user pipeline read through the service module.
export const shareSchedules: {
  stored: ScheduledActivity[] | null;
  all: ScheduledActivity[];
  context: string | undefined;
  allowed: ReadonlySet<string>;
  afterTargets: (() => void) | null;
  pipelineReads: string[];
} = {
  stored: null,
  all: [],
  context: undefined,
  allowed: new Set(),
  afterTargets: null,
  pipelineReads: [],
};
jest.mock('../../pipelines/pipeline-service', (): object => {
  const actual = jest.requireActual<typeof PipelineService>(
    '../../pipelines/pipeline-service',
  );
  return {
    ...actual,
    getStoredPipelineBySource: (
      ...args: Parameters<typeof actual.getStoredPipelineBySource>
    ): ReturnType<typeof actual.getStoredPipelineBySource> => {
      shareSchedules.pipelineReads.push(args[1]);
      return actual.getStoredPipelineBySource(...args);
    },
  };
});
function shareWorkflowOf(activity: ScheduledActivity): {
  target?: WorkflowTarget;
  storedText?: string;
} {
  const { action } = activity;
  if (
    !shareSchedules.allowed.has(activity.id) ||
    action.type !== 'worktree_pipeline' ||
    action.pipelineSource !== 'user'
  )
    return {};
  const stored = getStoredPipelineBySource('user', action.pipelineId);
  if (!stored.success || !stored.data) return {};
  const pipeline = stored.data.content;
  const trigger = scheduleRunEvent(getTriggerTypes(pipeline.on));
  if (trigger === 'unsupported') return {};
  const target = deriveWorkflowTarget(pipeline, {
    trigger,
    resolvedInputs: resolvePipelineInputs(
      normalizePipelineInputs(getTriggerInputDefs(pipeline.on, trigger)),
      action.inputs,
    ),
  });
  return target.kind === 'bot'
    ? { target, storedText: stored.data.rawContent }
    : { target };
}
/**
 * CAN-10290 S2c: when set, main's automations service is this fake. As with
 * {@link botSettingsRead}, a golden that loads main in an isolated registry
 * gets the mock below there too, so it sets this instead of a `doMock` and
 * clears it when done.
 */
export const automationsServiceFake: { service: object | null } = {
  service: null,
};
jest.mock('../../automations/service', (): object => {
  const actual = jest.requireActual<typeof AutomationsService>(
    '../../automations/service',
  );
  return {
    ...actual,
    getAutomationsService: (): unknown => {
      if (automationsServiceFake.service !== null)
        return automationsServiceFake.service;
      const stored = shareSchedules.stored;
      if (stored === null) return actual.getAutomationsService();
      const snapshot = { activities: stored, recentRuns: [] };
      return {
        allActivities: () => {
          const after = shareSchedules.afterTargets;
          shareSchedules.afterTargets = null;
          after?.();
          return Promise.resolve([...stored, ...shareSchedules.all]);
        },
        listForContext: () => Promise.resolve(snapshot),
        readShareWorkflow: (activity: ScheduledActivity) =>
          Promise.resolve(shareWorkflowOf(activity)),
      };
    },
  };
});
jest.mock('../../services/background-execution-context', (): object => {
  const actual = jest.requireActual<typeof BackgroundContext>(
    '../../services/background-execution-context',
  );
  return {
    ...actual,
    captureBackgroundExecutionContext: (): Promise<string | undefined> =>
      shareSchedules.stored === null
        ? actual.captureBackgroundExecutionContext()
        : Promise.resolve(shareSchedules.context),
  };
});

import type * as Admission from '../bot-effect-admission';
import type * as BotHome from '../bot-home';
import type * as BotSettings from '../bot-settings';
import type * as Visibility from '../visibility';
import type * as AutomationsService from '../../automations/service';
import type * as BackgroundContext from '../../services/background-execution-context';
import type * as PipelineService from '../../pipelines/pipeline-service';
import type { IPCResult } from '@canopy/execution-engine/types/pipeline';
import type { PluginsCache } from '@canopy/execution-engine/types/plugins';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import type * as DiscoveryErrors from '../../project-discovery/errors';
import {
  wakeCheckWriteOutcome,
  type BotWakeCheckIo,
  type BotWakeCheckRoutine,
} from '@canopy/core-runtime/node/bots/wake-check';
import {
  BOT_GRANTS,
  botProposalSetUpRegistryKey,
  type BotRecord,
  type BotUndoFields,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  botRegistryReceiptScope,
  LOCAL_DESKTOP_RECEIPT_PRINCIPAL,
} from '@canopy/core-runtime/node/bots/registry-store';
import type {
  AutomationAction,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import { allowedBotRoutineAction } from '@canopy/desktop-shared/lib/bot-always-allow';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import { createDesktopRuntime } from '../../canopy-runtime/desktop-runtime';
import { createBotRegistryStore } from '../store-runtime';
import type { BotPinScopeSource } from '@canopy/core-runtime/node/bots/registry-store';
import { createBotVisibility } from '../visibility';
import { createBotArchiveService } from '../archive';
import { createBotDeletionService } from '../deletion';
import {
  createBotProposalStore,
  type BotProposalStore,
  type BotProposer,
} from '@canopy/core-runtime/node/bots/proposal-store';
import {
  createBotProposalService,
  type BotProposalService,
  type BotProposalServiceDependencies,
} from '@canopy/core-runtime/node/bots/proposals';
import type {
  BotInstructionsChatChanges,
  BotInstructionsIo,
} from '@canopy/core-runtime/node/bots/instructions-change';
import { InstructionsChangedError } from '../../lib/chat-project-instructions';
import type { WorkflowTarget } from '@canopy/pipeline-interop/workflow-target';
import type {
  SharedBotChatRoutineAction,
  SharedBotRoutine,
} from '@canopy/protocol/bots';
import { scheduleRunEvent } from '@canopy/desktop-shared/lib/schedule-run-event';
import { deriveWorkflowTarget } from '@canopy/pipeline-interop/workflow-target';
import { normalizePipelineInputs } from '@canopy/pipeline-interop/normalize-pipeline';
import {
  getTriggerInputDefs,
  getTriggerTypes,
} from '@canopy/execution-engine/types/pipeline';
import { resolvePipelineInputs } from '@canopy/execution-engine/node/pipelines/executor';
import { getStoredPipelineBySource } from '../../pipelines/pipeline-service';

/** A shared routine's chat action; most cases share chat routines only. */
export function sharedChat(
  routine: SharedBotRoutine | undefined,
): SharedBotChatRoutineAction {
  if (routine?.action.kind !== 'chat') throw new Error('Not a chat routine.');
  return routine.action;
}

/**
 * CAN-9550: a workflow the shared-routine gate accepts. It starts a chat in
 * the routine's `bot_id` Bot and sends it a message; `topic` has a default.
 */
export const DIGEST_WORKFLOW = [
  'name: Daily digest',
  'scope: global',
  'on:',
  '  dispatch:',
  '    inputs:',
  '      bot_id:',
  '        type: string',
  '        required: true',
  '      topic:',
  '        type: string',
  '        default: news',
  'jobs:',
  '  digest:',
  '    steps:',
  '      - id: start',
  '        uses: builtin/create-bot-entry',
  '        with:',
  "          bot_id: '${{ inputs.bot_id }}'",
  '          title: Daily digest',
  '      - uses: builtin/send-agent-message',
  '        with:',
  "          bot_id: '${{ inputs.bot_id }}'",
  "          task_id: '${{ steps.start.outputs.task_id }}'",
  "          text: 'Summarize ${{ inputs.topic }}'",
  '',
].join('\n');

/** The shared form of a workflow routine running `rawPipeline`. */
export function sharedWorkflowAction(
  rawPipeline: string,
  inputNames: string[] = ['topic'],
): SharedBotRoutine['action'] {
  return {
    kind: 'workflow',
    pipeline: {
      source: 'inline',
      rawPipeline,
      pipelineContentHash: createHash('sha256')
        .update(rawPipeline)
        .digest('hex'),
    },
    inputNames,
  };
}

export const PROJECT = 'workspace-one';
export const OTHER = 'workspace-two';
export const chat: BotProposer = {
  kind: 'project_agent',
  projectId: PROJECT,
  worktreeId: 'wt',
  chatId: 'c1',
};

function enoent(): Error {
  return Object.assign(new Error('missing'), { code: 'ENOENT' });
}

const emptyModule = (): object => ({});

/**
 * Unmocks a path given to `jest.doMock`. Jest (jest-runtime 30) keeps a path's
 * factory until the path is mocked again: `jest.dontMock()` and
 * `jest.resetModules()` leave it. A factory made beside an isolated load
 * closes over that scope, so it held the whole module graph the load
 * returned, about 650 MB of main for each path, until the worker ran out of
 * heap on CI. Swapping in a factory that holds nothing lets the graph go.
 * The goldens share this directory, so a path resolves the same from here.
 */
export function forgetDoMock(path: string): void {
  jest.doMock(path, emptyModule);
  jest.dontMock(path);
}

type Runtime = ReturnType<typeof createDesktopRuntime>;

/**
 * Bots and proposals over in-memory files (or, with `dir`, a real proposals
 * file), with the real registry behind the real desktop runtime.
 */
export interface Fixture {
  state: {
    enabled: boolean;
    archived: boolean | null;
    now: number;
    botWrites: number;
    /** Projects the registry no longer finds, so a pin to one is refused. */
    goneProjects: Set<string>;
    /** Projects whose lookup fails for now (CAN-9970). */
    uncheckedProjects: Set<string>;
    /** CAN-9953: the proposing chat runs a routine's turn. */
    unattended: boolean;
  };
  hooks: {
    crashAfterBotWrite: boolean;
    afterWrite?: (operation: string, step: string) => Promise<void>;
    /** Runs when a service first loads the in-memory proposals, inside its write queue. */
    onProposalsLoad?: () => Promise<void>;
    /** Runs as the proposals file is written, with what is written. */
    onProposalsWrite?: (contents: string) => void;
    /** Runs before each registry read the service makes (CAN-9969). */
    beforeQuery?: () => void;
    /** CAN-9953: the undo file can't be written. */
    failUndoWrite?: boolean;
  };
  /** The pinned projects memory and discovery may use. */
  pinnedProjectIds: (botId: string) => Promise<string[]>;
  service: BotProposalService;
  makeService: () => BotProposalService;
  /**
   * CAN-10626: a service as after an app restart: the proposals and the Bot
   * registry read again from their files.
   */
  restartedService: () => BotProposalService;
  /** The proposals store `service` writes through (CAN-9952). */
  store: BotProposalStore;
  /** A fresh store over the same file, as after a restart. */
  makeStore: () => BotProposalStore;
  runtime: Runtime;
  person: CanopyCallerDescriptor;
  list: () => Promise<BotRecord[]>;
  /** A Bot already in the registry, with no scope unless one is given. */
  seedBot: (bot: {
    name: string;
    pins: readonly string[];
    ownerScope?: BotRecord['ownerScope'];
  }) => Promise<BotRecord['botId']>;
  personUpdate: (
    botId: string,
    expectedRevision: number,
    patch: BotUndoFields,
    key: string,
  ) => Promise<void>;
  personDelete: (bot: BotRecord) => Promise<void>;
  /** The person archives a Bot (BOTS-56); it has nothing running to stop. */
  personArchive: (bot: BotRecord) => Promise<void>;
  /** The in-memory proposals file, or undefined before the first write. */
  proposalsText: () => string | undefined;
  setProposalsText: (text: string) => void;
  /** CAN-9953: the in-memory Always allow file, or undefined before a write. */
  alwaysAllowText: () => string | undefined;
  /** CAN-9953: the in-memory undo file, or undefined before a write. */
  undoText: () => string | undefined;
  setUndoText: (text: string) => void;
  proposalsFile: string;
  instructions: MemoryInstructions;
  routines: MemoryRoutines;
}

/**
 * CAN-9816: routines in memory, with the routine store's write rule: the
 * write re-reads the routine and writes only while it is as proposed.
 */
/** A routine, its owning Bot (null: a person's own) and its action. */
type MemoryRoutine = Omit<BotWakeCheckRoutine, 'ownedByBot'> & {
  ownerBotId: string | null;
  action?: AutomationAction;
};

interface MemoryRoutines {
  io: BotWakeCheckIo;
  /** A routine and the Bot that owns it (null: a person's own). */
  set: (routine: MemoryRoutine) => void;
  /** CAN-9953: the shared rule over these routines' actions, queued. */
  runsElevated: (botId: string) => Promise<boolean>;
  /** CAN-9960: as main's, `save` runs in the routines' own queue. */
  whileNoElevated: NonNullable<
    BotProposalServiceDependencies['whileNoElevatedRoutine']
  >;
  /** The two checks above, and a routine change given here, take turns. */
  queued: <T>(run: () => T | Promise<T>) => Promise<T>;
  get: (automationId: string) => MemoryRoutine | undefined;
  remove: (automationId: string) => void;
  writes: number;
  /** Admissions the writes ran, in order (rule A). */
  admissions: number;
  hooks: {
    crashAfterWrite?: boolean;
    /** The write dies in its queue before it admits or writes. */
    crashBeforeWrite?: boolean;
    /** Runs in the queue just before admission (rule A′). */
    beforeAdmit?: () => void;
  };
}

function memoryRoutines(): MemoryRoutines {
  const routines = new Map<string, MemoryRoutine>();
  const read = (
    automationId: string,
    botId: string,
  ): BotWakeCheckRoutine | null => {
    const routine = routines.get(automationId);
    if (routine === undefined) return null;
    const { ownerBotId, ...rest } = routine;
    return { ...rest, ownedByBot: ownerBotId === botId };
  };
  let queue: Promise<unknown> = Promise.resolve();
  const queued: MemoryRoutines['queued'] = (run) => {
    const next = queue.then(run);
    queue = next.catch(() => undefined);
    return next;
  };
  const elevated = (botId: string): boolean =>
    [...routines.values()].some(
      (routine) =>
        routine.ownerBotId === botId &&
        routine.action !== undefined &&
        !allowedBotRoutineAction(routine.action, botId),
    );
  const memory: MemoryRoutines = {
    hooks: {},
    queued,
    writes: 0,
    admissions: 0,
    set: (routine) => routines.set(routine.automationId, routine),
    get: (automationId) => routines.get(automationId),
    runsElevated: (botId) => queued(() => elevated(botId)),
    whileNoElevated: (botId, save) =>
      queued(async () =>
        elevated(botId)
          ? { saved: false }
          : { saved: true, value: await save() },
      ),
    remove: (automationId) => routines.delete(automationId),
    io: {
      read: (automationId, botId) => Promise.resolve(read(automationId, botId)),
      write: async (change, admit) => {
        if (memory.hooks.crashBeforeWrite) {
          memory.hooks.crashBeforeWrite = false;
          throw new Error('process died before the write');
        }
        // The routine store's queue admits first, as production does.
        memory.admissions += 1;
        memory.hooks.beforeAdmit?.();
        await admit();
        const outcome = wakeCheckWriteOutcome(
          read(change.automationId, change.botId),
          change,
        );
        const routine = routines.get(change.automationId);
        if (outcome !== 'applied' || routine === undefined) return outcome;
        routines.set(change.automationId, {
          ...routine,
          ifCommand: change.ifCommand,
        });
        memory.writes += 1;
        if (memory.hooks.crashAfterWrite) {
          memory.hooks.crashAfterWrite = false;
          throw new Error('process died after the write');
        }
        return outcome;
      },
    },
  };
  return memory;
}

/**
 * Bot instructions in memory with the settings editor's revision check: a
 * save at a revision other than the last one is InstructionsChangedError.
 */
export interface MemoryInstructions {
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

export function memoryInstructions(): MemoryInstructions {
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

export function fixture(
  opts: {
    archived?: boolean | null;
    dir?: string;
    /** CAN-10058: the built leaf's factory instead of the source's. */
    createService?: typeof createBotProposalService;
    /** CAN-10694: pinned projects' owners, as main's registry reads them. */
    pinScope?: BotPinScopeSource;
    /** CAN-10694: the projects the proposing chat sees; default `PROJECT`. */
    proposerProjects?: readonly string[];
    /** Saved projects besides `PROJECT` and `OTHER`. */
    savedProjects?: readonly string[];
  } = {},
): Fixture {
  const state = {
    enabled: true,
    archived: opts.archived === undefined ? false : opts.archived,
    now: Date.UTC(2026, 10, 27),
    botWrites: 0,
    goneProjects: new Set<string>(),
    uncheckedProjects: new Set<string>(),
    unattended: false,
  };
  let bots: string | undefined;
  let proposals: string | undefined;
  let alwaysAllow: string | undefined;
  let undo: string | undefined;
  const isUndoFile = (path: string): boolean =>
    path.endsWith('bot-change-undo.json');
  const isAlwaysAllowFile = (path: string): boolean =>
    path.endsWith('bot-always-allow.json');
  const projectExists = (id: string): Promise<boolean> =>
    state.uncheckedProjects.has(id)
      ? Promise.reject(new Error('Saved project inventory could not be read.'))
      : Promise.resolve(
          (id === PROJECT ||
            id === OTHER ||
            opts.savedProjects?.includes(id) === true) &&
            !state.goneProjects.has(id),
        );
  // A restart opens the registry again over the same file.
  const openRegistry = (): ReturnType<typeof createBotRegistryStore> =>
    createBotRegistryStore({
      filePath: '/s/bots.json',
      now: () => new Date(state.now),
      isEnabled: () => state.enabled,
      projectExists,
      log: () => undefined,
      ...(opts.pinScope === undefined ? {} : { pinScope: opts.pinScope }),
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
  const registry = openRegistry();
  /** CAN-10626: the Bot a registry kept under a proposal's setup key. */
  const botCreatedForSetUp =
    (store: Pick<typeof registry, 'createdUnder'>) =>
    (proposalId: string): ReturnType<typeof registry.createdUnder> =>
      store.createdUnder(
        botRegistryReceiptScope(
          LOCAL_DESKTOP_RECEIPT_PRINCIPAL,
          botProposalSetUpRegistryKey(proposalId),
        ),
      );
  const visibility = createBotVisibility({
    store: registry,
    isEnabled: () => state.enabled,
    projectExists,
    ...(opts.pinScope === undefined ? {} : { pinScope: opts.pinScope }),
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
    share: {
      takeDeleteAcceptance: () => Promise.resolve(false),
      stopForDelete: () => Promise.resolve({ ok: true }),
      runIfUnshared: async (_botId, run) => {
        await run();
        return true;
      },
    },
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
    query: async (operation, input, options) => {
      hooks.beforeQuery?.();
      return runtime.query(operation, input, options);
    },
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
            readFile: async (path: string): Promise<string> => {
              if (isAlwaysAllowFile(path)) {
                if (alwaysAllow === undefined) throw enoent();
                return alwaysAllow;
              }
              if (isUndoFile(path)) {
                if (undo === undefined) throw enoent();
                return undo;
              }
              await hooks.onProposalsLoad?.();
              if (proposals === undefined) throw enoent();
              return proposals;
            },
            rename: (): Promise<void> => Promise.resolve(),
            writeAtomically: (
              path: string,
              contents: string,
            ): Promise<void> => {
              if (hooks.failUndoWrite === true && isUndoFile(path))
                return Promise.reject(new Error('disk full'));
              if (isAlwaysAllowFile(path)) alwaysAllow = contents;
              else if (isUndoFile(path)) undo = contents;
              else {
                proposals = contents;
                hooks.onProposalsWrite?.(contents);
              }
              return Promise.resolve();
            },
          }
        : {}),
    });
  const instructions = memoryInstructions();
  const routines = memoryRoutines();
  const makeService = (
    store = makeStore(),
    setUpRegistry: Pick<typeof registry, 'createdUnder'> = registry,
  ): BotProposalService =>
    (opts.createService ?? createBotProposalService)({
      botCreatedForSetUp: botCreatedForSetUp(setUpRegistry),
      instructions: instructions.io,
      wakeChecks: routines.io,
      store,
      isEnabled: () => state.enabled,
      newProposalId: () => `bot_proposal_${randomUUID()}`,
      readVisibleBots: () => visibility.readVisibleBots(),
      proposerProjectIds: () =>
        Promise.resolve(new Set(opts.proposerProjects ?? [PROJECT])),
      readChatArchived: () => Promise.resolve(state.archived),
      runtime: () => wrapped,
      isUnattendedTurn: () => Promise.resolve(state.unattended),
      botRunsElevatedRoutine: routines.runsElevated,
      whileNoElevatedRoutine: routines.whileNoElevated,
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
    patch: BotUndoFields,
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
  const store = makeStore();
  return {
    state,
    hooks,
    pinnedProjectIds: (botId) => visibility.pinnedProjectIds(botId),
    service: makeService(store),
    makeService: () => makeService(),
    restartedService: () => makeService(makeStore(), openRegistry()),
    store,
    makeStore,
    runtime,
    person,
    list,
    seedBot: async ({ pins, ...bot }) => {
      await registry.load();
      return (await registry.create({ ...bot, pins: [...pins] })).botId;
    },
    personUpdate,
    personArchive: (bot) => archive.archive(bot.botId).then(() => undefined),
    personDelete,
    proposalsText: () => proposals,
    setProposalsText: (text: string): void => {
      proposals = text;
    },
    alwaysAllowText: () => alwaysAllow,
    undoText: () => undo,
    setUndoText: (text: string): void => {
      undo = text;
    },
    proposalsFile,
    instructions,
    routines,
  };
}
