import { createHash } from 'node:crypto';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CORE_APP_ADVISOR_WORKSPACE_GRANTS,
  CORE_APP_ADVISOR_WORKSPACE_INSTRUCTION_DEFINITIONS,
  CORE_APP_ADVISOR_WORKSPACE_QUERY_DEFINITIONS,
  type CoreAppAdvisorInstructionsSaveResult,
  type CoreAppAdvisorSettingsLoadResult,
  type CoreAppAdvisorSettingsSaveResult,
} from '@canopy/protocol/canopy-core';
import { peerScopedIdempotencyKey } from '../../kernel/peer-scoped-idempotency';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import { UnsupportedInstructionLayoutError } from '../workspace/instruction-files';
import {
  AppAdvisorInstructionsChangedError,
  createAppAdvisorInstructionsStore,
  type AppAdvisorInstructionsStore,
  type AppAdvisorInstructionsStoreOptions,
} from './instructions-store';
import {
  createAppAdvisorFileIndexReader,
  type AppAdvisorFileIndexInputs,
} from './file-index';
import {
  AppAdvisorSettingsRevisionConflictError,
  createAppAdvisorSettingsStore,
  type AppAdvisorSettingsStore,
  type AppAdvisorSettingsStoreOptions,
} from './settings-store';

import {
  advisorViewUnavailable,
  projectAdvisorSettings,
  type AdvisorViewInputs,
} from './settings-view';

const NEVER = { kind: 'never' } as const;

type WorkspaceGrant =
  (typeof CORE_APP_ADVISOR_WORKSPACE_GRANTS)[keyof typeof CORE_APP_ADVISOR_WORKSPACE_GRANTS];

function admitPeer(context: CanopyHandlerContext, grant: WorkspaceGrant): void {
  if (
    !isDesktopPeerCaller(context.caller) ||
    !context.caller.grants.includes(grant)
  ) {
    throw new CanopyOperationError({
      kind: 'permission_denied',
      code: 'core.appAdvisor.callerRefused',
      message: `Only the launching desktop manages ${ORCHESTRATOR_LABEL} instructions and settings.`,
      retry: NEVER,
    });
  }
}

interface ReplayEntry<T> {
  readonly digest: string;
  readonly outcome: Promise<T>;
  bytes: number;
  settled: boolean;
}

function canonicalDigest(operation: string, params: object): string {
  const json = JSON.stringify([operation, params], (_key, value: unknown) =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : value,
  );
  return createHash('sha256').update(json).digest('base64url');
}

function isDomainRefusal(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  return (
    error.payload.kind === 'conflict' ||
    error.payload.code === 'core.appAdvisor.instructions.unsupportedLayout'
  );
}

function createKeyedReplayCache<T>(limits: {
  readonly entries: number;
  readonly bytes: number;
}): {
  run(
    operation: string,
    params: object,
    context: CanopyHandlerContext,
    checkNotEnded: () => void,
    execute: () => Promise<T>,
  ): Promise<T>;
} {
  const replays = new Map<string, ReplayEntry<T>>();
  let replayBytes = 0;

  const evict = (maxEntries = limits.entries): void => {
    for (const [key, entry] of replays) {
      if (replays.size <= maxEntries && replayBytes <= limits.bytes) return;
      if (!entry.settled) continue;
      replays.delete(key);
      replayBytes -= entry.bytes;
    }
  };

  return {
    run(operation, params, context, checkNotEnded, execute) {
      const rawKey = context.metadata.idempotencyKey;
      if (typeof rawKey !== 'string' || rawKey.length === 0) {
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'An idempotency key is required for this save.',
          retry: NEVER,
        });
      }
      const scoped = `${operation}\0${peerScopedIdempotencyKey(
        context.caller,
        rawKey,
      )}`;
      const digest = canonicalDigest(operation, params);
      const existing = replays.get(scoped);
      if (existing && existing.digest !== digest) {
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'This idempotency key was used for a different save.',
          retry: NEVER,
        });
      }
      if (existing) {
        context.markDispatched?.();
        return existing.outcome;
      }
      // Evict settled entries first to make room for this save; never evict an
      // in-flight entry whose write is still queued, and refuse new unique keys
      // before dispatch only if pending entries alone saturate the cache.
      evict(Math.max(0, limits.entries - 1));
      if (replays.size >= limits.entries) {
        throw new CanopyOperationError({
          kind: 'resource_exhausted',
          message: `Too many ${ORCHESTRATOR_LABEL} saves are in flight. Try again in a moment.`,
          retry: { kind: 'same_idempotency_key', delayMs: 1_000 },
        });
      }
      checkNotEnded();
      context.markDispatched?.();
      const outcome = execute();
      const entry: ReplayEntry<T> = {
        digest,
        outcome,
        bytes: 0,
        settled: false,
      };
      replays.set(scoped, entry);
      void outcome.then(
        (result) => {
          if (replays.get(scoped) !== entry) return;
          entry.settled = true;
          entry.bytes = JSON.stringify(result).length;
          replayBytes += entry.bytes;
          evict();
        },
        (error: unknown) => {
          if (replays.get(scoped) !== entry) return;
          entry.settled = true;
          if (!isDomainRefusal(error)) {
            replays.delete(scoped);
          } else {
            evict();
          }
        },
      );
      return outcome;
    },
  };
}

