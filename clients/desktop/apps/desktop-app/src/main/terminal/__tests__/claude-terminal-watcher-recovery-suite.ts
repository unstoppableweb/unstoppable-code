import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectClaudeTerminalState } from '@canopy/core-runtime/runtime/claude-terminal-state';
import {
  appendUnique,
  resolveTurnDiffUserMessageId,
  terminalImportedMessages,
  terminalRootTurns,
  type PersistedChatMessage,
  type TurnDiffData,
} from '@canopy/core-runtime/node/chat/state/lib/terminal-transcript-merge';
import type {
  CoreChatTerminalTranscriptImportParams,
  CoreChatTerminalTranscriptImportResult,
  CoreClaudeTerminalEvent,
  CoreClaudeTerminalState,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
} from '@canopy/protocol/chat-targets';
import type * as AtomicFileModule from '@canopy/execution-engine/node/lib/atomic-file';
import type * as ClaudeTerminalServiceModule from '../../integration/claude-terminal-session-service';
import type * as TerminalNotesModule from '../../integration/claude-terminal-transcript-sync';
import type { TerminalObservation } from '../../integration/claude-terminal-transcript-sync';
import {
  daemonOutage,
  FakeTerminalChat,
  overriding,
  TARGET,
  withFlippedMain,
} from './daemon-claude-terminal-chat-route-suite';

const ATOMIC_FILE = '@canopy/execution-engine/node/lib/atomic-file';
const PROMPT = 'prompt-1';
const ACCEPTED = new Date(Date.now() - 60_000).toISOString();

type Note = Pick<TerminalObservation, 'id' | 'runtimeGeneration'>;

interface Bots {
  isLabsReady: boolean;
}

class LeftTerminal extends FakeTerminalChat {
  readonly messages: PersistedChatMessage[] = [];
  readonly turnDiffs: Record<string, TurnDiffData> = {};
  isStored = false;
  importGate?: { entered: () => void; done: Promise<void> };
  away = false;
  exitGate: Promise<void> = Promise.resolve();
  ends = 0;

  constructor(turnState: string) {
    super();
    this.state = {
      turnState,
      sessionKey: 'sess',
      terminalId: 'pty',
      startedAt: 1_000,
    };
    this.before = async (outcome): Promise<void> => {
      if (outcome.kind === 'exited') await this.exitGate;
      if (this.away) throw daemonOutage();
      if (outcome.kind !== 'exited') return;
      this.ends += 1;
      this.state = { ...this.state, turnState: 'exited' };
    };
  }

  readonly import = async (
    params: Omit<CoreChatTerminalTranscriptImportParams, '_meta'>,
  ): Promise<CoreChatTerminalTranscriptImportResult> => {
    await Promise.resolve();
    if (this.away) throw daemonOutage();
    const gate = this.importGate;
    delete this.importGate;
    gate?.entered();
    await gate?.done;
    const imported = terminalImportedMessages(
      this.isStored
        ? {
            id: TARGET.chatId,
            title: '',
            createdAt: ACCEPTED,
            messages: [...this.messages],
          }
        : undefined,
      params.messages.map(({ id, role, timestamp, blocks }) => ({
        id,
        role,
        timestamp,
        blocks: blocks.flatMap((block): PersistedChatMessage['blocks'] =>
          block.type === 'text'
            ? [{ type: 'text' as const, text: block.text }]
            : block.type === 'turn_timer'
              ? [block]
              : [],
        ),
      })),
      {
        replayedFromStart: params.replayedFromStart,
        ...(params.fallbackTurnTimer && {
          fallbackTurnTimer: params.fallbackTurnTimer,
        }),
        ...(params.turnWindow && { turnWindow: params.turnWindow }),
      },
    );
    const turnDiffUserMessageId =
      params.turnDiff &&
      resolveTurnDiffUserMessageId(
        [...this.messages],
        imported.map(({ message }) => message),
        this.turnDiffs,
        params.turnWindow,
      );
    if (params.turnDiff && turnDiffUserMessageId)
      this.turnDiffs[turnDiffUserMessageId] = params.turnDiff;
    this.messages.splice(
      0,
      this.messages.length,
      ...imported
        .map(({ message }) => message)
        .reduce(appendUnique, [...this.messages]),
    );
    return {
      outcome: 'applied',
      imported: imported.map(({ message, kind }) => ({ id: message.id, kind })),
      turnDiff: !params.turnDiff
        ? 'none'
        : turnDiffUserMessageId
          ? 'matched'
          : 'unmatched',
      ...(turnDiffUserMessageId && { turnDiffUserMessageId }),
      roots: terminalRootTurns(this.messages).map((root) => ({ ...root })),
    };
  };
}

