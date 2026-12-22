/**
 * CAN-9912 S3f migration golden: the PR poller's prState advance, ported from
 * desktop main/lib/github-poller.ts, keeps desktop's order. A snapshot
 * advance that fires configured hooks records them in one ledger write
 * (sorted triggers, one occurrence per trigger, retried as the same keyed
 * write while the ledger is unavailable, settled by the last write's own
 * outcome after a deadline). Hooks of repositories that advanced still
 * dispatch when a later repository fails or the read identity changed, and
 * then no status is published. A merge retargets dependent worktrees and arms
 * archive-on-merge; status publishes and persists last.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PersistedPrSnapshotFileV1 } from '@canopy/protocol/github-pr-state';
import type { HookTriggerName } from '@canopy/protocol/hook-triggers';

import { CanopyOperationError } from '../../../runtime/errors';
import { HookFiring, type InitiatedWorkAcceptance } from '../../initiated-work';
import { OperationService, RemoteOperationService } from '../../operations';
import { OperationLedger } from '../../operations/ledger';
import { OperationLedgerError } from '../../operations/ledger/errors';
import { InitiatedWorkEngine } from '../../initiated-work/engine';
import type {
  HookAction,
  HookOverrides,
} from '../../workspace/workspace-config-types';
import {
  createPrPollerAdvance,
  prHookOccurrenceKey,
  prHookRef,
  type AdvanceTrackedEntry,
  type PrHookDispatch,
  type PrPollerAdvanceEvent,
  type PrPollerAdvancePorts,
} from '../pr-poller-advance';
import { type PrPollerGuard, withReadIdentity } from '../pr-poller-guard';
import type {
  PrReadIdentity,
  RepoRefreshRead,
  RepoRefreshTarget,
} from '../pr-poller-refresh';
import type { PrStatusData } from '../pr-tracking-model';

const COMMAND: HookAction = { type: 'command', command: 'true' };
const T0 = Date.parse('2026-12-17T12:00:00.000Z');

const PROJECT: RepoRefreshTarget = {
  target: 'project',
  repoName: 'app',
  repoPath: '/repo/app',
  repoStorageKey: 'project-root',
};

function repoTarget(repoId: string): RepoRefreshTarget {
  return {
    target: 'workspace-repo',
    repoId,
    repoName: repoId,
    repoPath: `/ws/${repoId}`,
    repoStorageKey: repoId,
  };
}

function snapshot(
  fullName: string,
  state: 'open' | 'merged' = 'open',
): PersistedPrSnapshotFileV1 {
  return {
    capturedAt: '2026-12-17T11:59:00.000Z',
    repository: { fullName },
    pr: {
      number: 7,
      state,
      mergedAt: state === 'merged' ? '2026-12-17T11:58:00.000Z' : null,
    },
    branch: { headSha: 'abc123', baseRefName: 'main' },
  } as unknown as PersistedPrSnapshotFileV1;
}

const STATUS = { prNumber: 7, state: 'open' } as unknown as PrStatusData;

function read(
  target: RepoRefreshTarget,
  hooks: Record<string, HookAction[] | null> | null,
  fullName = 'acme/app',
): RepoRefreshRead {
  return {
    dispatchScope: { credentialScope: 'pat:1' },
    authenticationScope: 'pat:1',
    credentialScope: 'pat:1',
    remote: { owner: 'acme', repo: fullName.split('/')[1] ?? 'app' },
    target,
    branchName: 'feature',
    hookActionsByTrigger: hooks,
    includeCommentCollections: false,
    trackingData: {
      status: STATUS,
      snapshot: snapshot(fullName),
      branchName: 'feature',
      remote: { owner: 'acme', repo: 'app' },
    },
  };
}

type AdvanceArgs = Parameters<
  PrPollerAdvancePorts<PrReadIdentity>['advance']
>[0];

interface Harness {
  ports: PrPollerAdvancePorts<PrReadIdentity>;
  entry: AdvanceTrackedEntry;
  calls: string[];
  events: PrPollerAdvanceEvent[];
  dispatches: PrHookDispatch[];
  advances: AdvanceArgs[];
  ledgerWrites: Array<Parameters<HookFiring['acceptOccurrence']>[0]>;
  persisted: unknown[];
  detached: Array<() => PromiseLike<unknown>>;
  /** The worktree guard: false once stopped or the entry is replaced. */
  guard: PrPollerGuard;
  stop(): void;
}

