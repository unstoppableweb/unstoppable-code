/**
 * CAN-4475 R0-F4 on the in-app host (CAN-7176): chat turns interrupted by a
 * desktop quit are recorded for Resume, against the real interruption
 * registry and resume queue files. A quit records each interrupted chat once
 * as `app_shutdown` and keeps every existing usage and authentication
 * reason. Recovery holds even if quit teardown never finishes: the next
 * launch, composed as production composes it, finds the turn's durable
 * running marker in chat storage and leaves exactly one `app_shutdown` entry
 * for the chat. Pipeline runs are not chat interruptions: the quit leaves a
 * queued pipeline resume byte-identical.
 */
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE,
  type PersistedChatTab,
  type ResumeQueueSnapshot,
  type UsageLimitedChatEntry,
} from '@canopy/desktop-shared/types';
import type { AgentModelDefinition } from '@canopy/execution-engine/types/agent-models';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type { AgentSession } from '@canopy/core-runtime/node/agent/session';
import type * as SessionManagerModule from '@canopy/desktop-shared/node/agent/session/session-manager';
import {
  buildSessionKey,
  destroyAllSessions,
} from '@canopy/core-runtime/node/agent/session';
import {
  markTurnActive,
  registerSession,
} from '@canopy/desktop-shared/node/agent/session/session-manager';
import type * as RegistryModule from '../lib/usage-limited-chats-registry';
import {
  readUsageLimitedChats,
  recordInterruptedChats,
} from '../lib/usage-limited-chats-registry';
import type * as PathsModule from '../lib/paths';
import { getResumeQueueFilePath } from '../lib/paths';
import { getChatQueueService } from '../services/chat-queue-service';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ChatStateService } from '../services/chat-state-service';
import type { DeltaJournalBoundary } from '../lib/chat-delta-journal/writer';
import {
  FORMATS,
  RECORD,
  STEPS,
  crashCases,
  delegationCrashCases,
  delegationReferenceStates,
  expectCoverage,
  expectCrashImage,
  expectDelegationCoverage,
  expectDelegationCrashImage,
  expectKilledImage,
  keptCrashCases,
  killedCrashCases,
  killedProof,
  gate,
  observe,
  observeJournalSyncs,
  openAt,
  referenceStates,
  scope as r0Scope,
  settledYet,
  useR0Root,
  type DelegationObserved,
  type Format,
  type Gate,
  type Observed,
} from './helpers/chat-r0-commit-workload';
import {
  CHILD_PRELOAD,
  childWriterHost,
  electronBinarySnapshot,
  liveChildGroups,
  reapChildWriters,
  socketPathFor,
  startChildWriter,
} from './helpers/chat-writer-child';
import type * as ChatStateModule from '../services/chat-state-service';
import type { ChatStateServiceOptions } from '../services/chat-state-service';
import type * as RepositoryModule from '../services/chat-state-v2-repository';
import { ResumeQueueStorage } from '../services/resume-queue-storage';
import type * as ResumeQueueRouteModule from '../canopy-runtime/daemon-resume-queue-route';
import type { CoreAgentResumeQueueSnapshot } from '@canopy/protocol/canopy-core';
import {
  ChatDeltaJournalWriter,
  promoteToDeltaJournal,
} from '../lib/chat-delta-journal/writer';
import {
  CHAT_SCOPE_WRITER_LOCKS_DIRECTORY,
  ChatScopeWriterLockError,
  acquireChatScopeWriterLock,
  chatScopeWriterLockPath,
  holdsChatScopeWriterLock,
  releaseChatScopeWriterLock,
  removeChatScopeWriterLock,
} from '../lib/chat-delta-journal/writer-lock';
import { CHAT_STORAGE_WRITER_NAMESPACES } from '../lib/chat-writer-authority';
import { ChatStorageV2 } from '../lib/chat-storage-v2';
import {
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  readPopulatedCache,
  treeDigests,
} from './helpers/chat-delta-journal-harness';

jest.mock('../services/attention-tracker', () => ({
  getAttentionTracker: (): { mark: () => void; clear: () => void } => ({
    mark: (): void => undefined,
    clear: (): void => undefined,
  }),
}));

jest.setTimeout(60_000);

const scope = { projectId: 'project', worktreeId: 'worktree' };
let root: string;
const previousDataDir = process.env.CANOPY_DATA_DIR;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'r0-quit-resume-'));
  process.env.CANOPY_DATA_DIR = root;
  resetResolvedCanopyDataDirForTests();
});

afterEach(async () => {
  getChatQueueService().resetForTests();
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  resetResolvedCanopyDataDirForTests();
  await rm(root, { recursive: true, force: true });
});