interface Told {
  readonly hasReport: boolean;
  readonly eventId: string;
  readonly sourceInputId: string;
  readonly disposition?: string;
}

type TerminalService = ReturnType<
  typeof ClaudeTerminalServiceModule.getClaudeTerminalSessionService
>;

interface Opened {
  readonly service: TerminalService;
  readonly record: { watcherObservations: object[] };
  readonly transcriptPath: string;
  readonly report: (event: object) => void;
  readonly told: Told[];
  readonly ends: () => string[];
  readonly exit: (exitCode: number | null) => void;
  readonly forgetTerminal: () => void;
  readonly reopenTerminal: () => void;
  readonly startApp: () => Promise<void>;
  readonly saved: () => Promise<unknown[]>;
  readonly notes: () => Promise<TerminalObservation[]>;
  readonly save: (notes: readonly Partial<Note>[]) => Promise<void>;
}

const STARTUP_MOCKS: Record<string, () => unknown> = {
  '../../lib/helper-process': () => ({ forkHelperProcess: jest.fn() }),
  '../../lib/interrupted-work-scan-message': () => ({
    interruptedWorkScanStartMessage: jest.fn(),
  }),
  '../../pipelines/execution-runtime': () => ({
    createElectronExecutionRuntime: (): unknown => ({
      executionsDir: 'unused',
    }),
  }),
  '../../pipelines/pipeline-install-intents': () => ({
    whenPipelineInstallsRecovered: jest.fn(),
  }),
  '../../pipelines/pipeline-owner-fence': () => ({
    configureDesktopPipelineOwnerFence: jest.fn(),
  }),
  '../../pipelines/pipeline-worker-dispatch': () => ({
    sweepOrphanedPipelinesThroughLocalWorker: jest.fn(),
  }),
  '../../pipelines/daemon-pipeline-route-context': () => ({
    resolvePipelineDaemonRoute: jest.fn(),
  }),
  '@canopy/execution-engine/pipelines/store': () => ({
    reconcileStoredPipelineIndex: jest.fn(),
  }),
};