function harness(
  overrides: Partial<PrPollerAdvancePorts<PrReadIdentity>> = {},
  triggers: (args: AdvanceArgs) => HookTriggerName[] = () => [],
): Harness {
  const entry: AdvanceTrackedEntry = {
    createdAt: '2026-12-01T00:00:00.000Z',
    lastStatus: null,
    lastCheckedAt: 0,
    lastPersistedStatus: undefined,
  };
  let stopped = false;
  const sampledCreatedAt = entry.createdAt;
  const h: Omit<Harness, 'ports'> = {
    entry,
    guard: () => !stopped && entry.createdAt === sampledCreatedAt,
    stop: () => {
      stopped = true;
    },
    calls: [],
    events: [],
    dispatches: [],
    advances: [],
    ledgerWrites: [],
    persisted: [],
    detached: [],
  };
  const ports: PrPollerAdvancePorts<PrReadIdentity> = {
    ensureTracked: () => entry,
    trackedEntry: () => entry,
    isReadAvailable: () => Promise.resolve(true),
    readPausedHookKeys: () => {
      h.calls.push('readPaused');
      return Promise.resolve(new Set(['project:pr:merged']));
    },
    verifyIdentity: (r) => Promise.resolve(r.credentialScope),
    identityCurrent: () => true,
    advance: async (args) => {
      h.advances.push(args);
      h.calls.push(`advance:${args.repoStorageKey}`);
      const fired = triggers(args);
      const current = args.currentSnapshot;
      if (fired.length > 0 && args.commit && current)
        await args.commit.accept({
          subject: `${args.projectId}\0${args.worktreeId}\0${args.repoStorageKey}`,
          head: 'head-1',
          triggers: fired,
          currentSnapshot: current,
        });
      if (current && fired.includes('pr:merged') && args.stands?.())
        await args.retarget?.apply(current);
      return {
        triggers: fired,
        currentSnapshot: current,
        currentSnapshotPath: `/state/${args.repoStorageKey}/current.json`,
        previousSnapshotPath: `/state/${args.repoStorageKey}/previous.json`,
      };
    },
    hookFiring: () => ({
      acceptOccurrence: (input) => {
        h.ledgerWrites.push(input);
        h.calls.push('ledger');
        return Promise.resolve(
          input.firings.map(
            (_, index): InitiatedWorkAcceptance => ({
              status: 'accepted',
              operationId: `op-${index}`,
            }),
          ),
        );
      },
    }),
    committedHead: () => Promise.resolve(null),
    deliver: (write) => write(),
    observeAdvance: () => Promise.resolve(),
    retargetDependents: (merged) => {
      h.calls.push(`retarget:${merged.mergedRepoFullName}`);
      merged.committed({
        projectId: 'p1',
        worktreeId: 'w2',
        previousBaseBranch: merged.mergedBranchName,
        nextBaseBranch: merged.mergedIntoBranchName,
      });
      return Promise.resolve();
    },
    armArchiveOnMerge: () => Promise.resolve(),
    trackDetachedWork: (start) => {
      h.detached.push(start);
    },
    dispatchHooks: (dispatch) => {
      h.calls.push('dispatch');
      h.dispatches.push(dispatch);
    },
    persistStatus: (_p, _w, _previous, status) => {
      h.calls.push('persist');
      h.persisted.push(status);
      return Promise.resolve(true);
    },
    emit: (event) => {
      h.calls.push(`emit:${event.type}`);
      h.events.push(event);
    },
    warn: () => undefined,
    now: () => T0,
    resolveTargets: () => Promise.resolve([PROJECT]),
    isMultiRepo: () => false,
    hookActions: () => Promise.resolve({ 'pr:merged': [COMMAND] }),
    ...overrides,
  };
  return { ...h, ports };
}