describe('CAN-4475 R0 qualification evidence (CAN-7176)', () => {
  describe('R0-F1 acknowledgement', () => {
    const scope = r0Scope;
    // Real syncs dominate case time (CAN-6971).
    const timeoutMs = 60_000;

    const root = useR0Root();
    const formats = Object.keys(FORMATS) as Format[];

    it.each(formats)(
      'R0-F1 repository (%s): every acknowledged commit follows a completed fsync of its journal file',
      async (format) => {
        const events: string[] = [];
        observeJournalSyncs(events);
        const repository = openAt(join(root(), 'fsync'), format);
        for (const step of STEPS) {
          const before = events.length;
          await repository.transact(scope, step.mutations, step.options);
          events.push(`acknowledged:${step.id}`);
          expect(events.slice(before, -1)).toContain('journal-synced');
        }
      },
      timeoutMs,
    );

    it.each(formats)(
      'R0-F1 repository (%s): a commit held at record-written or record-synced has not resolved',
      async (format) => {
        const held = new Map<DeltaJournalBoundary, Gate>();
        const reached = new Map<DeltaJournalBoundary, Gate>();
        let watching = false;
        const repository = openAt(
          join(root(), 'ack'),
          format,
          async (point) => {
            if (!watching) return;
            reached.get(point)?.open();
            await held.get(point)?.wait;
          },
        );
        await repository.transact(scope, STEPS[0].mutations, STEPS[0].options);

        for (const point of RECORD) {
          held.set(point, gate());
          reached.set(point, gate());
        }
        watching = true;
        const commit = repository.transact(
          scope,
          STEPS[1].mutations,
          STEPS[1].options,
        );
        await reached.get('record-written')?.wait;
        expect(await settledYet(commit)).toBe(false);
        held.get('record-written')?.open();
        await reached.get('record-synced')?.wait;
        expect(await settledYet(commit)).toBe(false);
        held.get('record-synced')?.open();
        expect((await commit).revision).toBe(2);
      },
      timeoutMs,
    );

    it(
      'R0-F1 group commit (format 4): records queued behind a sync settle only after their own batch is synced, in revision order',
      async () => {
        const resolved: number[] = [];
        let hold: Gate | undefined;
        const held = gate();
        let syncs = 0;
        const repository = openAt(
          join(root(), 'group'),
          'format 4',
          async (point) => {
            if (point === 'record-written' && hold) {
              const current = hold;
              hold = undefined;
              held.open();
              await current.wait;
            }
            if (point === 'record-synced') syncs += 1;
          },
        );
        await repository.transact(scope, STEPS[0].mutations, STEPS[0].options);
        await repository.transact(scope, STEPS[1].mutations, STEPS[1].options);
        syncs = 0;

        const release = gate();
        hold = release;
        const commits = [
          repository.transact(scope, STEPS[2].mutations, STEPS[2].options),
        ];
        await held.wait;
        commits.push(
          repository.transact(scope, STEPS[3].mutations, STEPS[3].options),
          repository.transact(scope, STEPS[4].mutations, STEPS[4].options),
        );
        commits.forEach(
          (commit, index) => void commit.then(() => resolved.push(index)),
        );
        for (const commit of commits)
          expect(await settledYet(commit)).toBe(false);
        release.open();
        const revisions = (await Promise.all(commits)).map(
          (commit) => commit.revision,
        );
        expect(revisions).toEqual([3, 4, 5]);
        expect(resolved).toEqual([0, 1, 2]);
        expect(syncs).toBeGreaterThanOrEqual(2);
      },
      timeoutMs,
    );

    it(
      'R0-F1 service (format 4): the command result and its published change follow the sync, and a retried command returns its receipt without applying again',
      async () => {
        const order: string[] = [];
        const hold = gate();
        const reached = gate();
        let watching = false;
        const repository = openAt(
          join(root(), 'service'),
          'format 4',
          async (point) => {
            if (!watching) return;
            order.push(point);
            if (point === 'record-written') {
              reached.open();
              await hold.wait;
            }
          },
        );
        let ids = 0;
        const service = new ChatStateService({
          repository,
          now: (): number => 1_786_104_000_000,
          createId: (): string => `event-${(ids += 1)}`,
          dispatch: (): Promise<void> => Promise.resolve(),
          onInputPickup: (): Promise<void> => Promise.resolve(),
          authorizeSend: (): Promise<void> => Promise.resolve(),
          approvePlanReview: (): Promise<boolean> => Promise.resolve(true),
          withPlanReviewRevision: async <T>(
            _request: unknown,
            commit: () => Promise<T>,
          ): Promise<{ accepted: true; result: T }> => ({
            accepted: true,
            result: await commit(),
          }),
          cleanupSession: (): Promise<void> => Promise.resolve(),
          recordDiagnostic: (): void => undefined,
        });
        const created = await service.command({
          schemaVersion: 1,
          commandId: 'create',
          ...scope,
          command: {
            type: 'chat.create_tab',
            tabId: 'chat',
            title: 'Chat',
            providerType: 'claude',
            model: 'claude-opus-4-6',
          },
        });
        expect(created.outcome).toBe('applied');
        service.subscribe((event) => {
          if (event.projectId === scope.projectId)
            order.push(`published:${event.revision}`);
        });

        watching = true;
        const envelope = {
          schemaVersion: 1 as const,
          commandId: 'cmd-unread',
          ...scope,
          command: {
            type: 'chat.mark_unread' as const,
            chatId: 'chat',
            manual: true as const,
          },
        };
        const command = service.command(envelope);
        await reached.wait;
        expect(await settledYet(command)).toBe(false);
        expect(order.some((entry) => entry.startsWith('published:'))).toBe(
          false,
        );
        hold.open();
        const result = await command;
        order.push(`acknowledged:${result.revision}`);
        expect(result.outcome).toBe('applied');
        const synced = order.indexOf('record-synced');
        expect(synced).toBeGreaterThanOrEqual(0);
        expect(order.indexOf(`published:${result.revision}`)).toBeGreaterThan(
          synced,
        );
        expect(
          order.indexOf(`acknowledged:${result.revision}`),
        ).toBeGreaterThan(synced);

        const retried = await service.command(envelope);
        expect(retried).toMatchObject({
          commandId: 'cmd-unread',
          revision: result.revision,
          outcome: 'already_applied',
        });
        expect(await repository.getRevision(scope)).toBe(result.revision);
      },
      timeoutMs,
    );
  });

  // The child writer listens on a Unix socket path and signals its process
  // group, neither of which exists on Windows.
  const posixDescribe = process.platform === 'win32' ? describe.skip : describe;

  posixDescribe('R0-F1 child writer', () => {
    const scope = r0Scope;
    // A child cold-starts in about 11 s (its loader transpiles the main graph)
    // and in about 4 s once its cache is warm, but several times slower on a
    // contended CI shard. The budget only bounds a hang; the helper's hard
    // timeout must stay above it.
    const timeoutMs = 120_000;

    const root = useR0Root();
    let expected: Observed[] | undefined;

    // The child mocks electron: this proves the repository and journal under
    // SIGKILL, not Electron's own process. The daemon writer's pass closes that.
    const electronBefore = electronBinarySnapshot();

    afterEach(async () => {
      await reapChildWriters();
    });

    afterAll(() => {
      expect(liveChildGroups()).toEqual([]);
      expect(electronBinarySnapshot()).toEqual(electronBefore);
    });

    it(
      'R0-F1 child writer: the preload refuses the electron package before it loads',
      async () => {
        // A stand-in package that only records being loaded, so a broken guard
        // fails this test without the real package being reached or unpacked.
        const fake = join(root(), 'fake');
        const marker = join(root(), 'fake-electron-loaded');
        await mkdir(join(fake, 'node_modules', 'electron'), {
          recursive: true,
        });
        await writeFile(
          join(fake, 'node_modules', 'electron', 'index.js'),
          "require('node:fs').writeFileSync(process.env.R0_FAKE_ELECTRON_MARKER, 'loaded');\n",
        );
        const result = spawnSync(
          process.execPath,
          ['--import', CHILD_PRELOAD, '-e', "require('electron/index.js')"],
          {
            cwd: fake,
            encoding: 'utf8',
            env: { ...process.env, R0_FAKE_ELECTRON_MARKER: marker },
          },
        );
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(
          'The child chat writer refuses the real electron package',
        );
        expect(existsSync(marker)).toBe(false);
      },
      timeoutMs,
    );

    it.each(['install.js', 'cli.js'])(
      'R0-F1 child writer: the preload refuses the electron package %s before it loads',
      async (file) => {
        const fake = join(root(), 'fake');
        const marker = join(root(), 'fake-electron-loaded');
        await mkdir(join(fake, 'node_modules', 'electron'), {
          recursive: true,
        });
        await writeFile(
          join(fake, 'node_modules', 'electron', file),
          "require('node:fs').writeFileSync(process.env.R0_FAKE_ELECTRON_MARKER, 'loaded');\n",
        );
        const result = spawnSync(
          process.execPath,
          ['--import', CHILD_PRELOAD, '-e', `require('electron/${file}')`],
          {
            cwd: fake,
            encoding: 'utf8',
            env: { ...process.env, R0_FAKE_ELECTRON_MARKER: marker },
          },
        );
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(
          'The child chat writer refuses the real electron package',
        );
        expect(existsSync(marker)).toBe(false);
      },
      timeoutMs,
    );

    it(
      'R0-F1 child writer: a socket path over the macOS limit fails with a clear error',
      () => {
        expect(() => socketPathFor(join('/', 'x'.repeat(120)))).toThrow(
          /over the macOS limit of 103/,
        );
      },
      timeoutMs,
    );

    it.each(['record-written', 'record-synced'])(
      'R0-F1 child writer killed at %s, before its reply: the command is never acknowledged, the reopened scope holds it once, and a same-key retry is already applied',
      async (boundary) => {
        expected ??= await referenceStates(
          join(root(), 'reference'),
          'format 4',
        );
        const at = join(root(), 'w');
        const writer = await startChildWriter({
          root: at,
          socketDirectory: root(),
          pauseStep: 'send',
          pauseAt: boundary,
        });
        expect(await writer.send(0)).toEqual({
          step: 0,
          revision: 1,
          applied: true,
        });
        const send = writer.send(1);
        send.catch(() => undefined);
        expect(await writer.paused).toBe(boundary);
        await writer.kill();
        await expect(send).rejects.toThrow(/without replying|exited/);

        // The record's bytes reached the file before the kill, so they survive
        // the process: durable on reopen, though never acknowledged.
        const reopened = openAt(at, 'format 4');
        expect(await observe(reopened)).toEqual(expected[2]);
        const retry = await reopened.transact(
          scope,
          STEPS[1].mutations,
          STEPS[1].options,
        );
        expect(retry.applied).toBe(false);
        expect(retry.revision).toBe(2);
        expect(await observe(reopened)).toEqual(expected[2]);
      },
      timeoutMs,
    );

    it(
      'R0-F1 child writer killed after its reply: the reopened scope is at the acknowledged revision',
      async () => {
        expected ??= await referenceStates(
          join(root(), 'reference'),
          'format 4',
        );
        const at = join(root(), 'w');
        const writer = await startChildWriter({
          root: at,
          socketDirectory: root(),
        });
        await writer.send(0);
        const reply = await writer.send(1);
        expect(reply).toEqual({ step: 1, revision: 2, applied: true });
        await writer.kill();

        const reopened = openAt(at, 'format 4');
        const state = await observe(reopened);
        expect(state).toEqual(expected[reply.revision]);
        expect(state.receiptRevision).toBe(reply.revision);
      },
      timeoutMs,
    );

    // CAN-6995: one chat writer per scope across processes. The child holds
    // the scope's writer lock from its first commit; another process's writer
    // fails WRITER_UNAVAILABLE having written nothing, and a SIGKILL releases
    // the lock with the process, so the next writer recovers the scope.
    it(
      'CAN-6995 single writer: while the child writer is paused mid-write, a second process refuses typed and changes no byte; after the kill it recovers the command once',
      async () => {
        expected ??= await referenceStates(
          join(root(), 'reference'),
          'format 4',
        );
        const at = join(root(), 'w');
        const writer = await startChildWriter({
          root: at,
          socketDirectory: root(),
          pauseStep: 'send',
          pauseAt: 'record-written',
        });
        await writer.send(0);
        const send = writer.send(1);
        send.catch(() => undefined);
        expect(await writer.paused).toBe('record-written');
        const held = await treeDigests(at, outsideWriterLocks);

        // This test process is the second writer.
        const contender = openAt(at, 'format 4');
        const refused = await contender
          .transact(scope, STEPS[2].mutations, STEPS[2].options)
          .then(
            () => undefined,
            (error: unknown) => error,
          );
        expect(writerLockCode(refused)).toBe('WRITER_UNAVAILABLE');
        expect(await treeDigests(at, outsideWriterLocks)).toEqual(held);
        await contender.drainAll().catch(() => undefined);

        await writer.kill();
        await expect(send).rejects.toThrow(/without replying|exited/);
        const reopened = openAt(at, 'format 4');
        expect(await observe(reopened)).toEqual(expected[2]);
        const retry = await reopened.transact(
          scope,
          STEPS[1].mutations,
          STEPS[1].options,
        );
        expect(retry).toMatchObject({ applied: false, revision: 2 });
      },
      timeoutMs,
    );

    it(
      'CAN-6995 single writer: while this process holds the scope, a child writer dies without writing a byte',
      async () => {
        const at = join(root(), 'w');
        const holder = openAt(at, 'format 4');
        await holder.transact(scope, STEPS[0].mutations, STEPS[0].options);
        // The first commit took the scope's lock for this process.
        const scopes = await scopeDirectoriesUnder(at);
        expect(scopes).toHaveLength(1);
        expect(await holdsChatScopeWriterLock(String(scopes[0]))).toBe(true);
        const before = await treeDigests(at, outsideWriterLocks);
        const writer = await startChildWriter({
          root: at,
          socketDirectory: root(),
        });
        await expect(writer.send(1)).rejects.toThrow(
          /WRITER_UNAVAILABLE|Another process is writing|without replying|exited/,
        );
        await writer.kill();
        expect(await treeDigests(at, outsideWriterLocks)).toEqual(before);
        const commit = await holder.transact(
          scope,
          STEPS[1].mutations,
          STEPS[1].options,
        );
        expect(commit).toMatchObject({ applied: true, revision: 2 });
      },
      timeoutMs,
    );
  });

  describe('R0-F2 crash boundaries (format 3)', () => {
    // Real syncs dominate case time (CAN-6971).
    const timeoutMs = 60_000;

    const root = useR0Root();
    let expected: Observed[] | undefined;

    it(
      'R0-F2 coverage (format 3): the workload reaches every crashed boundary at its step',
      async () => {
        await expectCoverage(join(root(), 'coverage'), 'format 3');
      },
      timeoutMs,
    );

    it.each(crashCases('format 3'))(
      'R0-F2 $format $step at $boundary ($image): acknowledged commands survive; in-flight is all or nothing; reopen is stable; retry converges',
      async (crash) => {
        expected ??= await referenceStates(
          join(root(), 'reference'),
          'format 3',
        );
        await expectCrashImage(root(), crash, expected);
      },
      timeoutMs,
    );
  });

  describe('R0-F2 crash boundaries (format 4)', () => {
    // Real syncs dominate case time (CAN-6971).
    const timeoutMs = 60_000;

    const root = useR0Root();
    let expected: Observed[] | undefined;

    it(
      'R0-F2 coverage (format 4): the workload reaches every crashed boundary at its step',
      async () => {
        await expectCoverage(join(root(), 'coverage'), 'format 4');
      },
      timeoutMs,
    );

    it.each(crashCases('format 4'))(
      'R0-F2 $format $step at $boundary ($image): acknowledged commands survive; in-flight is all or nothing; reopen is stable; retry converges',
      async (crash) => {
        expected ??= await referenceStates(
          join(root(), 'reference'),
          'format 4',
        );
        await expectCrashImage(root(), crash, expected);
      },
      timeoutMs,
    );
  });

  posixDescribe('R0-F2 child writer SIGKILLed at a boundary (format 4)', () => {
    // As the R0-F1 child writer: the budget only bounds a hang, and the
    // helper's hard timeout stays above it.
    const timeoutMs = 120_000;

    const root = useR0Root();
    let expected: Observed[] | undefined;

    afterEach(async () => {
      await reapChildWriters();
    });

    afterAll(() => {
      expect(liveChildGroups()).toEqual([]);
    });

    it('R0-F2 child writer coverage: every kept format 4 boundary is either SIGKILLed or proven by its image copy alone', () => {
      expect(
        keptCrashCases().map(
          (crash) =>
            `${crash.step} at ${crash.boundary}: ${killedProof(crash) ?? 'unplaced'}`,
        ),
      ).toEqual([
        'send at record-written: killed',
        'send at record-synced: killed',
        'stream-2 at record-written: killed',
        'stream-2 at record-synced: killed',
        'end at checkpoint-transcripts-applied: image copy only',
        'end at checkpoint-metadata-staged: image copy only',
        'end at checkpoint-publishing-marked: image copy only',
        'end at checkpoint-descriptors-published: image copy only',
        'end at checkpoint-registries-published: image copy only',
        'end at checkpoint-catalog-published: image copy only',
        'end at checkpoint-indexes-published: image copy only',
        'end at checkpoint-journal-rotated: image copy only',
        'end at checkpoint-removed-parents: image copy only',
        'end at marker-removed: killed',
      ]);
      expect(
        killedCrashCases().map((crash) => `${crash.step} at ${crash.boundary}`),
      ).toEqual([
        'send at record-written',
        'send at record-synced',
        'stream-2 at record-written',
        'stream-2 at record-synced',
        'end at marker-removed',
      ]);
    });

    it.each(killedCrashCases())(
      'R0-F2 child writer SIGKILLed at $step $boundary: acknowledged steps survive; the unacknowledged in-flight step reopens whole; reopen is stable; retry is already applied',
      async (crash) => {
        expected ??= await referenceStates(
          join(root(), 'reference'),
          'format 4',
        );
        await expectKilledImage(root(), crash, expected, childWriterHost);
      },
      timeoutMs,
    );
  });

  describe('R0-F2 delegation crash boundaries', () => {
    // Real syncs dominate case time (CAN-6971).
    const timeoutMs = 60_000;

    const root = useR0Root();
    let expected: DelegationObserved[] | undefined;

    it(
      'R0-F2 delegation coverage: the delegated run reaches every crashed boundary at its step',
      async () => {
        await expectDelegationCoverage(join(root(), 'coverage'));
      },
      timeoutMs,
    );

    it.each(delegationCrashCases())(
      'R0-F2 delegation $step at $boundary: acknowledged steps survive; in-flight is all or nothing; reopen is stable; retry converges',
      async (crash) => {
        expected ??= await delegationReferenceStates(join(root(), 'reference'));
        await expectDelegationCrashImage(root(), crash, expected);
      },
      timeoutMs,
    );
  });
});