function mapInstructionsError(
  error: unknown,
  isSave: boolean,
): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof AppAdvisorInstructionsChangedError) {
    return new CanopyOperationError(
      {
        kind: 'conflict',
        code: 'core.appAdvisor.instructions.conflict',
        message: error.message,
        retry: {
          kind: 'after_refresh',
          resource: 'core.appAdvisor.instructions.load',
        },
      },
      error,
    );
  }
  if (error instanceof UnsupportedInstructionLayoutError) {
    return new CanopyOperationError(
      {
        kind: 'failed_precondition',
        code: 'core.appAdvisor.instructions.unsupportedLayout',
        message: error.message,
        retry: NEVER,
      },
      error,
    );
  }
  return new CanopyOperationError(
    {
      kind: 'internal',
      code: 'core.appAdvisor.instructions.saveFailed',
      message:
        error instanceof Error
          ? error.message
          : isSave
            ? "Couldn't save the instructions."
            : "Couldn't load the instructions.",
      retry: NEVER,
    },
    error,
  );
}

function mapSettingsError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof AppAdvisorSettingsRevisionConflictError) {
    return new CanopyOperationError(
      {
        kind: 'conflict',
        code: 'core.appAdvisor.settings.revisionConflict',
        message: error.message,
        retry: { kind: 'after_refresh', resource: 'core.config.get' },
      },
      error,
    );
  }
  if (error instanceof UnsupportedInstructionLayoutError) {
    return new CanopyOperationError(
      {
        kind: 'failed_precondition',
        code: 'core.appAdvisor.settings.saveFailed',
        message: error.message,
        retry: NEVER,
      },
      error,
    );
  }
  return new CanopyOperationError(
    {
      kind: 'internal',
      code: 'core.appAdvisor.settings.saveFailed',
      message:
        error instanceof Error
          ? error.message
          : `Couldn't save the ${ORCHESTRATOR_LABEL} settings.`,
      retry: NEVER,
    },
    error,
  );
}

export interface CoreAppAdvisorWorkspaceModuleOptions {
  readonly viewInputs?: (signal: AbortSignal) => Promise<AdvisorViewInputs>;
  readonly dataRoot: string;
  readonly projectConfigDirName: string;
  readonly platform?: NodeJS.Platform;
  readonly syncDirectory?: (directoryPath: string) => Promise<void>;
  readonly warn?: (message: string, error?: unknown) => void;
  /** Stamps `lastTouchedAt` on `app-advisor` Work Entries when Auto Delete turns on. */
  readonly touchAllWorkEntries: AppAdvisorSettingsStoreOptions['touchAllWorkEntries'];
  /** Absent on hosts without a chat writer. Never skip an enabled sweep. */
  readonly expireArchives?: (
    beforeMs: number,
    signal: AbortSignal,
    checkActive: () => void,
  ) => Promise<CoreAppAdvisorSettingsLoadResult['legacyExpiry']>;
  /** Live lease check invoked before queue admission and before disk commit. */
  readonly touchLease?: (leaseId: string) => void;
  /** Replay cache bounds (tests may lower them). */
  readonly replayLimits?: { readonly entries: number; readonly bytes: number };
  /** Test seam passed through to `createAppAdvisorInstructionsStore`. */
  readonly beforeFirstWrite?: AppAdvisorInstructionsStoreOptions['beforeFirstWrite'];
  /** Test seam passed through to `createAppAdvisorInstructionsStore`. */
  readonly beforeMirrorWrite?: AppAdvisorInstructionsStoreOptions['beforeMirrorWrite'];
  /** Optional clock seam passed through to `createAppAdvisorSettingsStore`. */
  readonly now?: AppAdvisorSettingsStoreOptions['now'];
  /**
   * The directory search inputs `core.appAdvisor.fileIndex.get` walks with
   * (CAN-9909), read lazily: the daemon composes them after this module.
   */
  readonly fileIndexInputs?: () => AppAdvisorFileIndexInputs | undefined;
  /** Tests only: a smaller file index page. */
  readonly fileIndexLimits?: { pageFiles?: number; pageBytes?: number };
}

