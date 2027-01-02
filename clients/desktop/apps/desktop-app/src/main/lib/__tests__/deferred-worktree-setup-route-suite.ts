import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { operationLedgerPath } from '@canopy/core-runtime/node/operations/ledger-path';
import { IPC_CHANNELS, type WorktreeData } from '@canopy/desktop-shared/types';
import type {
  CanopyCallerDescriptor,
  CoreOperationListResult,
  CoreWorktreeCreateParams,
  OperationRecord,
} from '@canopy/protocol/canopy-core';
import { createCoreOperationAdapter } from '../../../__tests__/local-core-operation-adapter';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import {
  createDaemonOperationListRoute,
  registerDaemonOperationListRoute,
  type DaemonOperationListAnswer,
} from '../daemon-operation-list-route';
import {
  createDaemonWorktreeCreateRoute,
  DESKTOP_WORKTREE_CREATE_CLIENT_ID,
  WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE,
  type DaemonWorktreeCreateClient,
  type DaemonWorktreeCreateRoute,
} from '../daemon-worktree-create-route';
import {
  resumeDaemonWorktreeSetup,
  resumeWorktreeSetupScripts,
} from '../daemon-worktree-setup-resume';
import {
  deferredWorktreeSetupSettlement,
  followDeferredWorktreeSetup,
  type DeferredWorktreeSetupRead,
  type DeferredWorktreeSetupTarget,
} from '../deferred-worktree-setup';
import { reportUnconfirmedProjectWorktreeSetup } from '../project-worktree-runtime';
import * as paths from '../paths';
import * as persistence from '../workspace-persistence';
import type { SingleRepoWorktreeCreationOutcome } from '../worktree-creation';
import {
  beginWorktreeGitSetup,
  endWorktreeGitSetup,
  isWorktreeGitSetupPending,
} from '../worktree-git-setup';
import {
  assertWorktreeNotSettingUp,
  WORKTREE_SETTING_UP_MESSAGE,
} from '../worktree-live-setup';
import type { CreateWorktreeServiceOptions } from '../worktree-service';
import {
  registerWorktreeSetupScriptClaims,
  runWorktreeSetupScriptOnce,
} from '../worktree-setup-script-claim';

const CREATED_AT = '2026-12-24T10:00:00.000Z';
const RECHECK_MS = 5;

const WINDOW_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:42',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.worktree.write'],
};

const HEALTH_ISSUE = {
  status: 'broken',
  code: 'git-error',
  message: 'Worktree setup failed.',
  checkedAt: CREATED_AT,
  worktreePath: '/checkouts/pending',
  gitError: 'fatal: no space left on device',
} as const;

function rowIn(
  worktreeId: string,
  state: 'pending' | 'complete' | 'recovery-required',
): WorktreeData {
  return {
    uuid: worktreeId,
    displayName: 'amber-otter',
    branchName: state === 'complete' ? 'promoted' : 'reserved',
    createdAt: CREATED_AT,
    setupPhase: state === 'complete' ? 'git-ready' : 'git-pending',
    trackedBaseBranch: 'main',
    creation: {
      operationId: 'op-create',
      state,
      phase: state === 'complete' ? 'git-ready' : 'git-setup',
      checkouts: [],
    },
    ...(state === 'recovery-required' && { healthIssue: HEALTH_ISSUE }),
  };
}

function runningSetup(
  clientInstanceId: string = DESKTOP_WORKTREE_CREATE_CLIENT_ID,
): OperationRecord {
  const operationId = randomUUID();
  return {
    operationId,
    kind: 'core.worktree.create.setup',
    status: 'running',
    revision: 1,
    parentOperationId: null,
    rootOperationId: operationId,
    authorityId: null,
    executionTargetId: null,
    runtimeDelegationId: null,
    scope: { workspaceId: 'ws-1' },
    origin: {
      kind: 'client',
      sourceId: 'local-user',
      context: { worktreeCreatedAt: CREATED_AT, clientInstanceId },
    },
    owner: { kind: 'principal', id: 'local-user' },
    receipt: {
      idempotencyKey: randomUUID(),
      acceptedAt: CREATED_AT,
      outcome: 'pending',
    },
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    completedAt: null,
    progress: null,
    outcome: null,
    error: null,
    cancellation: null,
    restart: null,
  };
}

