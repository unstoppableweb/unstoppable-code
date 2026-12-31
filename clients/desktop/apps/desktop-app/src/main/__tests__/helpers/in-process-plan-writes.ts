import { open, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/desktop-shared/types';
import { isImportablePlanFile } from '@canopy/desktop-shared/importable-plan-file';
import type * as CorePlans from '@canopy/core-runtime/node/plans';
import type * as DaemonPlanReads from '@canopy/core-runtime/node/plans/daemon-plan-reads';
import type * as PlanRecords from '@canopy/core-runtime/plans';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  DetectedPlanClearParamsSchema,
  PLAN_ERROR_CODES,
  PlanCommentsRefreshParamsSchema,
  PlanCommentsSaveParamsSchema,
  PlanCreateParamsSchema,
  PlanDeleteParamsSchema,
  PlanImportParamsSchema,
  PlanRecordWriteParamsSchema,
  PlanShareParamsSchema,
  PlanShareSyncParamsSchema,
  PlanUnshareParamsSchema,
  PlanUpdateParamsSchema,
} from '@canopy/protocol/canopy-core';
import type * as PlanWriteRoute from '../../lib/daemon-plan-write-route';
import type * as DetectedPlanWriteRoute from '../../lib/daemon-plan-detected-write-route';
import type * as DaemonDetectedPlans from '@canopy/core-runtime/node/plans/daemon-detected-plans';
import { getDataDir } from '../../lib/paths';
import * as resolveWorktree from '../../lib/resolve-worktree';
import * as workspaceRegistry from '../../lib/workspace-registry';
import * as botEntryGuard from '../../bots/bot-entry-guard';

/**
 * The daemon's tracked-plans writer (CAN-9910) run in process, for goldens
 * with no daemon process: each write crosses as the wire carries it (JSON,
 * then the operation's params schema) and runs the daemon's own writer over
 * main's tracked-plans resolver, so a golden that redirects the resolver
 * redirects the writes too. The writer's modules are loaded apart, so its
 * file lock is its own, as the daemon process's is, and a refusal reaches
 * main as the route rethrows it: its payload, in main's error class.
 *
 *   jest.mock('../lib/daemon-plan-write-route', () =>
 *     jest
 *       .requireActual<typeof InProcessPlanWrites>('./helpers/in-process-plan-writes')
 *       .inProcessPlanWriteRoute(),
 *   );
 */