export function registerPrPollerAdvanceSuite(): void {
  describe('PR poller prState advance (CAN-9912 S3f)', () => {
    it('records an advance and its sorted hook firings in one ledger write, then dispatches and publishes', async () => {
      const h = harness({}, () => ['pr:merged', 'pr:create']);
      const advance = createPrPollerAdvance(h.ports);
      const status = await advance.applyRepoRefreshes(
        'p1',
        'w1',
        [read(PROJECT, { 'pr:create': [COMMAND], 'pr:merged': [COMMAND] })],
        5,
        h.guard,
      );

      expect(h.ledgerWrites).toHaveLength(1);
      const [write] = h.ledgerWrites;
      expect(write?.head).toEqual({
        source: 'github.pr',
        subject: 'p1\0w1\0project-root',
        value: 'head-1',
      });
      // Catalog order: pr:create precedes pr:merged.
      expect(write?.firings.map((firing) => firing.hook.triggerName)).toEqual([
        'pr:create',
        'pr:merged',
      ]);
      expect(write?.firings[0]).toEqual({
        hook: {
          hookKey: 'project:pr:create',
          triggerName: 'pr:create',
          target: 'project',
        },
        occurrenceKey: 'github:acme/app#7:pr:create:2026-12-17T11:59:00.000Z',
        pullRequest: { repository: 'acme/app', number: 7 },
      });
      expect(h.dispatches).toHaveLength(1);
      expect(h.dispatches[0]).toMatchObject({
        triggerNames: ['pr:merged', 'pr:create'],
        pausedHookKeys: new Set(['project:pr:merged']),
        timeoutSeconds: 300,
      });
      expect(Array.from(h.dispatches[0]?.acceptances.entries() ?? [])).toEqual([
        ['pr:create', { status: 'accepted', operationId: 'op-0' }],
        ['pr:merged', { status: 'accepted', operationId: 'op-1' }],
      ]);
      expect(status).toEqual({
        repos: [
          {
            repoId: 'app',
            repoName: 'app',
            status: STATUS,
            prLookupAvailable: true,
          },
        ],
        lastCheckedAt: new Date(T0).toISOString(),
      });
      // Retargets start with the advance; their event, the hook dispatch and
      // the status follow once every repository advanced.
      expect(h.calls).toEqual([
        'advance:project-root',
        'ledger',
        'retarget:acme/app',
        'readPaused',
        'emit:dependent_base_branches_updated',
        'dispatch',
        'emit:pr_status',
        'persist',
      ]);
      expect(h.entry).toMatchObject({
        lastStatus: status,
        lastCheckedAt: T0,
        lastPersistedStatus: status,
      });
      // The read's credential scope rides on the snapshot it advances from.
      expect(h.advances[0]).toMatchObject({
        credentialScope: 'pat:1',
        currentSnapshot: { credentialScope: 'pat:1' },
        worktreeCreatedAt: '2026-12-01T00:00:00.000Z',
        branchName: 'feature',
      });
    });

    it('advances without a commit when hooks are unresolved, and fires nothing', async () => {
      const h = harness({}, () => ['pr:create']);
      const advance = createPrPollerAdvance(h.ports);
      await advance.applyRepoRefreshes(
        'p1',
        'w1',
        [read(PROJECT, null)],
        5,
        h.guard,
      );
      expect(h.advances[0]?.commit).toBeUndefined();
      expect(h.advances[0]?.committedHead).toEqual(expect.any(Function));
      expect(h.ledgerWrites).toEqual([]);
      expect(h.dispatches).toEqual([]);
    });

    it('retries an unavailable ledger as the same keyed write', async () => {
      const failures = [new OperationLedgerError('WRITER_UNAVAILABLE', 'busy')];
      const delivered: unknown[] = [];
      const h = harness(
        {
          hookFiring: () => ({
            acceptOccurrence: (): Promise<InitiatedWorkAcceptance[]> => {
              const failure = failures.shift();
              return failure
                ? Promise.reject(failure)
                : Promise.resolve([{ status: 'accepted', operationId: 'op' }]);
            },
          }),
          deliver: async (write) => {
            for (;;) {
              try {
                return await write();
              } catch (error) {
                delivered.push(error);
                if (
                  !(error instanceof CanopyOperationError) ||
                  error.payload.retry.kind !== 'same_idempotency_key'
                )
                  throw error;
              }
            }
          },
        },
        () => ['pr:create'],
      );
      const advance = createPrPollerAdvance(h.ports);
      await advance.applyRepoRefreshes(
        'p1',
        'w1',
        [read(PROJECT, { 'pr:create': [COMMAND] })],
        5,
        h.guard,
      );
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(h.dispatches[0]?.acceptances.get('pr:create')).toEqual({
        status: 'accepted',
        operationId: 'op',
      });
    });

    it('settles a write still committing after the deadline by its own outcome', async () => {
      const h = harness(
        {
          hookFiring: () => ({
            acceptOccurrence: (): Promise<InitiatedWorkAcceptance[]> =>
              Promise.resolve([{ status: 'accepted', operationId: 'late' }]),
          }),
          deliver: async (write) => {
            void write();
            return Promise.reject(new Error('deadline'));
          },
        },
        () => ['pr:create'],
      );
      const advance = createPrPollerAdvance(h.ports);
      await advance.applyRepoRefreshes(
        'p1',
        'w1',
        [read(PROJECT, { 'pr:create': [COMMAND] })],
        5,
        h.guard,
      );
      expect(h.dispatches[0]?.acceptances.get('pr:create')).toEqual({
        status: 'accepted',
        operationId: 'late',
      });
    });

    it('keeps a ledger refusal that was not retryable, and the snapshot does not advance', async () => {
      const refusal = new OperationLedgerError('NEWER_STATE', 'newer');
      const h = harness(
        {
          hookFiring: () => ({
            acceptOccurrence: (): Promise<InitiatedWorkAcceptance[]> =>
              Promise.reject(refusal),
          }),
          deliver: (write) => write(),
        },
        () => ['pr:create'],
      );
      const advance = createPrPollerAdvance(h.ports);
      await expect(
        advance.applyRepoRefreshes(
          'p1',
          'w1',
          [read(PROJECT, { 'pr:create': [COMMAND] })],
          5,
          h.guard,
        ),
      ).rejects.toBe(refusal);
      expect(h.dispatches).toEqual([]);
      expect(h.events).toEqual([]);
      expect(h.persisted).toEqual([]);
    });

    it('still dispatches earlier repositories when a later advance fails, and publishes nothing', async () => {
      const failure = new Error('disk');
      const h = harness({}, () => ['pr:create']);
      const base = h.ports.advance.bind(h.ports);
      h.ports.advance = (args): ReturnType<typeof base> =>
        args.repoStorageKey === 'b' ? Promise.reject(failure) : base(args);
      const advance = createPrPollerAdvance(h.ports);
      await expect(
        advance.applyRepoRefreshes(
          'p1',
          'w1',
          [
            read(repoTarget('a'), { 'pr:create': [COMMAND] }),
            read(repoTarget('b'), { 'pr:create': [COMMAND] }),
          ],
          5,
          h.guard,
        ),
      ).rejects.toBe(failure);
      expect(h.dispatches.map((d) => d.target.repoId)).toEqual(['a']);
      expect(h.ledgerWrites[0]?.firings[0]?.hook).toEqual({
        hookKey: 'workspace-repo:a:pr:create',
        triggerName: 'pr:create',
        target: 'workspace-repo',
        repoId: 'a',
      });
      expect(h.events).toEqual([]);
      expect(h.persisted).toEqual([]);
    });

    it('stops at a repository read under a stale identity and throws after earlier dispatches', async () => {
      const h = harness(
        {
          identityCurrent: (identity) =>
            (identity as Partial<RepoRefreshRead>).target?.repoId !== 'b',
        },
        () => ['pr:create'],
      );
      const advance = createPrPollerAdvance(h.ports);
      await expect(
        advance.applyRepoRefreshes(
          'p1',
          'w1',
          [
            read(repoTarget('a'), { 'pr:create': [COMMAND] }),
            read(repoTarget('b'), { 'pr:create': [COMMAND] }),
          ],
          5,
          h.guard,
        ),
      ).rejects.toThrow('The PR read no longer stands');
      expect(h.advances.map((a) => a.repoStorageKey)).toEqual(['a']);
      expect(h.dispatches).toHaveLength(1);
      expect(h.persisted).toEqual([]);
    });

    it('admits no hook and publishes nothing when the identity changes while the advance stages', async () => {
      let current = true;
      const h = harness({ identityCurrent: (): boolean => current }, () => [
        'pr:create',
      ]);
      const base = h.ports.advance.bind(h.ports);
      h.ports.advance = (args): ReturnType<typeof base> => {
        // The account switches after the read was verified.
        current = false;
        return base(args);
      };
      const advance = createPrPollerAdvance(h.ports);
      await expect(
        advance.applyRepoRefreshes(
          'p1',
          'w1',
          [read(PROJECT, { 'pr:create': [COMMAND] })],
          5,
          h.guard,
        ),
      ).rejects.toThrow('The PR read no longer stands');
      expect(h.ledgerWrites).toEqual([]);
      expect(h.dispatches).toEqual([]);
      expect(h.events).toEqual([]);
      expect(h.persisted).toEqual([]);
    });

    it('reuses the read guard the refresh built: a read whose identity fell and came back still publishes nothing', async () => {
      let current = true;
      const h = harness({ identityCurrent: (): boolean => current }, () => [
        'pr:create',
      ]);
      const refreshed = read(PROJECT, { 'pr:create': [COMMAND] });
      // The refresh's latched guard, which saw the identity fall during the
      // read; by the apply the identity answers true again.
      const stands = withReadIdentity(h.guard, () => current, refreshed);
      current = false;
      expect(stands()).toBe(false);
      current = true;
      const advance = createPrPollerAdvance(h.ports);
      await expect(
        advance.applyRepoRefreshes(
          'p1',
          'w1',
          [{ ...refreshed, stands }],
          5,
          h.guard,
        ),
      ).rejects.toThrow('The PR read no longer stands');
      expect(h.ledgerWrites).toEqual([]);
      expect(h.dispatches).toEqual([]);
      expect(h.events).toEqual([]);
      expect(h.persisted).toEqual([]);
    });

    it('admits no hook and publishes nothing when a re-sync replaces the worktree mid-advance', async () => {
      const h = harness({}, () => ['pr:create']);
      const base = h.ports.advance.bind(h.ports);
      h.ports.advance = (args): ReturnType<typeof base> => {
        // The same ids now name a newer worktree.
        h.entry.createdAt = '2026-12-17T11:59:59.000Z';
        return base(args);
      };
      const advance = createPrPollerAdvance(h.ports);
      await expect(
        advance.applyRepoRefreshes(
          'p1',
          'w1',
          [read(PROJECT, { 'pr:create': [COMMAND] })],
          5,
          h.guard,
        ),
      ).rejects.toThrow('The PR read no longer stands');
      expect(h.advances[0]?.worktreeCreatedAt).toBe('2026-12-01T00:00:00.000Z');
      expect(h.ledgerWrites).toEqual([]);
      expect(h.dispatches).toEqual([]);
      expect(h.events).toEqual([]);
    });

    it('rechecks the read before every ledger attempt, retries included', async () => {
      let current = true;
      let writes = 0;
      const h = harness(
        {
          identityCurrent: (): boolean => current,
          hookFiring: () => ({
            acceptOccurrence: (): Promise<InitiatedWorkAcceptance[]> => {
              writes += 1;
              // The account switches while the first write is refused.
              current = false;
              return Promise.reject(
                new OperationLedgerError('STORAGE_UNAVAILABLE', 'busy'),
              );
            },
          }),
          deliver: async (write) => {
            try {
              return await write();
            } catch {
              return write();
            }
          },
        },
        () => ['pr:create'],
      );
      const advance = createPrPollerAdvance(h.ports);
      await expect(
        advance.applyRepoRefreshes(
          'p1',
          'w1',
          [read(PROJECT, { 'pr:create': [COMMAND] })],
          5,
          h.guard,
        ),
      ).rejects.toThrow('The PR read no longer stands');
      expect(writes).toBe(1);
      expect(h.dispatches).toEqual([]);
    });

    it('tells the bots nothing and retargets nothing for a read that no longer stands', async () => {
      let current = true;
      const observed: unknown[] = [];
      const h = harness(
        {
          identityCurrent: (): boolean => current,
          observeAdvance: (_p, advance) => {
            observed.push(advance);
            return Promise.resolve();
          },
        },
        () => ['pr:merged'],
      );
      const base = h.ports.advance.bind(h.ports);
      h.ports.advance = async (args): ReturnType<typeof base> => {
        current = false;
        await args.observe?.({} as never);
        return base(args);
      };
      const advance = createPrPollerAdvance(h.ports);
      await expect(
        advance.applyRepoRefreshes(
          'p1',
          'w1',
          [read(PROJECT, null)],
          5,
          h.guard,
        ),
      ).rejects.toThrow('The PR read no longer stands');
      expect(observed).toEqual([]);
      expect(h.calls.filter((call) => call.startsWith('retarget'))).toEqual([]);
      expect(h.events).toEqual([]);
    });

    it('refuses an apply whose worktree was replaced since the reads were sampled', async () => {
      const h = harness({}, () => ['pr:create']);
      const advance = createPrPollerAdvance(h.ports);
      await expect(
        advance.applyRepoRefreshes(
          'p1',
          'w1',
          [read(PROJECT, { 'pr:create': [COMMAND] })],
          5,
          () => false,
        ),
      ).rejects.toThrow('The PR read no longer stands');
      expect(h.advances).toEqual([]);
    });

    it('retargets dependents on a merge, announces them once, and arms archive-on-merge', async () => {
      const armed: unknown[] = [];
      const h = harness(
        {
          armArchiveOnMerge: (input) => {
            armed.push(input);
            return Promise.resolve();
          },
        },
        () => ['pr:merged'],
      );
      const merged = read(PROJECT, null);
      if (merged.trackingData?.snapshot)
        merged.trackingData.snapshot = snapshot('acme/app', 'merged');
      const advance = createPrPollerAdvance(h.ports);
      await advance.applyRepoRefreshes('p1', 'w1', [merged], 5, h.guard);
      expect(h.events[0]).toEqual({
        type: 'dependent_base_branches_updated',
        updates: [
          {
            projectId: 'p1',
            worktreeId: 'w2',
            previousBaseBranch: 'feature',
            nextBaseBranch: 'main',
          },
        ],
      });
      expect(h.detached).toHaveLength(1);
      await h.detached[0]?.();
      expect(armed).toEqual([
        {
          workspaceId: 'p1',
          worktreeId: 'w1',
          state: 'merged',
          mergedHead: 'abc123',
          mergedAt: '2026-12-17T11:58:00.000Z',
          stands: expect.any(Function) as unknown,
        },
      ]);
    });

    it('skips an untracked or unreadable worktree without advancing', async () => {
      for (const overrides of [
        { ensureTracked: (): undefined => undefined },
        { isReadAvailable: (): Promise<boolean> => Promise.resolve(false) },
      ]) {
        const h = harness(overrides, () => ['pr:create']);
        const advance = createPrPollerAdvance(h.ports);
        await expect(
          advance.applyRepoRefreshes(
            'p1',
            'w1',
            [read(PROJECT, {})],
            5,
            h.guard,
          ),
        ).resolves.toBeNull();
        expect(h.advances).toEqual([]);
        expect(h.events).toEqual([]);
      }
    });

    it('lists a repository without a read as having no lookup, and advances nothing for it', async () => {
      const h = harness();
      const advance = createPrPollerAdvance(h.ports);
      const noRead: RepoRefreshRead = {
        ...read(PROJECT, null),
        remote: null,
        trackingData: null,
      };
      const status = await advance.applyRepoRefreshes(
        'p1',
        'w1',
        [noRead],
        5,
        h.guard,
      );
      expect(status?.repos).toEqual([
        {
          repoId: 'app',
          repoName: 'app',
          status: null,
          prLookupAvailable: false,
        },
      ]);
      expect(h.advances).toEqual([]);
    });

    it('publishes an empty refresh as null and keeps the persisted status when the row is gone', async () => {
      const h = harness({ persistStatus: () => Promise.resolve(false) });
      h.entry.lastPersistedStatus = null;
      const advance = createPrPollerAdvance(h.ports);
      await expect(
        advance.applyEmptyRefresh('p1', 'w1', h.guard),
      ).resolves.toBeNull();
      expect(h.events).toEqual([
        { type: 'pr_status', projectId: 'p1', worktreeId: 'w1', status: null },
      ]);
      expect(h.entry).toMatchObject({ lastStatus: null, lastCheckedAt: T0 });
      expect(h.entry.lastPersistedStatus).toBeNull();
    });

    it('answers hookActive from the configured hook and the worktree pause', async () => {
      const paused = harness();
      await expect(
        createPrPollerAdvance(paused.ports).isPrHookActiveForRepo({
          projectId: 'p1',
          worktreeId: 'w1',
          triggerName: 'pr:merged',
        }),
      ).resolves.toBe(false);

      const active = harness({
        readPausedHookKeys: () => Promise.resolve(new Set<string>()),
      });
      await expect(
        createPrPollerAdvance(active.ports).isPrHookActiveForRepo({
          projectId: 'p1',
          worktreeId: 'w1',
          triggerName: 'pr:merged',
        }),
      ).resolves.toBe(true);
      await expect(
        createPrPollerAdvance(active.ports).isPrHookActiveForRepo({
          projectId: 'p1',
          worktreeId: 'w1',
          triggerName: 'pr:create',
        }),
      ).resolves.toBe(false);

      const multi = harness({
        isMultiRepo: () => true,
        resolveTargets: () =>
          Promise.resolve([repoTarget('a'), repoTarget('b')]),
        hookActions: (_p, _w, target) =>
          Promise.resolve<HookOverrides>(
            target.repoId === 'b' ? { 'pr:merged': [COMMAND] } : {},
          ),
        readPausedHookKeys: () => Promise.resolve(new Set<string>()),
      });
      const multiAdvance = createPrPollerAdvance(multi.ports);
      await expect(
        multiAdvance.isPrHookActiveForRepo({
          projectId: 'p1',
          worktreeId: 'w1',
          repoId: 'b',
          triggerName: 'pr:merged',
        }),
      ).resolves.toBe(true);
      await expect(
        multiAdvance.isPrHookActiveForRepo({
          projectId: 'p1',
          worktreeId: 'w1',
          repoId: 'missing',
          triggerName: 'pr:merged',
        }),
      ).resolves.toBe(false);
    });

    it('answers hookActive false for a hook paused by a legacy bare trigger name (CAN-10711)', async () => {
      const legacy = harness({
        readPausedHookKeys: () => Promise.resolve(new Set(['pr:merged'])),
      });
      await expect(
        createPrPollerAdvance(legacy.ports).isPrHookActiveForRepo({
          projectId: 'p1',
          worktreeId: 'w1',
          triggerName: 'pr:merged',
        }),
      ).resolves.toBe(false);
    });

    it('keys hooks as desktop does and refuses a workspace repository without an id', () => {
      expect(prHookRef(PROJECT, 'pr:merged').hookKey).toBe('project:pr:merged');
      expect(
        prHookRef({ ...PROJECT, target: 'workspace-root' }, 'pr:merged'),
      ).toEqual({
        hookKey: 'workspace-root:pr:merged',
        triggerName: 'pr:merged',
        target: 'workspace-root',
      });
      expect(() =>
        prHookRef({ ...repoTarget('a'), repoId: undefined }, 'pr:merged'),
      ).toThrow('repoId is required');
      expect(prHookOccurrenceKey(snapshot('acme/app'), 'pr:merged')).toBe(
        'github:acme/app#7:pr:merged:2026-12-17T11:59:00.000Z',
      );
    });

    /*
     * The one guard (CAN-9912 revive): each boundary is raced three ways,
     * the poller stopping, a re-sync regenerating the worktree under the same
     * ids, and the GitHub account switching, each while the step before it
     * is suspended.
     */
    type Fall = (h: Harness, account: { current: boolean }) => void;
    const FALLS: Array<[string, Fall]> = [
      ['the poller stops', (h) => h.stop()],
      [
        'a re-sync regenerates the worktree',
        (h) => {
          h.entry.createdAt = '2026-12-17T11:59:59.000Z';
        },
      ],
      [
        'the GitHub account switches',
        (_h, account) => {
          account.current = false;
        },
      ],
    ];

    it.each(FALLS)(
      'C: starts no later repository advance once %s during an earlier one',
      async (_name, fall) => {
        const account = { current: true };
        const h = harness({ identityCurrent: () => account.current });
        const base = h.ports.advance.bind(h.ports);
        const stands: Array<() => boolean> = [];
        h.ports.advance = async (args): ReturnType<typeof base> => {
          if (args.stands) stands.push(args.stands);
          const result = await base(args);
          fall(h, account);
          return result;
        };
        const advance = createPrPollerAdvance(h.ports);
        await expect(
          advance.applyRepoRefreshes(
            'p1',
            'w1',
            [read(repoTarget('a'), null), read(repoTarget('b'), null)],
            5,
            h.guard,
          ),
        ).rejects.toThrow('The PR read no longer stands');
        expect(h.advances.map((a) => a.repoStorageKey)).toEqual(['a']);
        // The store's own boundary sees the same guard fall.
        expect(stands).toHaveLength(1);
        expect(stands[0]?.()).toBe(false);
        expect(h.events).toEqual([]);
        expect(h.persisted).toEqual([]);
      },
    );

    it.each(FALLS)(
      'A: arms no archive on merge once %s before the detached callback runs',
      async (_name, fall) => {
        const armed: unknown[] = [];
        const account = { current: true };
        const h = harness({
          identityCurrent: () => account.current,
          armArchiveOnMerge: (input) => {
            armed.push(input);
            return Promise.resolve();
          },
        });
        const merged = read(PROJECT, null);
        if (merged.trackingData?.snapshot)
          merged.trackingData.snapshot = snapshot('acme/app', 'merged');
        const advance = createPrPollerAdvance(h.ports);
        await advance.applyRepoRefreshes('p1', 'w1', [merged], 5, h.guard);
        expect(h.detached).toHaveLength(1);
        fall(h, account);
        await h.detached[0]?.();
        expect(armed).toEqual([]);
      },
    );

    it.each(FALLS.slice(0, 2))(
      'D: neither caches nor returns a status whose row write settled after %s',
      async (_name, fall) => {
        const account = { current: true };
        const ref: { h: Harness | null } = { h: null };
        const guards: PrPollerGuard[] = [];
        const h = harness({
          identityCurrent: () => account.current,
          persistStatus: (_p, _w, _previous, _status, guard) => {
            guards.push(guard);
            // The switch lands while the row write is pending.
            if (ref.h) fall(ref.h, account);
            return Promise.resolve(true);
          },
        });
        ref.h = h;
        const advance = createPrPollerAdvance(h.ports);
        await expect(
          advance.applyRepoRefreshes(
            'p1',
            'w1',
            [read(PROJECT, null)],
            5,
            h.guard,
          ),
        ).rejects.toThrow('The PR read no longer stands');
        expect(guards).toHaveLength(1);
        expect(guards[0]?.()).toBe(false);
        expect(h.entry.lastPersistedStatus).toBeUndefined();
      },
    );

    it('D: keeps a status the row already holds when only the account switched during its write, and caches nothing', async () => {
      const account = { current: true };
      const h = harness({
        identityCurrent: () => account.current,
        persistStatus: () => {
          account.current = false;
          return Promise.resolve(true);
        },
      });
      const advance = createPrPollerAdvance(h.ports);
      // The worktree still stands: the refresh is not a failure (desktop
      // returns the status); the recorder answers no status for it.
      await expect(
        advance.applyRepoRefreshes(
          'p1',
          'w1',
          [read(PROJECT, null)],
          5,
          h.guard,
        ),
      ).resolves.toMatchObject({ repos: [{ repoId: 'app' }] });
      expect(h.entry.lastPersistedStatus).toBeUndefined();
    });

    it.each(FALLS.slice(0, 2))(
      'B: publishes and persists no empty status once %s',
      async (_name, fall) => {
        const h = harness();
        fall(h, { current: true });
        const advance = createPrPollerAdvance(h.ports);
        await expect(
          advance.applyEmptyRefresh('p1', 'w1', h.guard),
        ).rejects.toThrow('The PR read no longer stands');
        expect(h.events).toEqual([]);
        expect(h.persisted).toEqual([]);
        expect(h.entry.lastCheckedAt).toBe(0);
      },
    );

    it.each(FALLS)(
      'F: hands HookFiring a submit check that refuses once %s during its admission waits',
      async (_name, fall) => {
        const account = { current: true };
        const ref: { h: Harness | null } = { h: null };
        let submitted = 0;
        const h = harness(
          {
            identityCurrent: () => account.current,
            hookFiring: () => ({
              acceptOccurrence: async (
                input,
              ): Promise<InitiatedWorkAcceptance[]> => {
                // HookFiring's pause, owner and slot waits.
                await Promise.resolve();
                if (ref.h) fall(ref.h, account);
                input.beforeSubmit?.();
                submitted += 1;
                return [{ status: 'accepted', operationId: 'op' }];
              },
            }),
          },
          () => ['pr:create'],
        );
        ref.h = h;
        const advance = createPrPollerAdvance(h.ports);
        await expect(
          advance.applyRepoRefreshes(
            'p1',
            'w1',
            [read(PROJECT, { 'pr:create': [COMMAND] })],
            5,
            h.guard,
          ),
        ).rejects.toThrow('The PR read no longer stands');
        expect(submitted).toBe(0);
        expect(h.dispatches).toEqual([]);
        expect(h.events).toEqual([]);
      },
    );
    it('F: HookFiring runs the submit check after its pause, owner and slot waits, and submits nothing when it throws', async () => {
      let releasePause: () => void = () => undefined;
      const pauseRead = new Promise<void>((resolve) => {
        releasePause = resolve;
      });
      const submitted: unknown[] = [];
      const engine = {
        acceptOccurrence: (
          input: unknown,
        ): Promise<InitiatedWorkAcceptance[]> => {
          submitted.push(input);
          return Promise.resolve([{ status: 'accepted', operationId: 'op' }]);
        },
      };
      const firing = new HookFiring({
        // Only the occurrence path is exercised: it calls this one method.
        engine: engine as unknown as InitiatedWorkEngine,
        host: {
          pausedHookKeys: async (): Promise<ReadonlySet<string>> => {
            await pauseRead;
            return new Set<string>();
          },
          assertNotSplitLocked: (): void => undefined,
          assertStartAllowed: (): void => undefined,
          projectOwner: (): Promise<{ kind: 'personal' }> =>
            Promise.resolve({ kind: 'personal' }),
          localAuthorityId: 'local',
        },
      });
      let stands = true;
      const checks: boolean[] = [];
      const accepting = firing.acceptOccurrence({
        workspaceId: 'p1',
        worktreeId: 'w1',
        head: { source: 'github.pr', subject: 's', value: 'h' },
        firings: [
          {
            hook: prHookRef(PROJECT, 'pr:create'),
            occurrenceKey: 'k',
          },
        ],
        beforeSubmit: () => {
          checks.push(stands);
          if (!stands) throw new Error('The PR read no longer stands');
        },
      });
      // The account switches while HookFiring reads the pause.
      stands = false;
      releasePause();
      await expect(accepting).rejects.toThrow('The PR read no longer stands');
      expect(checks).toEqual([false]);
      expect(submitted).toEqual([]);

      // A check that passes submits once, after the waits.
      stands = true;
      await expect(
        firing.acceptOccurrence({
          workspaceId: 'p1',
          worktreeId: 'w1',
          head: { source: 'github.pr', subject: 's', value: 'h2' },
          firings: [
            { hook: prHookRef(PROJECT, 'pr:create'), occurrenceKey: 'k2' },
          ],
          beforeSubmit: () => {
            checks.push(stands);
          },
        }),
      ).resolves.toEqual([{ status: 'accepted', operationId: 'op' }]);
      expect(submitted).toHaveLength(1);
    });
    it.each(FALLS)(
      'tells no watcher, but still starts the accepted runs, once %s during the pause read',
      async (_name, fall) => {
        const account = { current: true };
        const ref: { h: Harness | null } = { h: null };
        const h = harness(
          {
            identityCurrent: () => account.current,
            readPausedHookKeys: () => {
              if (ref.h) fall(ref.h, account);
              return Promise.resolve(new Set<string>());
            },
          },
          () => ['pr:create'],
        );
        ref.h = h;
        const advance = createPrPollerAdvance(h.ports);
        await expect(
          advance.applyRepoRefreshes(
            'p1',
            'w1',
            [read(PROJECT, { 'pr:create': [COMMAND] })],
            5,
            h.guard,
          ),
        ).rejects.toThrow('The PR read no longer stands');
        expect(h.dispatches).toHaveLength(1);
        expect(h.dispatches[0]?.notifyWatchers).toBe(false);
        expect(h.dispatches[0]?.acceptances.get('pr:create')).toEqual({
          status: 'accepted',
          operationId: 'op-0',
        });
      },
    );

    it('A: hands the archive writer the read guard, so it rechecks after its own waits', async () => {
      const armed: Array<{ stands: PrPollerGuard }> = [];
      const account = { current: true };
      const h = harness({
        identityCurrent: () => account.current,
        armArchiveOnMerge: (input) => {
          armed.push(input);
          return Promise.resolve();
        },
      });
      const merged = read(PROJECT, null);
      if (merged.trackingData?.snapshot)
        merged.trackingData.snapshot = snapshot('acme/app', 'merged');
      await createPrPollerAdvance(h.ports).applyRepoRefreshes(
        'p1',
        'w1',
        [merged],
        5,
        h.guard,
      );
      await h.detached[0]?.();
      expect(armed[0]?.stands()).toBe(true);
      account.current = false;
      expect(armed[0]?.stands()).toBe(false);
    });

    it('F: the engine runs the submit check after its request build, right before its ledger admission, and admits nothing when it throws', async () => {
      const root = realpathSync(
        mkdtempSync(join(tmpdir(), 'pr-guard-ledger-')),
      );
      try {
        const operations = new OperationService({
          openLedger: (): OperationLedger =>
            OperationLedger.open(join(root, 'operations.sqlite'), {
              clock: (): number => T0,
              retryWindowMs: 1_000,
            }),
          clock: (): number => T0,
        });
        const engine = new InitiatedWorkEngine({ operations });
        // Suspend the engine's own request build (its saved-receipt lookup
        // path), so the observation can fall while it waits.
        type Build = (...args: unknown[]) => unknown;
        const internals = engine as unknown as {
          acceptRequestWithSavedReferenceAliases: Build;
        };
        const build: Build =
          internals.acceptRequestWithSavedReferenceAliases.bind(engine);
        let releaseBuild: () => void = () => undefined;
        const buildWait = new Promise<void>((resolve) => {
          releaseBuild = resolve;
        });
        let building: () => void = () => undefined;
        const buildStarted = new Promise<void>((resolve) => {
          building = resolve;
        });
        let suspend = true;
        internals.acceptRequestWithSavedReferenceAliases = (
          ...args: unknown[]
        ): unknown => {
          const request = build(...args);
          if (!suspend) return request;
          building();
          return buildWait.then(() => request);
        };
        const firing = new HookFiring({
          engine,
          host: {
            pausedHookKeys: (): Promise<ReadonlySet<string>> =>
              Promise.resolve(new Set<string>()),
            assertNotSplitLocked: (): void => undefined,
            assertStartAllowed: (): void => undefined,
            projectOwner: (): Promise<{ kind: 'personal' }> =>
              Promise.resolve({ kind: 'personal' }),
            localAuthorityId: 'local',
          },
        });
        const occurrence = (
          beforeSubmit: () => void,
        ): Promise<InitiatedWorkAcceptance[]> =>
          firing.acceptOccurrence({
            workspaceId: 'p1',
            worktreeId: 'w1',
            head: { source: 'github.pr', subject: 's', value: 'h1' },
            firings: [
              { hook: prHookRef(PROJECT, 'pr:create'), occurrenceKey: 'k1' },
            ],
            beforeSubmit,
          });
        let stands = true;
        const checks: boolean[] = [];
        const accepting = occurrence(() => {
          checks.push(stands);
          if (!stands) throw new Error('The PR read no longer stands');
        });
        await buildStarted;
        // The account switches while the engine builds its requests.
        stands = false;
        releaseBuild();
        await expect(accepting).rejects.toThrow('The PR read no longer stands');
        // HookFiring's check passed; the engine's, after the build, refused.
        expect(checks).toEqual([true, false]);
        // Neither the source head nor the run was admitted.
        await expect(operations.sourceHead('github.pr', 's')).resolves.toBe(
          null,
        );
        suspend = false;
        const [accepted] = await occurrence(() => undefined);
        expect(accepted?.status).toBe('accepted');
        await expect(operations.sourceHead('github.pr', 's')).resolves.toBe(
          'h1',
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
    it('hands the retarget and bot hosts the read guard, so they recheck before each write', async () => {
      const account = { current: true };
      const retargetGuards: PrPollerGuard[] = [];
      const observeGuards: PrPollerGuard[] = [];
      const h = harness(
        {
          identityCurrent: () => account.current,
          retargetDependents: (merged) => {
            retargetGuards.push(merged.stands);
            return Promise.resolve();
          },
          observeAdvance: (_p, _advance, stands) => {
            observeGuards.push(stands);
            return Promise.resolve();
          },
        },
        () => ['pr:merged'],
      );
      const base = h.ports.advance.bind(h.ports);
      h.ports.advance = async (args): ReturnType<typeof base> => {
        await args.observe?.({} as never);
        return base(args);
      };
      const merged = read(PROJECT, null);
      if (merged.trackingData?.snapshot)
        merged.trackingData.snapshot = snapshot('acme/app', 'merged');
      await createPrPollerAdvance(h.ports).applyRepoRefreshes(
        'p1',
        'w1',
        [merged],
        5,
        h.guard,
      );
      expect(retargetGuards).toHaveLength(1);
      expect(observeGuards).toHaveLength(1);
      expect(retargetGuards[0]?.()).toBe(true);
      account.current = false;
      expect(retargetGuards[0]?.()).toBe(false);
      expect(observeGuards[0]?.()).toBe(false);
    });
    it('F: the ledger runs the submit check once it is ready, right before its transaction, and records nothing when it throws', async () => {
      const root = realpathSync(
        mkdtempSync(join(tmpdir(), 'pr-guard-commit-')),
      );
      try {
        const operations = new OperationService({
          openLedger: (): OperationLedger =>
            OperationLedger.open(join(root, 'operations.sqlite'), {
              clock: (): number => T0,
              retryWindowMs: 1_000,
            }),
          clock: (): number => T0,
        });
        const firing = new HookFiring({
          engine: new InitiatedWorkEngine({ operations }),
          host: {
            pausedHookKeys: (): Promise<ReadonlySet<string>> =>
              Promise.resolve(new Set<string>()),
            assertNotSplitLocked: (): void => undefined,
            assertStartAllowed: (): void => undefined,
            projectOwner: (): Promise<{ kind: 'personal' }> =>
              Promise.resolve({ kind: 'personal' }),
            localAuthorityId: 'local',
          },
        });
        let checks = 0;
        await expect(
          firing.acceptOccurrence({
            workspaceId: 'p1',
            worktreeId: 'w1',
            head: { source: 'github.pr', subject: 's', value: 'h1' },
            firings: [
              { hook: prHookRef(PROJECT, 'pr:create'), occurrenceKey: 'k1' },
            ],
            beforeSubmit: () => {
              checks += 1;
              // HookFiring's and the engine's pass; the ledger's refuses.
              if (checks > 2) throw new Error('The PR read no longer stands');
            },
          }),
        ).rejects.toThrow('The PR read no longer stands');
        expect(checks).toBe(3);
        await expect(operations.sourceHead('github.pr', 's')).resolves.toBe(
          null,
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
    it('F: the remote ledger client runs the submit check after its connection wait, right before it sends, and sends nothing when it throws', async () => {
      const service = new RemoteOperationService({
        transport: (): Promise<never> =>
          Promise.reject(new Error('not used: the connection is stubbed')),
      });
      let connect: () => void = () => undefined;
      const connecting = new Promise<void>((resolve) => {
        connect = resolve;
      });
      const sent: unknown[] = [];
      const transport = {
        instruction: (name: string, params: unknown): Promise<unknown> => {
          sent.push({ name, params });
          return Promise.resolve({ outcomes: [] });
        },
      };
      let waiting: () => void = () => undefined;
      const waited = new Promise<void>((resolve) => {
        waiting = resolve;
      });
      // The owner connection is being re-established.
      (service as unknown as { connected: () => Promise<unknown> }).connected =
        async (): Promise<unknown> => {
          waiting();
          await connecting;
          return transport;
        };
      let stands = true;
      const admitting = service.admitInitiatedRuns(
        { head: { source: 'github.pr', subject: 's', value: 'h' }, runs: [] },
        {
          beforeCommit: () => {
            if (!stands) throw new Error('The PR read no longer stands');
          },
        },
      );
      await waited;
      // The worktree is replaced while the client reconnects.
      stands = false;
      connect();
      await expect(admitting).rejects.toThrow('The PR read no longer stands');
      expect(sent).toEqual([]);
    });

    it('publishes committed dependent retargets once even when a newer refresh supersedes the read before publication', async () => {
      let current = true;
      const h = harness(
        {
          identityCurrent: () => current,
          readPausedHookKeys: () => {
            // A newer refresh switches the read after the rows moved.
            current = false;
            return Promise.resolve(new Set<string>());
          },
        },
        () => ['pr:merged'],
      );
      const merged = read(PROJECT, { 'pr:merged': [COMMAND] });
      if (merged.trackingData?.snapshot)
        merged.trackingData.snapshot = snapshot('acme/app', 'merged');
      const advance = createPrPollerAdvance(h.ports);
      await expect(
        advance.applyRepoRefreshes('p1', 'w1', [merged], 5, h.guard),
      ).rejects.toThrow('The PR read no longer stands');
      expect(h.calls.filter((call) => call.startsWith('retarget'))).toEqual([
        'retarget:acme/app',
      ]);
      expect(h.events).toEqual([
        {
          type: 'dependent_base_branches_updated',
          updates: [
            {
              projectId: 'p1',
              worktreeId: 'w2',
              previousBaseBranch: 'feature',
              nextBaseBranch: 'main',
            },
          ],
        },
      ]);
      // The stale read still publishes no status.
      expect(h.persisted).toEqual([]);
    });
    it('publishes the rows a retarget committed before a newer refresh made it reject', async () => {
      let current = true;
      const h = harness(
        {
          identityCurrent: () => current,
          retargetDependents: (merged) => {
            h.calls.push(`retarget:${merged.mergedRepoFullName}`);
            // The first dependent moves; a newer refresh supersedes the
            // read before the second write, so the port rejects.
            merged.committed({
              projectId: 'p1',
              worktreeId: 'w2',
              previousBaseBranch: merged.mergedBranchName,
              nextBaseBranch: merged.mergedIntoBranchName,
            });
            current = false;
            if (!merged.stands())
              return Promise.reject(new Error('The PR read no longer stands'));
            return Promise.resolve();
          },
        },
        () => ['pr:merged'],
      );
      const merged = read(PROJECT, { 'pr:merged': [COMMAND] });
      if (merged.trackingData?.snapshot)
        merged.trackingData.snapshot = snapshot('acme/app', 'merged');
      // The store keeps the pending retarget and swallows the rejection.
      const base = h.ports.advance.bind(h.ports);
      h.ports.advance = async (args): ReturnType<typeof base> => {
        const retarget = args.retarget;
        return base({
          ...args,
          ...(retarget
            ? {
                retarget: {
                  ...retarget,
                  apply: (s) => retarget.apply(s).catch(() => undefined),
                },
              }
            : {}),
        });
      };
      await expect(
        createPrPollerAdvance(h.ports).applyRepoRefreshes(
          'p1',
          'w1',
          [merged],
          5,
          h.guard,
        ),
      ).rejects.toThrow('The PR read no longer stands');
      // The committed row is announced exactly once; no stale status.
      expect(h.events).toEqual([
        {
          type: 'dependent_base_branches_updated',
          updates: [
            {
              projectId: 'p1',
              worktreeId: 'w2',
              previousBaseBranch: 'feature',
              nextBaseBranch: 'main',
            },
          ],
        },
      ]);
      expect(h.persisted).toEqual([]);
    });
  });
}