const listed = (...worktrees: WorktreeData[]): DeferredWorktreeSetupRead => ({
  authority: 'ok',
  worktrees,
});

interface Harness {
  readonly route: DaemonWorktreeCreateRoute;
  readonly worktreeId: string;
  readonly sent: CoreWorktreeCreateParams[];
  readonly events: string[];
  readonly failures: unknown[];
  readonly claims: Array<DeferredWorktreeSetupTarget | undefined>;
  readonly settled: Promise<void>;
  list: DeferredWorktreeSetupRead;
  advertised: number | undefined;
  loseReply: boolean;
  create(
    submissionId?: string,
  ): Promise<SingleRepoWorktreeCreationOutcome | undefined>;
}

function harness(signal: AbortSignal): Harness {
  const worktreeId = randomUUID();
  const sent: CoreWorktreeCreateParams[] = [];
  const events: string[] = [];
  const failures: unknown[] = [];
  const claims: Harness['claims'] = [];
  let settle: () => void = () => undefined;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const connection = new AbortController();
  const client: DaemonWorktreeCreateClient = {
    signal: connection.signal,
    manifest: {
      has: () => true,
      get schemaRevisions(): ReadonlyMap<string, number> {
        return new Map<string, number>(
          state.advertised === undefined
            ? []
            : [['core.worktree.create', state.advertised]],
        );
      },
    },
    instruction: (_operation, params) => {
      sent.push(params);
      if (state.loseReply) {
        state.loseReply = false;
        return Promise.reject(new Error('connection lost'));
      }
      return Promise.resolve({
        operationId: 'op-create',
        kind: 'core.worktree.create',
        status: 'completed',
        workspaceId: 'ws-1',
        worktreeId,
        branchName: params.setup === 'deferred' ? 'reserved' : 'promoted',
        setupPhase: params.setup === 'deferred' ? 'git-pending' : 'git-ready',
      });
    },
  };
  const route = createDaemonWorktreeCreateRoute({
    platform: 'linux',
    session: () => Promise.resolve(client),
    unreachableReason: () => null,
    afterWrite: () => Promise.resolve(),
    readCreatedRow: () =>
      Promise.resolve(
        state.list.worktrees.find((row) => row.uuid === worktreeId),
      ),
    startPostCreateSetup: ({ claim, onSettled }) => {
      claims.push(claim);
      events.push('post-create');
      onSettled();
      return true;
    },
    deferredSetup: {
      begin: (target) =>
        beginWorktreeGitSetup(target.workspaceId, target.worktreeId),
      follow: (target, onSettled) => {
        void followDeferredWorktreeSetup({
          target,
          read: () => Promise.resolve(state.list),
          signal,
          recheckMs: RECHECK_MS,
          onSettled,
        }).then(settle);
      },
      resolvePendingEffective: () =>
        Promise.resolve({ effectiveScripts: { setup: 'pnpm install' } }),
    },
  });
  const options: CreateWorktreeServiceOptions = {
    workspaceId: 'ws-1',
    startPostCreateSetup: true,
    onGitReady: (event) => events.push(`ready:${event.branchName}`),
    onGitFailed: (event) => {
      failures.push(event);
      events.push('failed');
    },
    onGitSetupSettled: (event) => events.push(`settled:${event.outcome}`),
  };
  const state: Harness = {
    route,
    worktreeId,
    sent,
    events,
    failures,
    claims,
    settled,
    list: listed(rowIn(worktreeId, 'pending')),
    advertised: 2,
    loseReply: false,
    create: (submissionId) =>
      route.createSingleRepo(
        {
          workspaceId: 'ws-1',
          workspaceKind: 'single-repo',
          branch: { kind: 'default' },
          base: { kind: 'repository-default' },
          deferGitSetupOnMain: true,
          ...(submissionId !== undefined && { submissionId }),
        },
        options,
        WINDOW_CALLER,
      ),
  };
  return state;
}