async function withLeftTerminal(
  chat: LeftTerminal,
  note: Note,
  test: (opened: Opened) => Promise<void>,
  target: typeof TARGET = TARGET,
  bots: Bots = { isLabsReady: true },
  mocks: Record<string, () => unknown> = {},
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'can-9905-row161-'));
  const folderOf = (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): string => join(root, projectId, worktreeId, 'claude-terminal', chatId);
  const runtimeDir = folderOf(
    target.projectId,
    target.worktreeId,
    target.chatId,
  );
  const transcriptPath = join(runtimeDir, 'session.jsonl');
  const notesPath = `${runtimeDir}.watcher-observations.json`;
  await mkdir(runtimeDir, { recursive: true });
  await writeFile(
    transcriptPath,
    [
      {
        type: 'user',
        uuid: PROMPT,
        timestamp: ACCEPTED,
        message: { role: 'user', content: 'Build it' },
      },
      {
        type: 'assistant',
        uuid: 'answer-1',
        timestamp: ACCEPTED,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'On it.' }],
        },
      },
    ]
      .map((line) => `${JSON.stringify(line)}\n`)
      .join(''),
  );
  const observation = {
    address: {
      projectId: target.projectId,
      taskId: target.worktreeId,
      chatId: target.chatId,
    },
    evidence: { sourceOwner: null },
    acceptedAt: ACCEPTED,
    sourceInputId: PROMPT,
    sourceInputAcceptedAt: ACCEPTED,
    startsChat: false,
    transcriptPath,
    ...note,
  };
  await writeFile(
    notesPath,
    JSON.stringify({ version: 1, observations: [observation] }),
  );
  const notesModule = (): Promise<typeof TerminalNotesModule> =>
    import('../../integration/claude-terminal-transcript-sync');
  const told: Told[] = [];
  const watchers = {
    handleCanonicalChatStartedEvent: (): Promise<void> => Promise.resolve(),
    handleCanonicalChatTerminalEvent: (
      event: Omit<Told, 'hasReport'>,
    ): Promise<void> => {
      const turn = terminalRootTurns(chat.messages).find(
        ({ id }) => id === event.sourceInputId,
      );
      told.push({
        ...event,
        hasReport: turn?.turnCompleted === true && turn.visibleOutput,
      });
      return Promise.resolve();
    },
  };
  try {
    await withFlippedMain(
      chat,
      async () => {
        const { getClaudeTerminalSessionService } =
          await import('../../integration/claude-terminal-session-service');
        const service = getClaudeTerminalSessionService();
        const record = {
          ...target,
          sequence: 2,
          runtimeDir,
          transcriptPath,
          authToken: '',
          interfaceMode: 'claude-code',
          watcherRuntimeGeneration: 'sess',
          watcherObservations: [observation],
          state: {
            sessionKey: 'sess',
            sdkSessionId: 'sdk',
            terminalId: 'pty',
            turnState: 'running',
            startedAt: 1_000,
          },
        };
        Object.assign(service, {
          records: new Map([['p\0w\0c', record]]),
          recordsByTerminalId: new Map([['pty', record]]),
          recordDiagnostic: (): void => undefined,
        });
        const report = (event: object): void => {
          const handle: unknown = Reflect.get(service, 'handleTerminalEvent');
          if (typeof handle !== 'function')
            throw new Error('Expected the terminal event handler.');
          Reflect.apply(handle, service, [event]);
        };
        await test({
          service,
          record,
          transcriptPath,
          report,
          told,
          notes: async () =>
            (await notesModule()).readTerminalWatcherObservations(runtimeDir),
          save: async (notes) =>
            (await notesModule()).writeTerminalWatcherObservations(
              runtimeDir,
              notes.map((changed) => ({ ...observation, ...changed })),
            ),
          ends: () =>
            told.map(
              ({ sourceInputId, disposition }) =>
                `${sourceInputId}:${disposition}`,
            ),
          exit: (exitCode) =>
            report({
              type: 'exit',
              payload: {
                projectId: TARGET.projectId,
                worktreeId: TARGET.worktreeId,
                terminalId: 'pty',
                kind: 'claude-code',
                exitCode,
                signal: null,
              },
            }),
          forgetTerminal: () => {
            Object.assign(service, {
              records: new Map(),
              recordsByTerminalId: new Map(),
            });
          },
          reopenTerminal: () => {
            const again = {
              ...record,
              watcherRuntimeGeneration: 'sess-again',
              watcherObservations: [],
              state: { ...record.state, sessionKey: 'sess-again' },
            };
            Object.assign(service, { records: new Map([['p\0w\0c', again]]) });
          },
          startApp: async () => {
            const startup = await import('../../lib/interrupted-work-recovery');
            void startup.sweepInterruptedPipelinesAtStartup();
          },
          saved: async () => {
            const file: unknown = JSON.parse(await readFile(notesPath, 'utf8'));
            return (file as { observations: unknown[] }).observations;
          },
        });
        await service.shutdown().catch(() => undefined);
      },
      {
        ...STARTUP_MOCKS,
        '../../lib/paths': overriding('../../lib/paths', {
          isSameDataRoot: (): Promise<boolean> => Promise.resolve(true),
          getClaudeTerminalRuntimeDir: folderOf,
          getWorktreeAttachmentsDir: (): string => join(root, 'attachments'),
          getBotsRegistryFilePath: (): string => join(root, 'bots.json'),
        }),
        '../../lib/main-process-logging': overriding(
          '../../lib/main-process-logging',
          {
            logMainProcessWarn: (): void => undefined,
          },
        ),
        '../../app-advisor/watchers': overriding('../../app-advisor/watchers', {
          getAppAdvisorWatcherService: (): unknown => watchers,
        }),
        '../../lib/sidebar-items': overriding('../../lib/sidebar-items', {
          readAllSidebarItems: (): Promise<unknown> =>
            Promise.resolve({
              items: [
                {
                  id: TARGET.projectId,
                  type: 'single-repo',
                  worktrees: [{ uuid: TARGET.worktreeId }],
                },
              ],
              stale: false,
            }),
        }),
        '../../lib/cowork-work-entries-file': overriding(
          '../../lib/cowork-work-entries-file',
          {
            readWorkEntriesFile: (): Promise<unknown> =>
              Promise.resolve({ version: 1, entries: [] }),
          },
        ),
        '../../services/labs-experiments-runtime': overriding(
          '../../services/labs-experiments-runtime',
          {
            getLabsExperimentsService: (): unknown => ({
              getSnapshot: (): unknown => ({
                ready: bots.isLabsReady,
                experiments: [{ id: 'bots', enabled: bots.isLabsReady }],
              }),
              isExperimentEnabled: (id: string): boolean =>
                bots.isLabsReady && id === 'bots',
              onSnapshotChanged: (): (() => void) => () => undefined,
            }),
          },
        ),
        '../../bots/bot-entry-guard': overriding('../../bots/bot-entry-guard', {
          guardBotEntry: (): Promise<void> => Promise.resolve(),
        }),
        '../../canopy-runtime/daemon-chat-terminal-transcript-route':
          overriding(
            '../../canopy-runtime/daemon-chat-terminal-transcript-route',
            { importTerminalTranscriptOnDaemon: chat.import },
          ),
        '../../integration/desktop-integration-server': overriding(
          '../../integration/desktop-integration-server',
          {
            getDesktopIntegrationServer: (): unknown => ({
              unregisterCanopyWorktreeSessionRoute: (): void => undefined,
              unregisterMcpProxyRoutesForSession: (): void => undefined,
            }),
          },
        ),
        ...mocks,
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
  }
}

const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const QUIET_MS = 1_500;

async function firstTold({ told }: Opened, limitMs = 12_000): Promise<void> {
  const until = Date.now() + limitMs;
  while (told.length === 0 && Date.now() < until) await pause(20);
}

async function eventually(
  check: () => boolean | Promise<boolean>,
  limitMs = 5_000,
): Promise<void> {
  const until = Date.now() + limitMs;
  while (!(await check()) && Date.now() < until) await pause(20);
}

const RUNNING: Note = { id: 'note-1', runtimeGeneration: 'sess' };

type Arrival =
  | 'before'
  | 'while stopping'
  | 'import running'
  | 'unread'
  | 'late';

type Oddity = 'sent by the app' | 'clock set back' | 'other rows first';

interface StoppedTurn {
  readonly oddity?: Oddity;
  readonly isServiceOlder?: boolean;
  readonly stopped: Arrival;
  readonly next: Arrival;
  readonly isEndShown: boolean;
  readonly keepsDiff: boolean;
}

const spoken = (
  type: 'user' | 'assistant',
  uuid: string,
  at: number,
  text = uuid,
): object => ({
  type,
  uuid,
  timestamp: new Date(at).toISOString(),
  message: {
    role: type,
    content: type === 'user' ? text : [{ type: 'text', text }],
  },
});

const compacted = (uuid: string, at: number): object => ({
  ...spoken('user', uuid, at, 'A summary of the conversation so far.'),
  isCompactSummary: true,
  isVisibleInTranscriptOnly: true,
});

const ended = (uuid: string, at: number): object[] => [
  spoken('assistant', `${uuid}-answer`, at + 1),
  {
    type: 'system',
    subtype: 'turn_duration',
    uuid: `${uuid}-end`,
    durationMs: 1,
    timestamp: new Date(at + 2).toISOString(),
  },
];

const lines = (...rows: object[]): string =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join('');

const INTERRUPT_HINT = {
  type: 'interruptHint',
  payload: {
    projectId: TARGET.projectId,
    worktreeId: TARGET.worktreeId,
    terminalId: 'pty',
  },
};

const changes = (startTree: string): TurnDiffData => ({
  files: [],
  totalInsertions: 0,
  totalDeletions: 0,
  capturedAt: 1,
  treeRefs: [{ startTree, endTree: 'end' }],
});

function turnMocks(
  chat: LeftTerminal,
  {
    answer,
    captureEnd,
    evidence = (): Promise<void> => Promise.resolve(),
  }: {
    readonly answer: () => Promise<string>;
    readonly captureEnd: () => Promise<TurnDiffData | null>;
    readonly evidence?: () => Promise<void>;
  },
): Record<string, () => unknown> {
  let state: CoreClaudeTerminalState = {
    sessionKey: 'sess',
    sdkSessionId: 'sdk',
    terminalId: 'pty',
    turnState: 'running',
    startedAt: 1_000,
  };
  return {
    '../../canopy-runtime/daemon-claude-terminal-route': overriding(
      '../../canopy-runtime/daemon-claude-terminal-route',
      {
        admitObservedClaudeTerminalInterrupt: answer,
        admitClaudeTerminalInterrupt: (): Promise<string> =>
          Promise.resolve('interrupt'),
        transitionClaudeTerminal: (
          _scope: unknown,
          _sessionKey: string,
          _sequence: number,
          event: CoreClaudeTerminalEvent,
        ): Promise<CoreClaudeTerminalState> => {
          state = projectClaudeTerminalState(state, event) ?? state;
          return Promise.resolve(state);
        },
      },
    ),
    '../daemon-claude-terminal-chat-route': overriding(
      '../daemon-claude-terminal-chat-route',
      {
        readClaudeTerminalChatOnDaemon: (): Promise<unknown> => {
          const roots = terminalRootTurns(chat.messages);
          return Promise.resolve({
            chatStartedPending: false,
            chatStartedFired: true,
            roots: { count: roots.length, lastId: roots.at(-1)?.id },
          });
        },
      },
    ),
    '../../services/active-chat-input': overriding(
      '../../services/active-chat-input',
      {
        resolveCanonicalChatAddress: (): Promise<unknown> =>
          Promise.resolve({
            projectId: TARGET.projectId,
            taskId: TARGET.worktreeId,
            chatId: TARGET.chatId,
          }),
        captureChatWatcherEvidence: async (): Promise<unknown> => {
          await evidence();
          return { sourceOwner: null };
        },
      },
    ),
    '../../lib/turn-diff-capture': overriding('../../lib/turn-diff-capture', {
      captureTurnEndAndDiff: captureEnd,
    }),
  };
}

function serviceAt(
  chat: LeftTerminal,
  revision: number,
): Record<string, () => unknown> {
  const instruction = (
    _operation: string,
    params: Parameters<typeof chat.import>[0],
  ): Promise<unknown> =>
    revision < 2 && params.turnWindow
      ? Promise.reject(new Error('Unrecognized key: turnWindow'))
      : chat.import(params);
  return {
    '../../canopy-runtime/daemon-chat-terminal-transcript-route': overriding(
      '../../canopy-runtime/daemon-chat-terminal-transcript-route',
      {},
    ),
    '../../canopy-runtime/daemon-chat-session': overriding(
      '../../canopy-runtime/daemon-chat-session',
      {
        openDaemonChatSession: (): Promise<unknown> =>
          Promise.resolve({
            manifest: {
              schemaRevisions: new Map([
                ['core.chat.terminalTranscript.import', revision],
              ]),
            },
            instruction,
          }),
      },
    ),
  };
}

async function stopThenPrompt({
  oddity,
  isServiceOlder = false,
  stopped,
  next,
  isEndShown,
  keepsDiff,
}: StoppedTurn): Promise<void> {
  const chat = new LeftTerminal('running');
  chat.isStored = true;
  const answer = Promise.withResolvers<string>();
  const captured = [changes('stopped'), changes('next')];
  await withLeftTerminal(
    chat,
    RUNNING,
    async ({ service, record, transcriptPath, report, ends }) => {
      const startedAt = Date.now() - 30_000;
      const write = (...rows: object[]): Promise<void> =>
        appendFile(transcriptPath, lines(...rows));
      const others = oddity === 'other rows first';
      const writeStopped = (): Promise<void> =>
        write(
          ...(others
            ? [
                compacted('summary', startedAt - 500),
                spoken(
                  'user',
                  'shell',
                  startedAt - 400,
                  '<bash-input>ls</bash-input>',
                ),
                spoken(
                  'user',
                  'shell-output',
                  startedAt - 300,
                  '<bash-stdout>a</bash-stdout><bash-stderr></bash-stderr>',
                ),
              ]
            : []),
          spoken(
            'user',
            'stopped',
            startedAt - (oddity === 'sent by the app' ? 5_000 : 0),
          ),
          spoken('assistant', 'part', startedAt + 1),
        );
      const read = (): Promise<unknown> =>
        service.syncTranscriptForChat(TARGET);
      const settling = (): unknown => Reflect.get(record, 'interruptSettling');
      await writeFile(transcriptPath, '');
      Object.assign(record, {
        previousTurnEnd: {
          at: startedAt + (oddity === 'clock set back' ? 90_000 : -1_000),
          stopped: false,
        },
        turnDiffCaptureActive: true,
        watcherObservations: record.watcherObservations.map((entry) => ({
          ...entry,
          sourceInputId: others ? 'stopped' : undefined,
        })),
      });
      const { noteTerminalPrompt } =
        await import('../../remote-control/host/terminal-typing');
      if (oddity) {
        noteTerminalPrompt(TARGET, 'stopped', false, 'sess');
        Object.assign(record, {
          turnPrompts: [
            {
              at: startedAt + 1,
              submission: { sessionKey: 'sess', sequence: 1 },
              messageId: oddity === 'sent by the app' ? 'stopped' : undefined,
            },
          ],
        });
      }
      if (stopped !== 'late') await writeStopped();
      if (stopped === 'before') await read();

      report(INTERRUPT_HINT);
      expect(settling()).toBeDefined();
      await pause(5);
      noteTerminalPrompt(TARGET, 'next', false, 'sess');
      const nextAt = Date.now();
      if (next !== 'late') await write(spoken('user', 'next', nextAt));
      if (next === 'while stopping') await read();
      const entered = Promise.withResolvers<void>();
      const done = Promise.withResolvers<void>();
      let running: Promise<unknown> | undefined;
      if (next === 'import running') {
        chat.importGate = { entered: entered.resolve, done: done.promise };
        running = read();
        await entered.promise;
      }
      answer.resolve('interrupt');
      await eventually(() => captured.length === 1);
      await pause(50);
      done.resolve();
      await running;
      await eventually(() => settling() === undefined);
      expect(settling()).toBeUndefined();
      expect(
        terminalRootTurns(chat.messages).find(({ id }) => id === 'next')
          ?.turnCompleted ?? false,
      ).toBe(false);

      if (stopped === 'late') await writeStopped();
      if (next === 'late') await write(spoken('user', 'next', nextAt));
      await write(...ended('next', nextAt));
      Object.assign(record, { turnDiffCaptureActive: true });
      await pause(5);
      await service.markHookState({
        sessionKey: 'sess',
        hookEventName: 'Stop',
        hookPayload: {},
      });
      await eventually(() => ends().length === 2);
      expect(ends()).toEqual(['stopped:interrupted', 'next:completed']);
      expect(chat.turnDiffs).toEqual({
        ...(keepsDiff && { stopped: changes('stopped') }),
        ...(!isServiceOlder && { next: changes('next') }),
      });
      expect(
        terminalRootTurns(chat.messages).map(({ id, turnCompleted }) => [
          id,
          turnCompleted,
        ]),
      ).toEqual([
        ...(others
          ? [
              ['summary', false],
              ['shell', false],
              ['shell-output', false],
            ]
          : []),
        ['stopped', isEndShown],
        ['next', true],
      ]);
    },
    TARGET,
    { isLabsReady: true },
    {
      ...turnMocks(chat, {
        answer: () => answer.promise,
        captureEnd: () => Promise.resolve(captured.shift() ?? null),
      }),
      ...(isServiceOlder && serviceAt(chat, 1)),
    },
  );
}

type SecondStop = 'collecting its changes' | 'telling its watchers';

async function stopTwice(during: SecondStop): Promise<void> {
  const chat = new LeftTerminal('running');
  chat.isStored = true;
  const answer = Promise.withResolvers<string>();
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const held = async (): Promise<void> => {
    entered.resolve();
    await released.promise;
  };
  const captured = [changes('stopped')];
  await withLeftTerminal(
    chat,
    RUNNING,
    async ({ service, record, transcriptPath, report }) => {
      const startedAt = Date.now() - 30_000;
      await writeFile(
        transcriptPath,
        lines(
          spoken('user', 'stopped', startedAt),
          spoken('assistant', 'part', startedAt + 1),
        ),
      );
      Object.assign(record, {
        previousTurnEnd: { at: startedAt - 1_000, stopped: false },
        turnDiffCaptureActive: true,
      });
      await service.syncTranscriptForChat(TARGET);
      report(INTERRUPT_HINT);
      await pause(5);
      const { noteTerminalPrompt } =
        await import('../../remote-control/host/terminal-typing');
      noteTerminalPrompt(TARGET, 'next', false, 'sess');
      await appendFile(
        transcriptPath,
        lines(spoken('user', 'next', Date.now())),
      );
      answer.resolve('interrupt');
      await entered.promise;
      await pause(5);
      await service.interrupt(TARGET);
      released.resolve();
      await eventually(() => Object.keys(chat.turnDiffs).length > 0);
      expect(chat.turnDiffs).toEqual({ stopped: changes('stopped') });
      expect(
        terminalRootTurns(chat.messages).map(({ id, turnCompleted }) => [
          id,
          turnCompleted,
        ]),
      ).toEqual([
        ['stopped', false],
        ['next', true],
      ]);
    },
    TARGET,
    { isLabsReady: true },
    turnMocks(chat, {
      answer: () => answer.promise,
      captureEnd: async () => {
        const taken = captured.shift() ?? null;
        if (during === 'collecting its changes') await held();
        return taken;
      },
      ...(during === 'telling its watchers' && { evidence: held }),
    }),
  );
}

interface PlainStop {
  readonly revision: number;
  readonly compacts: boolean;
}

async function stopAlone({ revision, compacts }: PlainStop): Promise<void> {
  const chat = new LeftTerminal('running');
  chat.isStored = true;
  const captured = [changes('stopped'), changes('next')];
  await withLeftTerminal(
    chat,
    RUNNING,
    async ({ service, record, transcriptPath, report }) => {
      const startedAt = Date.now() - 30_000;
      await writeFile(
        transcriptPath,
        lines(
          spoken('user', 'stopped', startedAt),
          spoken('assistant', 'part', startedAt + 1),
          ...(compacts ? [compacted('again', startedAt + 100)] : []),
        ),
      );
      Object.assign(record, {
        previousTurnEnd: { at: startedAt - 1_000, stopped: false },
        turnDiffCaptureActive: true,
      });
      await service.syncTranscriptForChat(TARGET);
      const settling = (): unknown => Reflect.get(record, 'interruptSettling');
      report(INTERRUPT_HINT);
      expect(settling()).toBeDefined();
      await eventually(() => settling() === undefined);
      expect(chat.turnDiffs).toEqual({ stopped: changes('stopped') });
      const rows = [
        ['stopped', !compacts],
        ...(compacts ? [['again', true]] : []),
      ];
      const roots = (): unknown[] =>
        terminalRootTurns(chat.messages).map(({ id, turnCompleted }) => [
          id,
          turnCompleted,
        ]);
      expect(roots()).toEqual(rows);

      await pause(5);
      const { noteTerminalPrompt } =
        await import('../../remote-control/host/terminal-typing');
      noteTerminalPrompt(TARGET, 'next', false, 'sess');
      const nextAt = Date.now();
      await appendFile(
        transcriptPath,
        lines(spoken('user', 'next', nextAt), ...ended('next', nextAt)),
      );
      Object.assign(record, { turnDiffCaptureActive: true });
      await pause(5);
      await service.markHookState({
        sessionKey: 'sess',
        hookEventName: 'Stop',
        hookPayload: {},
      });
      expect(chat.turnDiffs).toEqual({
        stopped: changes('stopped'),
        next: changes('next'),
      });
      expect(roots()).toEqual([...rows, ['next', true]]);
    },
    TARGET,
    { isLabsReady: true },
    {
      ...turnMocks(chat, {
        answer: () => Promise.resolve('interrupt'),
        captureEnd: () => Promise.resolve(captured.shift() ?? null),
      }),
      ...serviceAt(chat, revision),
    },
  );
}

export function registerClaudeTerminalWatcherRecoveryGolden(): void {
  describe('CAN-9909: a Claude terminal turn stopped just before the next prompt, over a real import', () => {
    it.each<[string, StoppedTurn]>([
      [
        'the import after the stop brings in the next message',
        {
          stopped: 'before',
          next: 'unread',
          isEndShown: true,
          keepsDiff: true,
        },
      ],
      [
        'the import after the stop brings in both messages',
        {
          stopped: 'unread',
          next: 'unread',
          isEndShown: true,
          keepsDiff: true,
        },
      ],
      [
        'the next message was already saved when the stop was answered',
        {
          stopped: 'before',
          next: 'while stopping',
          isEndShown: false,
          keepsDiff: true,
        },
      ],
      [
        'another import was bringing in the next message',
        {
          stopped: 'before',
          next: 'import running',
          isEndShown: false,
          keepsDiff: true,
        },
      ],
      [
        'the next message is written only later',
        { stopped: 'unread', next: 'late', isEndShown: true, keepsDiff: true },
      ],
      [
        'neither message was written yet, so the stopped one keeps no changes',
        { stopped: 'late', next: 'late', isEndShown: false, keepsDiff: false },
      ],
      [
        'the app sent the stopped message before that turn began',
        {
          oddity: 'sent by the app',
          stopped: 'before',
          next: 'unread',
          isEndShown: true,
          keepsDiff: true,
        },
      ],
      [
        'the clock was set back since the turn before',
        {
          oddity: 'clock set back',
          stopped: 'before',
          next: 'unread',
          isEndShown: true,
          keepsDiff: true,
        },
      ],
      [
        'a summary and a shell command stand before the stopped message',
        {
          oddity: 'other rows first',
          stopped: 'before',
          next: 'unread',
          isEndShown: true,
          keepsDiff: true,
        },
      ],
    ])(
      'gives each message its own file changes, end and watcher report when %s',
      async (_when, turn) => {
        await stopThenPrompt(turn);
      },
      120_000,
    );

    it('gives no message the file changes of another when an older background service can not place them', async () => {
      await stopThenPrompt({
        isServiceOlder: true,
        stopped: 'before',
        next: 'unread',
        isEndShown: false,
        keepsDiff: false,
      });
    }, 120_000);

    it.each<SecondStop>(['collecting its changes', 'telling its watchers'])(
      'keeps the file changes of a stopped message on it when the next one is stopped too while the first stop is still %s',
      async (during) => {
        await stopTwice(during);
      },
      120_000,
    );

    it.each<[string, PlainStop]>([
      [
        'an older background service that can not place them',
        { revision: 1, compacts: false },
      ],
      [
        'this background service, after Claude compacted during the turn',
        { revision: 2, compacts: true },
      ],
    ])(
      'shows the file changes and end of a message stopped with no prompt after it, and of the turn that follows, with %s',
      async (_service, stop) => {
        await stopAlone(stop);
      },
      120_000,
    );
  });

  describe('CAN-9905: who hears of a closed Claude terminal, with every chat row on core-daemon', () => {
    it.each([
      [0, 'interrupted'],
      [1, 'error'],
      [null, 'error'],
    ] as const)(
      'tells once of the turn a terminal was running when it exited with %s, after its end was recorded',
      async (exitCode, disposition) => {
        const chat = new LeftTerminal('running');
        let record: () => void = () => undefined;
        chat.exitGate = new Promise((resolve) => {
          record = resolve;
        });
        await withLeftTerminal(chat, RUNNING, async (opened) => {
          opened.exit(exitCode);
          await pause(QUIET_MS);
          expect(opened.ends()).toEqual([]);
          record();
          await firstTold(opened);
          expect(opened.ends()).toEqual([`${PROMPT}:${disposition}`]);
          expect(opened.told[0]?.hasReport).toBe(true);
          expect(chat.ends).toBe(1);
          await pause(QUIET_MS);
          expect(opened.ends()).toHaveLength(1);
          await expect(opened.saved()).resolves.toEqual([]);
        });
      },
      120_000,
    );

    it('tells of an exit core-daemon missed once it is back, and never as finished', async () => {
      const chat = new LeftTerminal('running');
      chat.away = true;
      await withLeftTerminal(chat, RUNNING, async (opened) => {
        opened.exit(1);
        await pause(QUIET_MS);
        expect(opened.ends()).toEqual([]);
        await expect(opened.saved()).resolves.toHaveLength(1);
        chat.away = false;
        await firstTold(opened);
        expect(opened.ends()).toEqual([`${PROMPT}:error`]);
      });
    }, 120_000);

    it('tells of a turn an earlier app run left once its end is recorded, and not while the chat can not be read or still reads as running', async () => {
      const chat = new LeftTerminal('running');
      chat.away = true;
      const note: Note = { ...RUNNING, runtimeGeneration: 'an-earlier-run' };
      await withLeftTerminal(chat, note, async (opened) => {
        opened.forgetTerminal();
        await opened.startApp();
        await pause(QUIET_MS);
        expect(opened.ends()).toEqual([]);
        chat.away = false;
        await pause(2_500);
        expect(opened.ends()).toEqual([]);
        await expect(opened.saved()).resolves.toHaveLength(1);
        chat.state = { ...chat.state, turnState: 'exited' };
        await firstTold(opened);
        expect(opened.ends()).toEqual([`${PROMPT}:interrupted`]);
        await eventually(async () => (await opened.saved()).length === 0);
        await expect(opened.saved()).resolves.toEqual([]);
      });
    }, 120_000);

    it("tells of a turn an earlier app run left in a chat of the Orchestrator's own home, which no list of tasks holds", async () => {
      const note: Note = { ...RUNNING, runtimeGeneration: 'an-earlier-run' };
      await withLeftTerminal(
        new LeftTerminal('exited'),
        note,
        async (opened) => {
          opened.forgetTerminal();
          await opened.startApp();
          await firstTold(opened);
          expect(opened.ends()).toEqual([`${PROMPT}:interrupted`]);
        },
        {
          projectId: APP_ADVISOR_PROJECT_ID,
          worktreeId: BOT_PRIMARY_SCOPE_ID,
          chatId: 'home-chat',
        },
      );
    }, 120_000);

    it('leaves the notes to a terminal opened again before the exit was saved', async () => {
      const chat = new LeftTerminal('running');
      const recorded = Promise.withResolvers<void>();
      chat.exitGate = recorded.promise;
      const saving = Promise.withResolvers<void>();
      const slow = Promise.withResolvers<void>();
      let isFirstSave = true;
      const { writeFileAtomically } =
        jest.requireActual<typeof AtomicFileModule>(ATOMIC_FILE);
      await withLeftTerminal(
        chat,
        RUNNING,
        async (opened) => {
          opened.exit(1);
          await saving.promise;
          opened.reopenTerminal();
          const found = opened.notes();
          const newer = opened.save([
            { id: 'note-2', runtimeGeneration: 'sess-again' },
          ]);
          await pause(200);
          slow.resolve();
          await expect(found).resolves.toEqual([
            expect.objectContaining({
              id: 'note-1',
              terminalAt: expect.any(String) as unknown,
            }),
          ]);
          await newer;
          await pause(200);
          const reopened = [
            expect.objectContaining({
              id: 'note-2',
              runtimeGeneration: 'sess-again',
            }),
          ];
          await expect(opened.saved()).resolves.toEqual(reopened);
          recorded.resolve();
          await pause(QUIET_MS);
          await expect(opened.saved()).resolves.toEqual(reopened);
        },
        TARGET,
        { isLabsReady: true },
        {
          [ATOMIC_FILE]: overriding(ATOMIC_FILE, {
            writeFileAtomically: async (
              ...write: Parameters<typeof writeFileAtomically>
            ): Promise<void> => {
              if (
                isFirstSave &&
                write[0].endsWith('.watcher-observations.json')
              ) {
                isFirstSave = false;
                saving.resolve();
                await slow.promise;
              }
              await writeFileAtomically(...write);
            },
          }),
        },
      );
    }, 120_000);

    it('reports no turn twice when the exit, a repeat of it and the next start all find it', async () => {
      const chat = new LeftTerminal('running');
      await withLeftTerminal(chat, RUNNING, async (opened) => {
        opened.exit(1);
        opened.exit(0);
        await opened.startApp();
        await firstTold(opened);
        await opened.startApp();
        await pause(2 * QUIET_MS);
        expect(opened.ends()).toEqual([`${PROMPT}:error`]);
      });
    }, 120_000);
  });
}