interface AppProcess {
  chatState: typeof ChatStateModule;
  repositories: typeof RepositoryModule;
  sessions: typeof SessionManagerModule;
  registry: typeof RegistryModule;
  paths: typeof PathsModule;
}

/**
 * One app process: a fresh module registry, so no session, queue or chat
 * state from an earlier process is visible, over the same data root.
 */
async function inProcess<T>(run: (app: AppProcess) => Promise<T>): Promise<T> {
  let outcome: { value: T } | undefined;
  await jest.isolateModulesAsync(async () => {
    const paths = await import('../lib/paths');
    // Fresh modules have no row source; main installs one at startup.
    const uninstallRowSource = paths.installDesktopWorktreeRowSource();
    try {
      outcome = {
        value: await run({
          chatState: await import('../services/chat-state-service'),
          repositories: await import('../services/chat-state-v2-repository'),
          sessions:
            await import('@canopy/desktop-shared/node/agent/session/session-manager'),
          registry: await import('../lib/usage-limited-chats-registry'),
          paths,
        }),
      };
    } finally {
      uninstallRowSource();
    }
  });
  if (!outcome) throw new Error('The app process returned no result.');
  return outcome.value;
}

/** Inert host callbacks: nothing dispatches, authorizes or launches. */
function inertHost(): ChatStateServiceOptions {
  let ids = 0;
  return {
    now: (): number => 1_786_104_000_000,
    createId: (): string => `event-${(ids += 1)}`,
    dispatch: (): Promise<void> => Promise.resolve(),
    onInputPickup: (): Promise<void> => Promise.resolve(),
    authorizeSend: (): Promise<void> => Promise.resolve(),
    approvePlanReview: (): Promise<boolean> => Promise.resolve(true),
    withPlanReviewRevision: async <T>(
      _request: unknown,
      commit: () => Promise<T>,
    ): Promise<{ accepted: true; result: T }> => ({
      accepted: true,
      result: await commit(),
    }),
    cleanupSession: (): Promise<void> => Promise.resolve(),
    recordDiagnostic: (): void => undefined,
  };
}