export function inProcessPlanWriteRoute(
  /** The shared plan's Cloud comment threads a comment refresh reads. */
  pullComments: (remoteId: string) => Promise<unknown> = () =>
    Promise.reject(new Error('No Cloud in this golden.')),
): typeof PlanWriteRoute {
  let daemon!: {
    plans: typeof CorePlans;
    reads: typeof DaemonPlanReads;
    records: typeof PlanRecords;
  };
  jest.isolateModules(() => {
    daemon = {
      plans: jest.requireActual('@canopy/core-runtime/node/plans'),
      reads: jest.requireActual(
        '@canopy/core-runtime/node/plans/daemon-plan-reads',
      ),
      records: jest.requireActual('@canopy/core-runtime/plans'),
    };
  });
  const statePath = ({
    projectId,
    worktreeId,
  }: {
    projectId: string;
    worktreeId: string;
  }): string =>
    resolveWorktree.resolveTrackedPlansFilePath(projectId, worktreeId);
  const writer = daemon.reads.createTrackedPlanWriter({
    statePath,
    // Admitted as the daemon admits a write: the comment merges' custody
    // check runs right before it, and marks that it wrote.
    engineFor: (_admission, check) =>
      daemon.plans.createPlanEngine({
        statePath,
        onContentChange: daemon.records.withContentDerivedFields,
        admit: async (): Promise<() => void> => {
          await check?.();
          return (): void => undefined;
        },
      }),
  });
  async function send<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      const payload =
        typeof error === 'object' && error !== null && 'payload' in error
          ? error.payload
          : undefined;
      throw payload === undefined
        ? error
        : new CanopyOperationError(
            payload as CanopyOperationError['payload'],
            error,
          );
    }
  }
  const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
  type Read = Awaited<ReturnType<DaemonPlanReads.SharedCommentsSource['pull']>>;
  /** Kept by a prefetch, for the next refresh of its shared plan. */
  const kept = new Map<string, Promise<Read>>();
  const read = async (remoteId: string): Promise<Read> => {
    const order = daemon.reads.nextCommentRefreshOrder();
    const answer = wire(await pullComments(remoteId));
    return {
      threads: Reflect.get(Object(answer), 'commentThreads'),
      order,
      assertCustody: (): Promise<void> => Promise.resolve(),
    };
  };
  return {
    DAEMON_PLAN_WRITE_PLATFORMS: { darwin: true, linux: true, win32: true },
    createPlanOnDaemon: (params) =>
      send(() => writer.create(PlanCreateParamsSchema.parse(wire(params)))),
    updatePlanOnDaemon: (params) =>
      send(() => writer.update(PlanUpdateParamsSchema.parse(wire(params)))),
    deletePlanOnDaemon: (params) =>
      send(() => writer.delete(PlanDeleteParamsSchema.parse(wire(params)))),
    importPlanOnDaemon: (params) =>
      send(async () => {
        const parsed = PlanImportParamsSchema.parse(wire(params));
        const { projectId, worktreeId } = parsed.scope;
        const isRoot =
          parsed.repoId === WORKSPACE_ROOT_REPO_ID ||
          parsed.repoId === '__worktree__' ||
          (parsed.repoId === projectId &&
            workspaceRegistry.getWorkspaceType(projectId) === 'single-repo');
        const cwd = isRoot
          ? resolveWorktree.resolveWorktreeCwd(projectId, worktreeId)
          : resolveWorktree.resolveWorktreeCwd(
              projectId,
              worktreeId,
              parsed.repoId,
            );
        const resolvedFilePath = resolve(cwd, parsed.path);
        const failPath = (
          cause?: unknown,
          message = 'Could not read the selected file.',
        ): never => {
          throw new CanopyOperationError(
            {
              kind: 'invalid_argument',
              code: PLAN_ERROR_CODES.IMPORT_PATH,
              message,
              details: { reason: 'IMPORT_PATH' },
              retry: { kind: 'never' },
            },
            cause,
          );
        };
        if (isAbsolute(parsed.path)) {
          failPath(
            undefined,
            'Plan import paths must be relative to the worktree.',
          );
        }
        if (!isImportablePlanFile(basename(resolvedFilePath))) {
          failPath(
            undefined,
            'Only Markdown (.md) and plain text (.txt) plan documents can be imported.',
          );
        }
        try {
          await botEntryGuard.guardBotEntry(projectId, [resolvedFilePath]);
        } catch (cause) {
          failPath(cause);
        }
        const rel = relative(cwd, resolvedFilePath);
        if (
          rel === '' ||
          rel === '..' ||
          rel.startsWith(`..${sep}`) ||
          isAbsolute(rel)
        ) {
          failPath(
            undefined,
            'Plan import path must stay inside the worktree.',
          );
        }
        let realCwd = '';
        let realFile = '';
        try {
          realCwd = await realpath(cwd);
          realFile = await realpath(resolvedFilePath);
        } catch (cause) {
          failPath(cause);
        }
        const realRel = relative(realCwd, realFile);
        if (
          realRel === '' ||
          realRel === '..' ||
          realRel.startsWith(`..${sep}`) ||
          isAbsolute(realRel)
        ) {
          failPath(
            undefined,
            'Plan import path must stay inside the worktree.',
          );
        }
        let content = '';
        const handle = await open(
          realFile,
          constants.O_RDONLY |
            (typeof constants.O_NOFOLLOW === 'number'
              ? constants.O_NOFOLLOW
              : 0),
        ).catch((cause) => failPath(cause));
        try {
          const stats = await handle.stat();
          if (!stats.isFile()) failPath();
          content = await handle.readFile({ encoding: 'utf8' });
        } finally {
          await handle.close().catch(() => undefined);
        }
        return writer.create({
          scope: parsed.scope,
          source: 'imported',
          content,
          sourceFilePath: rel.split(sep).join('/'),
          sourceRepoId: isRoot ? WORKSPACE_ROOT_REPO_ID : parsed.repoId,
          ...(parsed.initiationSource
            ? { initiationSource: parsed.initiationSource }
            : {}),
        });
      }),
    sharePlanOnDaemon: (params) => {
      PlanShareParamsSchema.parse(wire(params));
      return Promise.reject(
        new CanopyOperationError({
          kind: 'unavailable',
          message: 'No Cloud share coordinator in this in-process golden.',
          retry: { kind: 'never' },
        }),
      );
    },
    unsharePlanOnDaemon: (params) => {
      PlanUnshareParamsSchema.parse(wire(params));
      return Promise.reject(
        new CanopyOperationError({
          kind: 'unavailable',
          message: 'No Cloud share coordinator in this in-process golden.',
          retry: { kind: 'never' },
        }),
      );
    },
    syncSharedPlanOnDaemon: (params) => {
      PlanShareSyncParamsSchema.parse(wire(params));
      return Promise.resolve({ queued: false });
    },
    subscribePlanShareEventsOnDaemon: () => (): void => undefined,
    writePlanRecordOnDaemon: (params) =>
      send(() =>
        writer.recordWrite(PlanRecordWriteParamsSchema.parse(wire(params))),
      ),
    saveCommentsOnDaemon: (params) =>
      send(() =>
        writer.commentsSave(PlanCommentsSaveParamsSchema.parse(wire(params))),
      ),
    refreshCommentsOnDaemon: (params, accountId) =>
      send(() =>
        writer.commentsRefresh(
          PlanCommentsRefreshParamsSchema.parse(wire(params)),
          {
            pull: (remoteId, keep) => {
              // Kept per account, as the daemon keeps them.
              const key = `${accountId ?? ''}\0${remoteId}`;
              if (keep) {
                const pending = read(remoteId);
                kept.set(key, pending);
                pending.catch(() => kept.delete(key));
                return pending;
              }
              const taken = kept.get(key);
              kept.delete(key);
              return taken ?? read(remoteId);
            },
            assertPushCustody: (): Promise<void> => Promise.resolve(),
          },
        ),
      ),
  };
}