export function registerDeferredWorktreeSetupRouteSuite(): void {
  describe('a window create answers before its Git checkout', () => {
    let lifetime: AbortController;
    beforeEach(() => {
      lifetime = new AbortController();
    });
    afterEach(() => {
      lifetime.abort();
    });

    it('answers the pending row at once, then announces it ready and runs its setup script once', async () => {
      const h = harness(lifetime.signal);
      const outcome = await h.create();

      expect(h.sent).toEqual([
        expect.objectContaining({ revision: 2, setup: 'deferred' }),
      ]);
      expect(outcome?.response).toMatchObject({
        id: h.worktreeId,
        branchName: 'reserved',
        setupPhase: 'git-pending',
        trackedBaseBranch: 'main',
        effectiveScripts: { setup: 'pnpm install' },
      });
      expect(h.events).toEqual([]);
      expect(isWorktreeGitSetupPending('ws-1', h.worktreeId)).toBe(true);

      h.list = listed(rowIn(h.worktreeId, 'complete'));
      await h.settled;
      expect(h.events).toEqual([
        'ready:promoted',
        'post-create',
        'settled:ready',
      ]);
      expect(isWorktreeGitSetupPending('ws-1', h.worktreeId)).toBe(false);
      expect(h.claims).toEqual([
        {
          workspaceId: 'ws-1',
          worktreeId: h.worktreeId,
          createdAt: CREATED_AT,
        },
      ]);
    });

    it('reports a failed setup with the reason its row records', async () => {
      const h = harness(lifetime.signal);
      await h.create();
      h.list = listed(rowIn(h.worktreeId, 'recovery-required'));
      await h.settled;
      expect(h.events).toEqual(['failed', 'settled:failed']);
      expect(h.failures).toEqual([
        {
          projectId: 'ws-1',
          worktreeId: h.worktreeId,
          error: HEALTH_ISSUE.gitError,
          healthIssue: HEALTH_ISSUE,
        },
      ]);
      endWorktreeGitSetup('ws-1', h.worktreeId);
    });

    it.each([undefined, 1])(
      'waits for the checkout on a daemon that advertises revision %s',
      async (advertised) => {
        const h = harness(lifetime.signal);
        h.advertised = advertised;
        h.list = listed(rowIn(h.worktreeId, 'complete'));
        const outcome = await h.create();
        expect(h.sent[0]).not.toHaveProperty('setup');
        expect(h.sent[0]).not.toHaveProperty('revision');
        expect(outcome?.record.setupPhase).toBe('git-ready');
        expect(h.claims).toEqual([undefined]);
        expect(h.events).toEqual([
          'ready:promoted',
          'post-create',
          'settled:ready',
        ]);
      },
    );

    it('replays a create whose answer was lost under its own key, and answers ready if its setup has finished', async () => {
      const h = harness(lifetime.signal);
      const submission = randomUUID();
      h.loseReply = true;
      await expect(h.create(submission)).rejects.toMatchObject({
        payload: { code: WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE },
      });
      h.list = listed(rowIn(h.worktreeId, 'complete'));
      const outcome = await h.create(submission);
      expect(h.sent).toHaveLength(2);
      expect(h.sent[1]).toEqual(h.sent[0]);
      expect(outcome?.response).toMatchObject({
        branchName: 'promoted',
        setupPhase: 'git-ready',
      });
      expect(h.events.filter((event) => event === 'post-create')).toHaveLength(
        1,
      );
    });

    it('never resends a deferred create to a daemon that no longer serves it', async () => {
      const h = harness(lifetime.signal);
      const submission = randomUUID();
      h.loseReply = true;
      await expect(h.create(submission)).rejects.toBeDefined();
      h.advertised = 1;
      await expect(h.create(submission)).rejects.toMatchObject({
        payload: { code: WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE },
      });
      expect(h.sent).toHaveLength(1);
    });

    it('settles only on a list it could read, and only for the same creation', () => {
      const target = {
        workspaceId: 'ws-1',
        worktreeId: 'wt-1',
        createdAt: CREATED_AT,
      };
      for (const authority of ['partial', 'unreadable'] as const)
        expect(
          deferredWorktreeSetupSettlement(target, { authority, worktrees: [] }),
        ).toBeNull();
      expect(
        deferredWorktreeSetupSettlement(
          target,
          listed({
            ...rowIn('wt-1', 'complete'),
            createdAt: '2026-12-24T11:00:00.000Z',
          }),
        ),
      ).toEqual({ state: 'cancelled' });
      const promotedButBroken: WorktreeData = {
        ...rowIn('wt-1', 'recovery-required'),
        setupPhase: 'git-ready',
      };
      expect(
        deferredWorktreeSetupSettlement(target, listed(promotedButBroken)),
      ).toEqual({ state: 'failed', row: promotedButBroken });
    });
  });

  describe('a pending row found at startup', () => {
    let restores: Array<() => void>;
    let lifetime: AbortController;
    beforeEach(() => {
      restores = [];
      lifetime = new AbortController();
    });
    afterEach(() => {
      lifetime.abort();
      for (const restore of restores.splice(0)) restore();
    });

    const page = (
      running: boolean,
      clientInstanceId?: string,
    ): DaemonOperationListAnswer => ({
      state: 'listed',
      page: {
        items: running ? [runningSetup(clientInstanceId)] : [],
        nextCursor: null,
        eventsCursor: { daemonEpoch: randomUUID(), sequence: 1 },
      },
    });

    async function resume(
      ask: () => Promise<DaemonOperationListAnswer>,
      read: () => DeferredWorktreeSetupRead,
      worktreeId: string,
    ): Promise<{ readonly events: string[]; readonly changed: Promise<void> }> {
      const events: string[] = [];
      let change: () => void = () => undefined;
      const changed = new Promise<void>((resolve) => {
        change = resolve;
      });
      restores.push(
        registerDaemonOperationListRoute({
          ask,
          list: () => Promise.resolve(null),
        }),
      );
      const spy = jest
        .spyOn(persistence, 'readWorkspaceWorktreesUnlocked')
        .mockImplementation(() => {
          const { authority, worktrees } = read();
          return Promise.resolve({ authority, worktrees: [...worktrees] });
        });
      restores.push(() => spy.mockRestore());
      await resumeDaemonWorktreeSetup({
        target: { workspaceId: 'ws-1', worktreeId, createdAt: CREATED_AT },
        signal: lifetime.signal,
        recheckMs: RECHECK_MS,
        expose: () => {
          events.push('expose');
          return Promise.resolve();
        },
        onReady: (row, desktopCreated) =>
          events.push(
            `ready:${row.branchName}${desktopCreated ? '' : ':not-ours'}`,
          ),
        onChanged: () => {
          events.push('changed');
          change();
        },
      });
      return { events, changed };
    }

    it('keeps a row its daemon is still setting up, and announces it ready', async () => {
      const worktreeId = randomUUID();
      let rows = listed(rowIn(worktreeId, 'pending'));
      const { events, changed } = await resume(
        () => Promise.resolve(page(true)),
        () => rows,
        worktreeId,
      );
      expect(events).toEqual([]);
      expect(isWorktreeGitSetupPending('ws-1', worktreeId)).toBe(true);
      rows = listed(rowIn(worktreeId, 'complete'));
      await changed;
      expect(events).toEqual(['ready:promoted', 'changed']);
    });

    it('leaves the setup script alone when another client asked for the setup', async () => {
      const worktreeId = randomUUID();
      const { events, changed } = await resume(
        () => Promise.resolve(page(true, 'another-client')),
        () => listed(rowIn(worktreeId, 'complete')),
        worktreeId,
      );
      await changed;
      expect(events).toEqual(['ready:promoted:not-ours', 'changed']);
    });

    it('hands the row to repair when the daemon has no running setup', async () => {
      const { events } = await resume(
        () => Promise.resolve(page(false)),
        () => listed(),
        randomUUID(),
      );
      expect(events).toEqual(['expose']);
    });

    it('hands the row to repair when the daemon keeps no list of setups', async () => {
      const { events } = await resume(
        () => Promise.resolve({ state: 'unserved' }),
        () => listed(),
        randomUUID(),
      );
      expect(events).toEqual(['expose']);
    });

    it.each(['held back', 'refusing connections'])(
      'asks again instead of marking a live setup broken while the daemon is %s',
      async (outage) => {
        const worktreeId = randomUUID();
        let asked = 0;
        const down = (): boolean => asked < 3;
        const running: CoreOperationListResult = {
          items: [runningSetup()],
          nextCursor: null,
          eventsCursor: { daemonEpoch: randomUUID(), sequence: 1 },
        };
        const route = createDaemonOperationListRoute({
          platform: 'linux',
          reachable: () => {
            asked += 1;
            return outage !== 'held back' || !down();
          },
          session: () =>
            down()
              ? Promise.reject(new Error('refused'))
              : Promise.resolve({
                  manifest: { has: () => true },
                  query: jest.fn().mockResolvedValue(running),
                }),
          unreachableReason: () => 'host_unavailable',
        });
        const { events, changed } = await resume(
          () => route.ask({}),
          () => listed(rowIn(worktreeId, 'complete')),
          worktreeId,
        );
        expect(events).toEqual([]);
        await changed;
        expect(asked).toBe(3);
        expect(events).toEqual(['ready:promoted', 'changed']);
      },
    );

    it('asks again after a failed answer instead of marking a live setup broken', async () => {
      const worktreeId = randomUUID();
      let asked = 0;
      const { events, changed } = await resume(
        () => {
          asked += 1;
          return asked < 3
            ? Promise.reject(new Error('busy'))
            : Promise.resolve(page(true));
        },
        () => listed(rowIn(worktreeId, 'complete')),
        worktreeId,
      );
      await changed;
      expect(events).toEqual(['ready:promoted', 'changed']);
    });
  });

  describe('an archive of a worktree that waits for git', () => {
    const listing = (
      ...items: OperationRecord[]
    ): DaemonOperationListAnswer => ({
      state: 'listed',
      page: {
        items,
        nextCursor: null,
        eventsCursor: { daemonEpoch: randomUUID(), sequence: 1 },
      },
    });
    type Answer = 'running' | 'none' | 'unserved' | 'unreachable' | 'failing';
    const answers: Record<Answer, () => Promise<DaemonOperationListAnswer>> = {
      running: () => Promise.resolve(listing(runningSetup())),
      none: () => Promise.resolve(listing()),
      unserved: () => Promise.resolve({ state: 'unserved' }),
      unreachable: () => Promise.resolve({ state: 'unreachable' }),
      failing: () => Promise.reject(new Error('busy')),
    };
    let root: string;
    let restores: Array<() => void>;

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'canopy-live-setup-'));
      restores = [];
    });
    afterEach(async () => {
      for (const restore of restores.splice(0)) restore();
      await rm(root, { recursive: true, force: true });
    });

    it.each<
      [
        string,
        {
          readonly answer: Answer;
          readonly kind?: 'single-repo' | 'multi-repo';
          readonly row?: 'pending' | 'complete' | 'recovery-required';
          readonly git?: string | null;
          readonly here?: true;
          readonly retained?: false;
        },
        boolean,
      ]
    >([
      ['git writes the files', { answer: 'running' }, true],
      ['git has not made the folder', { answer: 'running', git: null }, false],
      ['no setup is left running', { answer: 'none' }, false],
      [
        'no setup is left running and only the app still follows it',
        { answer: 'none', here: true },
        false,
      ],
      [
        'the setup has failed',
        { answer: 'running', row: 'recovery-required' },
        false,
      ],
      ['the setup is over', { answer: 'running', row: 'complete' }, false],
      ['the service is away', { answer: 'unreachable', here: true }, false],
      ['the service does not answer', { answer: 'failing' }, false],
      [
        'the app itself runs the setup',
        { answer: 'unserved', here: true },
        true,
      ],
      [
        'the app sets up the first of several repositories',
        {
          answer: 'none',
          kind: 'multi-repo',
          git: 'repos/api',
          here: true,
        },
        true,
      ],
      [
        'several repositories were left half set up',
        { answer: 'none', kind: 'multi-repo', git: 'repos/api' },
        false,
      ],
      [
        'it is removed without an archive',
        { answer: 'running', retained: false },
        false,
      ],
    ])(
      'when %s',
      async (
        _when,
        {
          answer,
          kind = 'single-repo',
          row = 'pending',
          git = '',
          here,
          retained,
        },
        refused,
      ) => {
        const worktreeId = randomUUID();
        if (git !== null) {
          await mkdir(join(root, git), { recursive: true });
          await writeFile(join(root, git, '.git'), 'gitdir: elsewhere');
        }
        const spies = [
          jest.spyOn(paths, 'getWorkspaceWorktreeDir').mockReturnValue(root),
          jest
            .spyOn(paths, 'getWorkspaceWorktreeReposDir')
            .mockReturnValue(join(root, 'repos')),
          jest
            .spyOn(persistence, 'readWorkspaceWorktrees')
            .mockResolvedValue([rowIn(worktreeId, row)]),
        ];
        restores.push(
          ...spies.map((spy) => (): void => spy.mockRestore()),
          registerDaemonOperationListRoute({
            list: () => Promise.resolve(null),
            ask: answers[answer],
          }),
        );
        if (here) {
          const settle = beginWorktreeGitSetup('ws-1', worktreeId);
          restores.push(() => settle('ready'));
        }
        const check = assertWorktreeNotSettingUp(
          {
            workspaceId: 'ws-1',
            worktreeId,
            ...(retained === false && { retainAsArchivedContainer: false }),
          },
          kind,
        );
        if (refused)
          await expect(check).rejects.toMatchObject({
            reason: 'busy',
            message: WORKTREE_SETTING_UP_MESSAGE,
          });
        else await expect(check).resolves.toBeUndefined();
      },
    );
  });

  describe('a setup script the app never started', () => {
    let root: string;
    let ledger: ReturnType<typeof createCoreOperationAdapter>;
    let restores: Array<() => void>;
    let rows: WorktreeData[];

    const openLedger = (): void => {
      ledger = createCoreOperationAdapter({
        ledgerPath: () => operationLedgerPath(root),
      });
      restores.push(
        registerWorktreeSetupScriptClaims(ledger.service),
        registerDaemonOperationListRoute({
          list: () => Promise.resolve(null),
          ask: async ({ kinds, pageSize }) => {
            const { items } = await ledger.service.list({
              ...(kinds && { kinds }),
              limit: pageSize ?? 100,
            });
            return {
              state: 'listed',
              page: {
                items,
                nextCursor: null,
                eventsCursor: { daemonEpoch: randomUUID(), sequence: 1 },
              },
            };
          },
        }),
      );
    };
    const closeLedger = (): void => {
      for (const restore of restores.splice(0)) restore();
      ledger.close();
    };
    const finishSetup = async (
      worktreeId: string,
      status: 'completed' | 'cancelled' = 'completed',
      clientInstanceId: string = DESKTOP_WORKTREE_CREATE_CLIENT_ID,
    ): Promise<void> => {
      await ledger.service.admitFinished(
        {
          kind: 'core.worktree.create.setup',
          status: 'running',
          origin: {
            kind: 'client',
            sourceId: 'local-user',
            context: { worktreeCreatedAt: CREATED_AT, clientInstanceId },
          },
          owner: { kind: 'principal', id: 'local-user' },
          scope: { workspaceId: 'ws-1', worktreeId },
        },
        { status },
      );
    };
    const restart = (): void => {
      closeLedger();
      openLedger();
    };
    const resume = async (
      delivered = true,
    ): Promise<{
      readonly started: DeferredWorktreeSetupTarget[];
      readonly told: DeferredWorktreeSetupTarget[];
    }> => {
      const started: DeferredWorktreeSetupTarget[] = [];
      const told: DeferredWorktreeSetupTarget[] = [];
      await resumeWorktreeSetupScripts({
        start: (target) => started.push(target),
        tell: (target) => {
          told.push(target);
          return Promise.resolve(delivered);
        },
      });
      return { started, told };
    };
    const readySetup = async (): Promise<DeferredWorktreeSetupTarget> => {
      const worktreeId = randomUUID();
      rows = [rowIn(worktreeId, 'complete')];
      await finishSetup(worktreeId);
      return { workspaceId: 'ws-1', worktreeId, createdAt: CREATED_AT };
    };

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'canopy-setup-claim-'));
      restores = [];
      rows = [];
      openLedger();
      jest
        .spyOn(persistence, 'readWorkspaceWorktreesUnlocked')
        .mockImplementation(() =>
          Promise.resolve({ authority: 'ok', worktrees: rows }),
        );
    });
    afterEach(async () => {
      closeLedger();
      jest.mocked(persistence.readWorkspaceWorktreesUnlocked).mockRestore();
      await rm(root, { recursive: true, force: true });
    });

    it('is owed at the next start, runs for one of two callers, and never again after a restart', async () => {
      const target = await readySetup();
      expect(await resume()).toEqual({ started: [target], told: [] });

      const run = jest.fn(() => Promise.resolve());
      const ran = await Promise.all([
        runWorktreeSetupScriptOnce(target, run),
        runWorktreeSetupScriptOnce(target, run),
      ]);
      expect(ran).toEqual([true, false]);

      restart();
      expect(await resume()).toEqual({ started: [], told: [] });
      expect(await runWorktreeSetupScriptOnce(target, run)).toBe(false);
      expect(run).toHaveBeenCalledTimes(1);
    });

    it('still runs once when its claim was saved but the answer was lost', async () => {
      const target = await readySetup();
      const { service } = ledger;
      let admitted = 0;
      restores.push(
        registerWorktreeSetupScriptClaims({
          admit: async (...request) => {
            const answer = await service.admit(...request);
            admitted += 1;
            if (admitted === 1) throw new Error('connection lost');
            return answer;
          },
          finishOrRecord: (...terminal) => service.finishOrRecord(...terminal),
        }),
      );
      const run = jest.fn(() => Promise.resolve());
      expect(await runWorktreeSetupScriptOnce(target, run, RECHECK_MS)).toBe(
        true,
      );
      expect(admitted).toBe(2);
      expect(run).toHaveBeenCalledTimes(1);
      restart();
      expect(await resume()).toEqual({ started: [], told: [] });
    });

    it.each(['before the script starts', 'while the script runs'])(
      'tells the person at the next start, and never reruns it, when the app quits %s',
      async (moment) => {
        const target = await readySetup();
        const { service } = ledger;
        const quit: () => void = registerWorktreeSetupScriptClaims({
          admit: async (...request) => {
            const answer = await service.admit(...request);
            if (moment === 'before the script starts') quit();
            return answer;
          },
          finishOrRecord: (...terminal) => service.finishOrRecord(...terminal),
        });
        const run = jest.fn(() => {
          quit();
          return Promise.resolve();
        });
        await runWorktreeSetupScriptOnce(target, run);
        expect(run).toHaveBeenCalledTimes(
          moment === 'before the script starts' ? 0 : 1,
        );

        restart();
        expect(await resume(false)).toEqual({ started: [], told: [target] });
        restart();
        expect(await resume()).toEqual({ started: [], told: [target] });
        restart();
        expect(await resume()).toEqual({ started: [], told: [] });
      },
    );

    it('is not reported while this app is still running it', async () => {
      const target = await readySetup();
      let reported: Awaited<ReturnType<typeof resume>> | undefined;
      await runWorktreeSetupScriptOnce(target, async () => {
        reported = await resume();
      });
      expect(reported).toEqual({ started: [], told: [] });
    });

    it('stays owed when the app quits before the claim could be recorded', async () => {
      const target = await readySetup();
      const run = jest.fn(() => Promise.resolve());
      const quit: () => void = registerWorktreeSetupScriptClaims({
        admit: () => {
          quit();
          return Promise.reject(new Error('unavailable'));
        },
        finishOrRecord: () => Promise.resolve(null),
      });
      expect(await runWorktreeSetupScriptOnce(target, run, RECHECK_MS)).toBe(
        false,
      );
      expect(run).not.toHaveBeenCalled();
      restart();
      expect(await resume()).toEqual({ started: [target], told: [] });
    });

    it('is not owed by a setup another client asked for', async () => {
      const worktreeId = randomUUID();
      rows = [rowIn(worktreeId, 'complete')];
      await finishSetup(worktreeId, 'completed', 'another-client');
      expect(await resume()).toEqual({ started: [], told: [] });
    });

    it('shows an unconfirmed setup as a failed script the person can run again', async () => {
      const send = jest.fn();
      const params = {
        projectId: 'ws-1',
        worktreeId: randomUUID(),
        project: { repoPath: root, scripts: { setup: 'pnpm install' } },
      };
      expect(
        await reportUnconfirmedProjectWorktreeSetup({
          ...params,
          getWindow: () => null,
        }),
      ).toBe(false);
      expect(
        await reportUnconfirmedProjectWorktreeSetup({
          ...params,
          getWindow: () => ({
            isDestroyed: (): boolean => false,
            webContents: {
              isCrashed: (): boolean => false,
              isDestroyed: (): boolean => false,
              send,
              mainFrame: { detached: false, isDestroyed: (): boolean => false },
            },
          }),
        }),
      ).toBe(true);
      expect(send.mock.calls.map(([channel]: unknown[]) => channel)).toEqual([
        IPC_CHANNELS.scriptStarted,
        IPC_CHANNELS.scriptOutput,
        IPC_CHANNELS.scriptComplete,
      ]);
      expect(send).toHaveBeenLastCalledWith(
        IPC_CHANNELS.scriptComplete,
        expect.objectContaining({
          worktreeId: params.worktreeId,
          result: expect.objectContaining({
            success: false,
            exitCode: 1,
          }) as unknown,
        }),
      );
    });

    it('is not owed by a cancelled setup, a removed or broken worktree, or one still setting up here', async () => {
      const [cancelled, removed, broken, live] = [
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
      ];
      rows = [
        rowIn(cancelled, 'complete'),
        rowIn(broken, 'recovery-required'),
        rowIn(live, 'complete'),
      ];
      await finishSetup(cancelled, 'cancelled');
      for (const worktreeId of [removed, broken, live])
        await finishSetup(worktreeId);
      const settle = beginWorktreeGitSetup('ws-1', live);
      expect(await resume()).toEqual({ started: [], told: [] });
      settle('ready');
    });
  });
}