function entry(
  chatId: string,
  resumeReason: UsageLimitedChatEntry['resumeReason'],
): UsageLimitedChatEntry {
  return {
    ...scope,
    chatId,
    provider: 'claude',
    detectedAt: 1,
    resumeReason,
    workspaceName: 'Workspace',
    chatTitle: chatId,
  };
}

function standInSession(
  register: typeof registerSession,
  key: string,
  destroy: () => Promise<void> = (): Promise<void> => Promise.resolve(),
): void {
  const session: Partial<AgentSession> = {
    isDisposed: (): boolean => false,
    destroy,
    setApprovalMode: (): Promise<void> => Promise.resolve(),
  };
  register(key, session as AgentSession, new AbortController(), 'claude');
}

/** A relaunch composed as production composes it, with no injected repository. */
function relaunch(worktreeId = scope.worktreeId): Promise<{
  status: string | undefined;
  entries: UsageLimitedChatEntry[];
}> {
  return inProcess(async ({ chatState, registry }) => {
    const app = new chatState.ChatStateService(inertHost());
    try {
      const state = await app.getState({ ...scope, worktreeId });
      return {
        status: state.runtimeByChatId['chat-1']?.status,
        entries: await registry.readUsageLimitedChats(true),
      };
    } finally {
      await app.drain();
    }
  });
}

/** A quit during chat-1's accepted turn whose session teardown never finishes. */
async function quitWithTeardownPending(): Promise<void> {
  await inProcess(async ({ chatState, repositories, sessions }) => {
    const repository = new repositories.ChatStateV2Repository({
      enableFormat4: true,
    });
    const app = new chatState.ChatStateService({
      repository,
      ...inertHost(),
    });
    const created = await app.command({
      schemaVersion: 1,
      commandId: 'create',
      ...scope,
      command: {
        type: 'chat.create_tab',
        tabId: 'chat-1',
        title: 'Running chat',
        providerType: 'claude',
        model: 'claude-opus-4-6',
      },
    });
    expect(created.outcome).toBe('applied');
    await repository.transact(
      scope,
      [
        {
          type: 'message.upserted',
          chatId: 'chat-1',
          message: {
            id: 'user-1',
            role: 'user',
            timestamp: 1,
            blocks: [{ type: 'text', text: 'Question' }],
          },
        },
      ],
      { source: 'migration' },
    );
    await app.ingestProviderEvent({
      ...scope,
      chatId: 'chat-1',
      mutationId: 'chat-1:user-1:accepted',
      turnUserMessageId: 'user-1',
      data: {
        type: CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE,
        canopy_turn_user_message_id: 'user-1',
      },
    });
    await repository.transact(
      scope,
      [
        {
          type: 'runtime.patched',
          chatId: 'chat-1',
          runtime: {
            status: 'streaming',
            activeTurn: { userMessageId: 'user-1', startedAt: 1 },
            queuedMessageIds: [],
          },
        },
      ],
      { source: 'provider' },
    );

    const key = sessions.buildSessionKey(
      scope.projectId,
      scope.worktreeId,
      'chat-1',
    );
    let teardownStarted: () => void = (): void => undefined;
    const tearingDown = new Promise<void>((resolve) => {
      teardownStarted = resolve;
    });
    standInSession(sessions.registerSession, key, (): Promise<void> => {
      teardownStarted();
      return new Promise<void>(() => undefined);
    });
    sessions.markTurnActive(key, 'user-1');
    void sessions.destroyAllSessions({ recordInterrupted: true });
    await tearingDown;
    // The process stops here, with quit teardown still pending.
    await repository.drainAll();
  });
}

it('R0-F4 relaunch: a quit whose teardown never finishes still leaves exactly one app_shutdown entry after relaunch reconciliation', async () => {
  await quitWithTeardownPending();

  const first = await relaunch();
  expect(first.status).toBe('interrupted');
  const recorded = first.entries.filter((item) => item.chatId === 'chat-1');
  expect(recorded).toEqual([
    expect.objectContaining({
      ...scope,
      chatId: 'chat-1',
      resumeReason: 'app_shutdown',
      interruptedUserMessageId: 'user-1',
    }),
  ]);

  const second = await relaunch();
  expect(second.status).toBe('interrupted');
  expect(second.entries).toEqual(first.entries);
});