export interface CoreAppAdvisorWorkspaceRuntime {
  readonly module: RuntimeModule;
  readonly instructions: AppAdvisorInstructionsStore;
  readonly settings: AppAdvisorSettingsStore;
}

/**
 * `core.appAdvisor.instructions.{scaffold,load,save}` and
 * `core.appAdvisor.settings.save` on `core-daemon` (CAN-9910), and the
 * home's file index `core.appAdvisor.fileIndex.get` (CAN-9909).
 */
export function createCoreAppAdvisorWorkspaceRuntime(
  options: CoreAppAdvisorWorkspaceModuleOptions,
): CoreAppAdvisorWorkspaceRuntime {
  const instructions = createAppAdvisorInstructionsStore({
    dataRoot: options.dataRoot,
    projectConfigDirName: options.projectConfigDirName,
    platform: options.platform,
    syncDirectory: options.syncDirectory,
    warn: options.warn,
    beforeFirstWrite: options.beforeFirstWrite,
    beforeMirrorWrite: options.beforeMirrorWrite,
  });
  const settings = createAppAdvisorSettingsStore({
    dataRoot: options.dataRoot,
    platform: options.platform,
    syncDirectory: options.syncDirectory,
    warn: options.warn,
    touchAllWorkEntries: options.touchAllWorkEntries,
    now: options.now,
  });

  const fileIndex = createAppAdvisorFileIndexReader({
    dataRoot: options.dataRoot,
    inputs: () => options.fileIndexInputs?.(),
    ...(options.fileIndexLimits && { limits: options.fileIndexLimits }),
  });

  const limits = options.replayLimits ?? { entries: 256, bytes: 32 << 20 };
  const instructionReplays =
    createKeyedReplayCache<CoreAppAdvisorInstructionsSaveResult>(limits);
  const settingsReplays =
    createKeyedReplayCache<CoreAppAdvisorSettingsSaveResult>(limits);

  const checkNotEnded = (
    context: CanopyHandlerContext,
    phase: 'beforeDispatch' | 'queued',
  ): void => {
    if (context.lease !== undefined && options.touchLease !== undefined) {
      // Check lease liveness first: `controlPlane.leases.holder(leaseId)`
      // aborts `context.signal` on the spot if the lease expired.
      options.touchLease(context.lease.leaseId);
    }
    if (context.signal.aborted) {
      throw new CanopyOperationError({
        kind: 'cancelled',
        message: 'The request was cancelled before writing.',
        retry: NEVER,
      });
    }
    if (context.metadata.deadlineAt !== undefined) {
      const deadlineMs = Date.parse(context.metadata.deadlineAt);
      if (Number.isFinite(deadlineMs) && Date.now() >= deadlineMs) {
        throw new CanopyOperationError(
          phase === 'beforeDispatch'
            ? {
                kind: 'deadline_exceeded',
                message: 'The request deadline expired before dispatch.',
                retry: NEVER,
              }
            : {
                kind: 'unavailable',
                code: CANOPY_OUTCOME_UNKNOWN_CODE,
                message: 'The request timed out before writing.',
                retry: NEVER,
              },
        );
      }
    }
  };

  const module = defineRuntimeModule({
    name: 'core.appAdvisor.workspace',
    plane: 'core',
    definitions: {
      queries: CORE_APP_ADVISOR_WORKSPACE_QUERY_DEFINITIONS,
      instructions: CORE_APP_ADVISOR_WORKSPACE_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.appAdvisor.settings.read': async (_params, context) => {
          admitPeer(context, CORE_APP_ADVISOR_WORKSPACE_GRANTS.settingsRead);
          try {
            return await settings.read();
          } catch (error) {
            throw mapSettingsError(error);
          }
        },
        'core.appAdvisor.fileIndex.get': async (params, context) => {
          admitPeer(
            context,
            CORE_APP_ADVISOR_WORKSPACE_GRANTS.instructionsRead,
          );
          return fileIndex(params, context);
        },
      },
      instructions: {
        'core.appAdvisor.settings.view': async (_params, context) => {
          admitPeer(context, CORE_APP_ADVISOR_WORKSPACE_GRANTS.settingsRead);
          admitPeer(
            context,
            CORE_APP_ADVISOR_WORKSPACE_GRANTS.instructionsRead,
          );
          checkNotEnded(context, 'beforeDispatch');
          if (!options.viewInputs) throw advisorViewUnavailable();
          const unavailable = (
            phase: 'discovery' | 'projection',
            error: unknown,
          ): never => {
            checkNotEnded(context, 'beforeDispatch');
            // Host errors can include paths or account data. Keep the cause
            // in process and log only its class and the failing phase.
            const cause =
              error instanceof Error ? error.constructor.name : typeof error;
            options.warn?.(`Settings view ${phase} failed (${cause}).`);
            throw advisorViewUnavailable(
              phase === 'discovery' ? 'same_request' : 'never',
              error,
            );
          };
          const inputs = await options
            .viewInputs(context.signal)
            .catch((error: unknown) => unavailable('discovery', error));
          const view = await projectAdvisorSettings(
            inputs,
            options.platform,
          ).catch((error: unknown) => unavailable('projection', error));
          checkNotEnded(context, 'beforeDispatch');
          const workspace = await settings.read().catch((error: unknown) => {
            throw mapSettingsError(error);
          });
          // The instruction load can recover a managed pair. Keep the same
          // serialization and lease checks as the standalone instruction.
          const draft = await instructions
            .load(() => checkNotEnded(context, 'beforeDispatch'))
            .catch((error: unknown) => {
              throw mapInstructionsError(error, false);
            });
          return {
            ...view,
            instructions: draft.content,
            instructionsRevision: draft.revision,
            archiveRetentionDays: workspace.archiveRetentionDays ?? null,
            autoArchiveDays: workspace.autoArchiveDays ?? null,
          };
        },
        'core.appAdvisor.instructions.scaffold': async (_params, context) => {
          admitPeer(
            context,
            CORE_APP_ADVISOR_WORKSPACE_GRANTS.instructionsWrite,
          );
          try {
            await instructions.scaffold(() =>
              checkNotEnded(context, 'beforeDispatch'),
            );
            return { ok: true as const };
          } catch (error) {
            throw mapInstructionsError(error, false);
          }
        },
        'core.appAdvisor.instructions.load': async (_params, context) => {
          admitPeer(
            context,
            CORE_APP_ADVISOR_WORKSPACE_GRANTS.instructionsRead,
          );
          try {
            return await instructions.load(() =>
              checkNotEnded(context, 'beforeDispatch'),
            );
          } catch (error) {
            throw mapInstructionsError(error, false);
          }
        },
        'core.appAdvisor.instructions.save': async (params, context) => {
          admitPeer(
            context,
            CORE_APP_ADVISOR_WORKSPACE_GRANTS.instructionsWrite,
          );
          return instructionReplays.run(
            'core.appAdvisor.instructions.save',
            params,
            context,
            () => checkNotEnded(context, 'beforeDispatch'),
            async () => {
              try {
                const revision = await instructions.save(params, () =>
                  checkNotEnded(context, 'queued'),
                );
                return { revision };
              } catch (error) {
                throw mapInstructionsError(error, true);
              }
            },
          );
        },
        'core.appAdvisor.settings.load': async (_params, context) => {
          admitPeer(context, CORE_APP_ADVISOR_WORKSPACE_GRANTS.settingsRead);
          admitPeer(context, CORE_APP_ADVISOR_WORKSPACE_GRANTS.settingsWrite);
          const checkActive = (): void =>
            checkNotEnded(context, 'beforeDispatch');
          checkActive();
          try {
            return await settings.load(async (current) => {
              checkActive();
              const days = current.archiveRetentionDays;
              if (days === null || days === 0)
                return { settings: current, legacyExpiry: null };
              const beforeMs = (options.now ?? Date.now)() - days * 86_400_000;
              try {
                if (!options.expireArchives) throw new Error('No chat owner');
                const legacyExpiry = await options.expireArchives(
                  beforeMs,
                  context.signal,
                  checkActive,
                );
                checkActive();
                return { settings: current, legacyExpiry };
              } catch (error) {
                checkActive();
                throw new CanopyOperationError(
                  {
                    kind: 'unavailable',
                    message: 'Chat archive retention is unavailable.',
                    retry: NEVER,
                  },
                  error,
                );
              }
            });
          } catch (error) {
            throw mapSettingsError(error);
          }
        },
        'core.appAdvisor.settings.save': async (params, context) => {
          admitPeer(context, CORE_APP_ADVISOR_WORKSPACE_GRANTS.settingsWrite);
          return settingsReplays.run(
            'core.appAdvisor.settings.save',
            params,
            context,
            () => checkNotEnded(context, 'beforeDispatch'),
            async () => {
              try {
                return await settings.save(params, () =>
                  checkNotEnded(context, 'queued'),
                );
              } catch (error) {
                throw mapSettingsError(error);
              }
            },
          );
        },
      },
      streams: {},
    },
  });

  return { module, instructions, settings };
}

export function createCoreAppAdvisorWorkspaceModule(
  options: CoreAppAdvisorWorkspaceModuleOptions,
): RuntimeModule {
  return createCoreAppAdvisorWorkspaceRuntime(options).module;
}