/**
 * The daemon's detected-plans clear (CAN-4494) run in process, for goldens
 * with no daemon process: the daemon's own `core.plan.detected.clear` handler
 * over the current data root, with `assertHeld` standing in for its fence's
 * dataCleanup check. A refusal reaches main as the route rethrows it.
 *
 *   jest.mock('../daemon-plan-detected-write-route', () => ({
 *     ...jest.requireActual('../daemon-plan-detected-write-route'),
 *     clearDetectedPlansOnDaemon: jest
 *       .requireActual<typeof InProcessPlanWrites>('../../__tests__/helpers/in-process-plan-writes')
 *       .inProcessDetectedPlanClear((key) => mockAssertHeld(key)),
 *   }));
 */
export function inProcessDetectedPlanClear(
  assertHeld: (key: string) => void,
): typeof DetectedPlanWriteRoute.clearDetectedPlansOnDaemon {
  // Not loaded apart: the clear reads the worktree list through the row
  // source this process installs, as the daemon reads it through its own.
  const daemon = jest.requireActual<typeof DaemonDetectedPlans>(
    '@canopy/core-runtime/node/plans/daemon-detected-plans',
  );
  const unused = (): Promise<never> =>
    Promise.reject(new Error('Only the clear runs in this golden.'));
  type Clear = (
    params: unknown,
    context: unknown,
  ) => Promise<{ removed: boolean }>;
  return async (params) => {
    // Built per call: each golden case has its own data root.
    const module = daemon.createCorePlanDetectedModule({
      dataRoot: getDataDir(),
      writes: { rules: unused, checkout: unused, admit: unused },
      assertDataCleanupHeld: assertHeld,
    });
    const clear = Reflect.get(
      module.handlers.instructions,
      'core.plan.detected.clear',
    ) as Clear;
    try {
      return await clear(
        DetectedPlanClearParamsSchema.parse(JSON.parse(JSON.stringify(params))),
        {
          requestId: 'in-process-detected-clear',
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main:plan-detected-writes',
            authorityId: 'golden-daemon',
            interfaceKind: 'desktop',
            grants: ['core.plan.write'],
          },
          metadata: { idempotencyKey: `clear-${Math.random()}` },
          signal: new AbortController().signal,
        },
      );
    } catch (error) {
      // A golden may load the daemon's modules apart, with their own class.
      const payload =
        typeof error === 'object' && error !== null && 'payload' in error
          ? error.payload
          : undefined;
      throw payload === undefined
        ? error
        : new CanopyOperationError(
            payload as CanopyOperationError['payload'],
            error,
          );
    }
  };
}