it('R0-F4 quit: each interrupted chat is recorded once as app_shutdown, existing reasons are kept, and a queued pipeline resume is untouched', async () => {
  await recordInterruptedChats([
    entry('limited', 'usage_limit'),
    entry('signed-out', 'authentication'),
  ]);
  const queueFile = getResumeQueueFilePath();
  const pipelineQueue: ResumeQueueSnapshot = {
    version: 1,
    revision: 1,
    paused: false,
    entries: [
      {
        id: 'pipeline-entry',
        target: {
          kind: 'pipeline',
          executionId: 'execution',
          statusReasonIds: ['reason-a'],
        },
        title: 'Workflow',
        workspaceName: 'Workspace',
        interruptionId: 'interruption-pipeline',
        createdAt: 1,
        status: 'waiting',
      },
    ],
  };
  await new ResumeQueueStorage().save(pipelineQueue);
  const queueBytes = await readFile(queueFile);

  const keyFor = (chatId: string): string =>
    buildSessionKey(scope.projectId, scope.worktreeId, chatId);
  standInSession(registerSession, keyFor('running'));
  markTurnActive(keyFor('running'), 'user-run');
  standInSession(registerSession, keyFor('limited'));
  markTurnActive(keyFor('limited'), 'user-limited');
  standInSession(registerSession, keyFor('idle'));

  await destroyAllSessions({ recordInterrupted: true });

  const entries = await readUsageLimitedChats(true);
  const reasons = Object.fromEntries(
    entries.map((item) => [item.chatId, item.resumeReason]),
  );
  expect(reasons).toEqual({
    limited: 'usage_limit',
    'signed-out': 'authentication',
    running: 'app_shutdown',
  });
  expect(entries.filter((item) => item.chatId === 'running')).toHaveLength(1);
  expect(await readFile(queueFile)).toEqual(queueBytes);
});

it('CAN-7153 R0-F4 relaunch: a quit while the worktree was keyed by its old name, relaunched with its UUID row, finds the chat in its old storage and leaves exactly one app_shutdown entry', async () => {
  const LEGACY_UUID = '5b0d7c1e-3a2f-5e4d-9c8b-7a6f5e4d3c2b';
  await quitWithTeardownPending();
  await inProcess(async ({ paths }) => {
    const path = paths.getWorkspaceWorktreesFilePath(scope.projectId);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      JSON.stringify({
        version: 2,
        worktrees: [
          {
            uuid: LEGACY_UUID,
            displayName: 'renamed',
            storageKey: scope.worktreeId,
            branchName: 'renamed',
            createdAt: new Date(0).toISOString(),
          },
        ],
      }),
    );
  });

  const first = await relaunch(LEGACY_UUID);
  expect(first.status).toBe('interrupted');
  expect(first.entries.filter((item) => item.chatId === 'chat-1')).toEqual([
    expect.objectContaining({
      chatId: 'chat-1',
      resumeReason: 'app_shutdown',
      interruptedUserMessageId: 'user-1',
    }),
  ]);

  const second = await relaunch(LEGACY_UUID);
  expect(second.status).toBe('interrupted');
  expect(second.entries).toEqual(first.entries);
});

describe('CAN-11048 a Claude chat the CLI moved onto a fallback model, after a relaunch', () => {
  const AGENT = 'agent_model_lead';
  const ROUTE = `${AGENT}@opus[1m]`;
  const LEAD: AgentModelDefinition = {
    id: AGENT,
    name: 'Lead',
    baseModel: 'opus[1m]',
    instructions: 'Lead the team.',
    pluginSelections: { collectionIds: [], skillRefs: [], pluginRefs: [] },
    createdAt: '2026-12-24T00:00:00.000Z',
    updatedAt: '2026-12-24T00:00:00.000Z',
  };
  const FALLBACK = {
    type: 'system',
    subtype: 'model_fallback',
    trigger: 'last_resort',
    original_model: 'claude-opus-5-6',
    fallback_model: 'claude-opus-5-5',
    content:
      'Switched to Opus 5.5 because Opus 5.6 returned an error that could not be retried',
    session_id: 'session-1',
  };
  const REFUSAL = {
    type: 'system',
    subtype: 'model_refusal_fallback',
    trigger: 'refusal',
    direction: 'retry',
    scope: 'session',
    original_model: 'claude-opus-5-6',
    fallback_model: 'claude-opus-5-5',
    request_id: null,
    session_id: 'session-1',
    uuid: 'refusal-1',
  };
  type Ingest = (data: Record<string, unknown>) => Promise<void>;
  type Placement = 'turn start' | 'before result' | 'after result';

  async function turn(
    ingest: Ingest,
    fallback?: Record<string, unknown>,
    placement: Placement = 'turn start',
  ): Promise<void> {
    if (fallback && placement === 'turn start') await ingest(fallback);
    await ingest({
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [{ type: 'text', text: 'Done' }],
        usage: { input_tokens: 10, output_tokens: 2 },
      },
    });
    if (fallback && placement === 'before result') await ingest(fallback);
    await ingest({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Done',
      num_turns: 1,
    });
    if (fallback && placement === 'after result') await ingest(fallback);
  }

  async function twoFallbackTurns(ingest: Ingest): Promise<void> {
    for (let index = 1; index <= 2; index += 1)
      await turn(ingest, { ...FALLBACK, uuid: `fallback-${index}` });
  }

  async function refusedAfterResult(ingest: Ingest): Promise<void> {
    await turn(ingest, REFUSAL, 'after result');
    await turn(ingest);
  }

  const CHATS: [string, string, (ingest: Ingest) => Promise<void>][] = [
    ['bare-agent', AGENT, twoFallbackTurns],
    ['agent-route-late-refusal', ROUTE, refusedAfterResult],
    ['plain-late-refusal', 'opus[1m]', refusedAfterResult],
    ['agent-fallback', ROUTE, (ingest) => turn(ingest, FALLBACK)],
    [
      'agent-compacted',
      ROUTE,
      async (ingest) => {
        await turn(ingest, FALLBACK, 'before result');
        await ingest({
          type: 'system',
          subtype: 'compact_boundary',
          session_id: 'session-1',
          compact_metadata: { trigger: 'auto' },
        });
        await turn(ingest, { ...FALLBACK, uuid: 'fallback-after-compaction' });
      },
    ],
  ];

  interface Restored {
    model: string | undefined;
    notices: Record<string, unknown>[];
  }
  const restored = new Map<string, Restored>();
  const nextSend = new Map<
    string,
    { sentModel?: string; runtimeModel: string; hasPersona?: boolean }
  >();

  async function useModels(): Promise<void> {
    const models = await import('@canopy/desktop-shared/types');
    models.initClaudeModels([
      { id: 'opus[1m]', label: 'Opus 5.6' },
      { id: 'claude-opus-5-5', label: 'Opus 5.5' },
    ]);
    models.initModelAliases({ 'claude-opus-5-6': 'opus[1m]' });
    models.initAgentModels([{ ...LEAD, available: true }]);
  }

  function modelChangeNotices(
    messages: PersistedChatTab['messages'],
  ): Record<string, unknown>[] {
    return messages.flatMap((message) =>
      message.blocks.flatMap((block) => {
        if (block.type !== 'tool_use' || block.toolName !== 'ClaudeModelChange')
          return [];
        const input: unknown = JSON.parse(block.input);
        return isRecord(input) ? [input] : [];
      }),
    );
  }

  beforeAll(async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'can-11048-fallback-'));
    const previous = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = dataDir;
    resetResolvedCanopyDataDirForTests();
    try {
      await inProcess(async ({ chatState, repositories }) => {
        await useModels();
        const repository = new repositories.ChatStateV2Repository({
          enableFormat4: true,
        });
        const app = new chatState.ChatStateService({
          repository,
          ...inertHost(),
        });
        let frame = 0;
        for (const [chatId, model, script] of CHATS) {
          const created = await app.command({
            schemaVersion: 1,
            commandId: `create-${chatId}`,
            ...scope,
            command: {
              type: 'chat.create_tab',
              tabId: chatId,
              title: chatId,
              providerType: 'claude',
              model,
            },
          });
          expect(created.outcome).toBe('applied');
          await script(async (data) => {
            frame += 1;
            const message = data.message;
            await app.ingestProviderEvent({
              ...scope,
              chatId,
              mutationId: `${chatId}:frame-${frame}`,
              data: isRecord(message)
                ? { ...data, message: { ...message, id: `reply-${frame}` } }
                : data,
            });
          });
        }
        await app.drain();
        await repository.drainAll();
      });

      await inProcess(async ({ chatState, repositories }) => {
        await useModels();
        const repository = new repositories.ChatStateV2Repository({
          enableFormat4: true,
        });
        const dispatched: (string | undefined)[] = [];
        const app = new chatState.ChatStateService({
          repository,
          ...inertHost(),
          dispatch: (request): Promise<void> => {
            dispatched.push(request.model);
            return Promise.resolve();
          },
          resolveSendModel: (): Promise<undefined> =>
            Promise.resolve(undefined),
        });
        try {
          for (const tab of (await app.getState(scope)).tabsFile.tabs)
            restored.set(tab.id, {
              model: tab.model,
              notices: modelChangeNotices(
                (await repository.page(scope, tab.id)).messages,
              ),
            });
          const store = await import('../agents/agent-model-store');
          const { resolveAgentModelRuntime } =
            await import('../agents/agent-model-runtime');
          const lookup = jest
            .spyOn(store, 'getAgentModel')
            .mockImplementation((id) =>
              Promise.resolve(id === AGENT ? LEAD : null),
            );
          try {
            for (const chatId of ['agent-fallback', 'agent-compacted']) {
              const sent = await app.command({
                schemaVersion: 1,
                commandId: `send-${chatId}`,
                ...scope,
                command: {
                  type: 'chat.send_message',
                  chatId,
                  userMessageId: `next-${chatId}`,
                  text: 'Next step',
                },
              });
              expect(sent.outcome).toBe('applied');
              const sentModel = dispatched.at(-1);
              const resolved = await resolveAgentModelRuntime({
                projectId: scope.projectId,
                model: sentModel ?? '',
                systemPromptAppend: 'Workspace prompt.',
              });
              nextSend.set(chatId, {
                sentModel,
                runtimeModel: resolved.runtimeModel,
                hasPersona:
                  resolved.systemPromptAppend?.includes('Lead the team.'),
              });
            }
          } finally {
            lookup.mockRestore();
          }
        } finally {
          await app.drain();
          await repository.drainAll();
        }
      });
    } finally {
      if (previous === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previous;
      resetResolvedCanopyDataDirForTests();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it.each([
    ['a bare Agent', 'bare-agent', AGENT, 'model_fallback'],
    [
      'an Agent route refused after its result',
      'agent-route-late-refusal',
      ROUTE,
      'model_refusal_fallback',
    ],
    [
      'a plain chat refused after its result',
      'plain-late-refusal',
      'opus[1m]',
      'model_refusal_fallback',
    ],
    [
      'an Agent route told after its reply, then compacted',
      'agent-compacted',
      ROUTE,
      'model_fallback',
    ],
  ])(
    '%s keeps its model and shows the fallback once',
    (_case, chatId, model, fallback) => {
      expect(restored.get(chatId)).toEqual({
        model,
        notices: [
          expect.objectContaining({
            previous_model: model,
            detected_model: 'claude-opus-5-5',
            fallback,
          }),
        ],
      });
    },
  );

  it.each([
    ['a fallback', 'agent-fallback'],
    ['a fallback and a compaction', 'agent-compacted'],
  ])(
    "the next send after %s runs the Agent's route and persona",
    (_case, chatId) => {
      expect(nextSend.get(chatId)).toEqual({
        sentModel: ROUTE,
        runtimeModel: 'opus[1m]',
        hasPersona: true,
      });
    },
  );
});

// CAN-6995 (chat host design §2.2 item 2): a writer asserts the chat storage
// rows before it reads, locks or writes anything.
describe('CAN-6995 chat writer authority', () => {
  const daemonRows = (): StorageOwnershipRow[] => [
    ...STORAGE_OWNERSHIP.filter(
      (row) =>
        !(CHAT_STORAGE_WRITER_NAMESPACES as readonly string[]).includes(row.id),
    ),
    ...CHAT_STORAGE_WRITER_NAMESPACES.map(
      (id): StorageOwnershipRow => ({
        id,
        transitionOwner: 'daemon',
        currentWriters: ['daemon'],
        schemaVersion: 'none',
        backupPolicy: 'none',
      }),
    ),
  ];

  it('refuses Electron main under a daemon row and the daemon without one, before touching the scope; admits only the row owner', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'chat-authority-'));
    try {
      const store = new ChatStorageV2(workspace, 'scope');
      const locks = join(workspace, CHAT_SCOPE_WRITER_LOCKS_DIRECTORY);
      const refusal = (error: unknown): unknown =>
        error instanceof StorageWriteRefusedError
          ? [error.namespaceId, error.writer, error.reason]
          : error;
      const open = (
        options: Parameters<typeof ChatDeltaJournalWriter.open>[1],
      ): Promise<unknown> =>
        ChatDeltaJournalWriter.open(store, options).then(
          () => 'opened',
          refusal,
        );

      // A flipped row: Electron main is refused, typed.
      expect(
        await open({
          writerPrincipal: 'electron_main',
          ownershipRows: daemonRows(),
        }),
      ).toEqual(['chat_storage_v2', 'electron_main', 'daemon_owned']);
      // No chat row (today's compiled table): the daemon is refused.
      expect(await open({ writerPrincipal: 'daemon' })).toEqual([
        'chat_storage_v2',
        'daemon',
        'unknown_namespace',
      ]);
      // The same for the entry points that write without a writer.
      await expect(
        promoteToDeltaJournal(store, { writerPrincipal: 'daemon' }),
      ).rejects.toBeInstanceOf(StorageWriteRefusedError);
      // Refused before the lock or any file.
      expect(existsSync(locks)).toBe(false);
      expect(existsSync(store.directory)).toBe(false);

      // Admitted principals get past authority and the lock; this scope
      // has no manifest, so the open then fails reading it.
      for (const admitted of [
        { writerPrincipal: 'daemon' as const, ownershipRows: daemonRows() },
        { writerPrincipal: 'electron_main' as const },
      ]) {
        const outcome = await open(admitted);
        expect(outcome).toMatchObject({ code: 'ENOENT' });
      }
      expect(existsSync(join(locks, 'scope.lock'))).toBe(true);
      expect(await holdsChatScopeWriterLock(store.directory)).toBe(true);
    } finally {
      await releaseChatScopeWriterLock(
        join(workspace, 'chat-storage-v2', 'scope'),
      );
      await rm(workspace, { recursive: true, force: true });
    }
  });
  it('retries a busy writer lock after an async delay, takes it once the holder lets go, refuses WRITER_UNAVAILABLE while it never does, and never trusts a replaced lock file, and never writes the lock file in place', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'chat-lock-'));
    const scopeDirectory = join(workspace, 'chat-storage-v2', 'scope');
    // A foreign connection stands in for another process's holder: SQLite
    // contends between connections, so this process's held set is no help.
    const path = await chatScopeWriterLockPath(scopeDirectory, true);
    const foreign = (): DatabaseSync => {
      const db = new DatabaseSync(path);
      try {
        db.exec('PRAGMA locking_mode = EXCLUSIVE');
        db.exec('BEGIN EXCLUSIVE');
        db.exec('COMMIT');
        return db;
      } catch (error) {
        db.close();
        throw error;
      }
    };
    try {
      // Locking never writes the lock file: it is published complete, and
      // later locks leave its size, mtime and directory unchanged. Only
      // lstat and readdir here: opening a held lock file would release it.
      await acquireChatScopeWriterLock(scopeDirectory);
      const published = await lstat(path);
      expect(published.size).toBeGreaterThanOrEqual(100);
      await releaseChatScopeWriterLock(scopeDirectory);
      await acquireChatScopeWriterLock(scopeDirectory);
      const relocked = await lstat(path);
      expect([relocked.size, relocked.mtimeMs, relocked.ino]).toEqual([
        published.size,
        published.mtimeMs,
        published.ino,
      ]);
      expect(await readdir(dirname(path))).toEqual([basename(path)]);
      await releaseChatScopeWriterLock(scopeDirectory);

      // A creator that crashed after linking the published database leaves
      // a second name for it: that name is removed and the lock taken. Any
      // other hard link to the lock file is still refused.
      await link(path, `${path}.999999.${randomUUID()}.tmp`);
      await acquireChatScopeWriterLock(scopeDirectory);
      expect(await readdir(dirname(path))).toEqual([basename(path)]);
      await releaseChatScopeWriterLock(scopeDirectory);
      const stray = join(dirname(path), 'elsewhere');
      await link(path, stray);
      const linked = await acquireChatScopeWriterLock(scopeDirectory).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(writerLockCode(linked)).toBe('STORAGE_UNAVAILABLE');
      await rm(stray);
      const stale = foreign();
      // Never released: the retry delay runs out and the open refuses typed.
      const refused = await acquireChatScopeWriterLock(scopeDirectory, {
        timeoutMs: 100,
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(writerLockCode(refused)).toBe('WRITER_UNAVAILABLE');
      expect(await holdsChatScopeWriterLock(scopeDirectory)).toBe(false);
      // Released while the open waits out its delay: the next retry wins.
      setTimeout(() => stale.close(), 150);
      await acquireChatScopeWriterLock(scopeDirectory, { timeoutMs: 5_000 });
      expect(await holdsChatScopeWriterLock(scopeDirectory)).toBe(true);
      // And now the holder keeps every other connection out.
      expect(() => foreign()).toThrow();

      // The file is unlinked and recreated while held, and another holder
      // takes the new inode: this process must not trust its old connection.
      await rm(path);
      const replacement = foreign();
      expect(await holdsChatScopeWriterLock(scopeDirectory)).toBe(false);
      const replaced = await acquireChatScopeWriterLock(scopeDirectory, {
        timeoutMs: 100,
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(writerLockCode(replaced)).toBe('WRITER_UNAVAILABLE');
      replacement.close();
      await acquireChatScopeWriterLock(scopeDirectory);
      expect(await holdsChatScopeWriterLock(scopeDirectory)).toBe(true);

      // Deleting the scope removes its lock file and releases the lock.
      await removeChatScopeWriterLock(scopeDirectory);
      expect(await readdir(dirname(path))).not.toContain(basename(path));
      expect(await holdsChatScopeWriterLock(scopeDirectory)).toBe(false);

      // A lock file removed while an open waits is published again complete,
      // never re-created empty where it is locked.
      await acquireChatScopeWriterLock(scopeDirectory);
      await releaseChatScopeWriterLock(scopeDirectory);
      const waitedOn = foreign();
      const waiting = acquireChatScopeWriterLock(scopeDirectory, {
        timeoutMs: 5_000,
      });
      setTimeout(() => {
        void rm(path).then(() => waitedOn.close());
      }, 100);
      await waiting;
      expect((await lstat(path)).size).toBeGreaterThanOrEqual(100);
      expect(await holdsChatScopeWriterLock(scopeDirectory)).toBe(true);

      // A lock file that is not a complete database is never initialized in
      // place: it is refused, typed, until someone removes it.
      await releaseChatScopeWriterLock(scopeDirectory);
      await rm(path);
      await writeFile(path, '', { mode: 0o600 });
      const empty = await acquireChatScopeWriterLock(scopeDirectory).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(writerLockCode(empty)).toBe('STORAGE_UNAVAILABLE');
    } finally {
      await releaseChatScopeWriterLock(scopeDirectory);
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("keeps this process's lock when the root it wrote is renamed, as a migration publishes its staging", async () => {
    const base = await mkdtemp(join(tmpdir(), 'chat-lock-rename-'));
    const staging = join(base, 'staging');
    const published = join(base, 'published');
    const scopeAt = (root: string): string =>
      join(root, 'chat-storage-v2', 'scope');
    try {
      await mkdir(scopeAt(staging), { recursive: true });
      await acquireChatScopeWriterLock(scopeAt(staging));
      await rename(staging, published);
      // The same inode under a new path is the same lock: joined, not refused.
      await acquireChatScopeWriterLock(scopeAt(published), { timeoutMs: 100 });
      expect(await holdsChatScopeWriterLock(scopeAt(published))).toBe(true);
      // And it still keeps every other connection out.
      const other = new DatabaseSync(
        await chatScopeWriterLockPath(scopeAt(published)),
      );
      try {
        other.exec('PRAGMA busy_timeout = 0');
        expect(() => other.exec('BEGIN EXCLUSIVE')).toThrow();
      } finally {
        other.close();
      }
    } finally {
      await releaseChatScopeWriterLock(scopeAt(published));
      await rm(base, { recursive: true, force: true });
    }
  });
});

/**
 * The digest leaves the lock files alone: SQLite holds a POSIX record lock,
 * which this process loses when it closes any descriptor of the file, so
 * reading a lock this process holds would release it.
 */
function outsideWriterLocks(relativePath: string): boolean {
  return (
    readPopulatedCache(relativePath) ||
    relativePath.split('/').includes(CHAT_SCOPE_WRITER_LOCKS_DIRECTORY)
  );
}

/** Every chat scope directory under a data root. */
async function scopeDirectoriesUnder(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(directory, entry.name);
      if (entry.name !== 'chat-storage-v2') {
        await walk(path);
        continue;
      }
      for (const scopeEntry of await readdir(path, { withFileTypes: true }))
        if (scopeEntry.isDirectory()) found.push(join(path, scopeEntry.name));
    }
  };
  await walk(root);
  return found;
}

/** The writer lock error's code, wherever the repository wrapped it. */
function writerLockCode(error: unknown): string | undefined {
  for (let current = error, depth = 0; current && depth < 8; depth += 1) {
    if (current instanceof ChatScopeWriterLockError) return current.code;
    current =
      typeof current === 'object' ? Reflect.get(current, 'cause') : undefined;
  }
  return undefined;
}

describe('CAN-9909 the resume queue on core-daemon', () => {
  const queueFile = (): string => join(root, 'resume-queue.json');
  const sampleSnapshot = (revision = 1): CoreAgentResumeQueueSnapshot => ({
    version: 1,
    revision,
    paused: false,
    entries: [
      {
        id: 'queue-entry-1',
        target: {
          kind: 'chat',
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId: 'chat-daemon-resume-queue',
        },
        interruptionId: 'interruption-1',
        title: 'Interrupted chat',
        workspaceName: 'Workspace',
        providers: ['claude'],
        createdAt: 100,
        status: 'waiting',
      },
    ],
  });
  const missing = (path: string): Promise<boolean> =>
    readFile(path, 'utf8').then(
      () => false,
      (error: unknown) =>
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT',
    );

  it('Electron main never reads or writes resume-queue.json: with the daemon away, save and load reject and touch no file', async () => {
    const route = jest.requireMock<typeof ResumeQueueRouteModule>(
      '../canopy-runtime/daemon-resume-queue-route',
    );
    const send = jest
      .spyOn(route, 'sendResumeQueueCall')
      .mockRejectedValue(new Error('The background service is not running.'));
    try {
      const storage = new ResumeQueueStorage();
      await expect(storage.save(sampleSnapshot())).rejects.toThrow(
        'The background service is not running.',
      );
      expect(await missing(queueFile())).toBe(true);

      const legacyBytes = JSON.stringify(sampleSnapshot(2));
      await writeFile(queueFile(), legacyBytes);
      await expect(storage.load()).rejects.toThrow(
        'The background service is not running.',
      );
      expect(await readFile(queueFile(), 'utf8')).toBe(legacyBytes);
      expect(send.mock.calls.map(([call]) => call.operation)).toEqual([
        'core.agent.usageLimit.resumeQueue.save',
        'core.agent.usageLimit.resumeQueue.load',
      ]);
    } finally {
      send.mockRestore();
    }
  });

  it('the desktop route enables darwin, linux and win32 and fails closed before any send when unreachable or invalid', async () => {
    const actual = jest.requireActual<typeof ResumeQueueRouteModule>(
      '../canopy-runtime/daemon-resume-queue-route',
    );
    expect(actual.DAEMON_RESUME_QUEUE_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    const sent: ResumeQueueRouteModule.ResumeQueueCall[] = [];
    const offline = actual.createDaemonResumeQueueRoute({
      platform: 'win32',
      reachable: () => false,
      send: (call) => {
        sent.push(call);
        return Promise.resolve({});
      },
    });
    await expect(
      offline({
        operation: 'core.agent.usageLimit.resumeQueue.load',
        params: {},
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.agent.usageLimit.unavailable',
      },
    });
    expect(sent).toEqual([]);

    const online = actual.createDaemonResumeQueueRoute({
      platform: 'darwin',
      reachable: () => true,
      send: (call) => {
        sent.push(call);
        return Promise.resolve({ snapshot: null });
      },
    });
    await expect(
      online({
        operation: 'core.agent.usageLimit.resumeQueue.save',
        params: {
          snapshot: {
            version: 1,
            revision: -1,
            paused: false,
            entries: [],
          },
        },
      }),
    ).rejects.toMatchObject({
      payload: { kind: 'invalid_argument' },
    });
    expect(sent).toEqual([]);

    await expect(
      online({
        operation: 'core.agent.usageLimit.resumeQueue.load',
        params: {},
      }),
    ).resolves.toEqual({ snapshot: null });
    expect(sent).toHaveLength(1);
  });

  it('a version 1 queue Electron main wrote reads back through the daemon, corrupt bytes stay intact, and legacy rows refuse writes', async () => {
    const { createResumeQueueStore } =
      await import('@canopy/core-runtime/node/chat/usage-limited-chats-store');
    const legacy = sampleSnapshot(3);
    await writeFile(queueFile(), JSON.stringify(legacy));

    const storage = new ResumeQueueStorage();
    expect(await storage.load()).toEqual(legacy);

    const row = STORAGE_OWNERSHIP.find(
      (candidate) => candidate.id === 'resume_queue',
    );
    expect(row?.transitionOwner).toBe('daemon');
    expect(row?.currentWriters).toEqual(['daemon']);

    const legacyRows: StorageOwnershipRow[] = [
      ...STORAGE_OWNERSHIP.filter(
        (candidate) => candidate.id !== 'resume_queue',
      ),
      {
        id: 'resume_queue',
        transitionOwner: 'legacy',
        currentWriters: ['electron_main'],
        schemaVersion: 1,
        backupPolicy: 'none',
      },
    ];
    const refused = createResumeQueueStore({
      dataRoot: root,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      rows: legacyRows,
    });
    await expect(refused.save(sampleSnapshot(4))).rejects.toBeInstanceOf(
      StorageWriteRefusedError,
    );
    expect(JSON.parse(await readFile(queueFile(), 'utf8'))).toEqual(legacy);

    const updated = sampleSnapshot(5);
    await storage.save(updated);
    expect(await storage.load()).toEqual(updated);

    const corrupt = '{"version":1,"revision":"bad"}';
    await writeFile(queueFile(), corrupt);
    await expect(storage.load()).rejects.toThrow(
      'Resume queue state is unsupported or corrupt.',
    );
    expect(await readFile(queueFile(), 'utf8')).toBe(corrupt);
  });

  it('trims over-long errors and caps >2,000 suppressions on save, and surfaces typed invalid_argument from the route', async () => {
    const {
      CORE_AGENT_RESUME_QUEUE_MAX_ERROR,
      CORE_AGENT_RESUME_QUEUE_MAX_SUPPRESSED,
    } = await import('@canopy/protocol/canopy-core');
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    const { ResumeQueueService } =
      await import('../services/resume-queue-service');
    const storage = new ResumeQueueStorage();

    const longError = 'x'.repeat(CORE_AGENT_RESUME_QUEUE_MAX_ERROR + 250);
    const overSuppressed = Array.from(
      { length: CORE_AGENT_RESUME_QUEUE_MAX_SUPPRESSED + 5 },
      (_, index) => ({
        targetKey: `chat:project/worktree/chat-${index}`,
        interruptionId: `int-${index}`,
      }),
    );
    const base = sampleSnapshot(6);
    await storage.save({
      ...base,
      error: longError,
      suppressedAutomaticResumes: overSuppressed,
      entries: base.entries.map((item) => ({ ...item, error: longError })),
    });
    const loaded = await storage.load();
    expect(loaded?.error).toHaveLength(CORE_AGENT_RESUME_QUEUE_MAX_ERROR);
    expect(loaded?.entries[0]?.error).toHaveLength(
      CORE_AGENT_RESUME_QUEUE_MAX_ERROR,
    );
    expect(loaded?.suppressedAutomaticResumes).toHaveLength(
      CORE_AGENT_RESUME_QUEUE_MAX_SUPPRESSED,
    );
    expect(loaded?.suppressedAutomaticResumes?.[0]?.interruptionId).toBe(
      'int-5',
    );
    expect(
      loaded?.suppressedAutomaticResumes?.[
        CORE_AGENT_RESUME_QUEUE_MAX_SUPPRESSED - 1
      ]?.interruptionId,
    ).toBe(`int-${CORE_AGENT_RESUME_QUEUE_MAX_SUPPRESSED + 4}`);

    // Invalid shapes bypass any local Zod parse and fail with the route's typed invalid_argument.
    let invalidError: unknown;
    try {
      await storage.save({ ...base, revision: -1 });
    } catch (error) {
      invalidError = error;
    }
    expect(invalidError).toBeInstanceOf(CanopyOperationError);
    expect(invalidError).toMatchObject({
      payload: { kind: 'invalid_argument' },
    });

    // ResumeQueueService also bounds dispatch errors and suppressions where they are created.
    await storage.save({
      ...base,
      revision: 7,
      entries: [],
      suppressedAutomaticResumes: loaded?.suppressedAutomaticResumes,
    });
    const service = new ResumeQueueService({
      load: (): Promise<ResumeQueueSnapshot | null> => storage.load(),
      save: (next): Promise<void> => storage.save(next),
      dispatch: (): Promise<'resumed' | 'skipped'> =>
        Promise.reject(new Error(longError)),
      reconcile: (): Promise<{ status: 'waiting' }> =>
        Promise.resolve({ status: 'waiting' }),
      now: (): number => 200,
      changed: (): void => undefined,
    });
    await service.enqueue([
      {
        target: {
          kind: 'chat',
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId: 'chat-long-error',
        },
        accountProxyConnectionId: 'conn-1',
        interruptionId: 'int-long-error',
        title: 'Long error chat',
        workspaceName: 'Workspace',
      },
    ]);
    await service.tick();
    const failedEntry = service
      .snapshot()
      .entries.find((item) => item.interruptionId === 'int-long-error');
    expect(failedEntry?.status).toBe('failed');
    expect(failedEntry?.error).toHaveLength(CORE_AGENT_RESUME_QUEUE_MAX_ERROR);

    await service.control('stop');
    const dismissed = await service.control('dismiss');
    expect(dismissed.suppressedAutomaticResumes).toHaveLength(
      CORE_AGENT_RESUME_QUEUE_MAX_SUPPRESSED,
    );
    expect(
      dismissed.suppressedAutomaticResumes?.[
        CORE_AGENT_RESUME_QUEUE_MAX_SUPPRESSED - 1
      ]?.interruptionId,
    ).toBe('int-long-error');
  });
});
