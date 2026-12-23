import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  isDesktopPeerCaller,
} from '@canopy/core-runtime';
import {
  createResumeQueueStore,
  ResumeQueueCorruptError,
  ResumeQueueFullError,
  type ResumeQueueStore,
  type StoredResumeQueueSnapshot,
} from '@canopy/core-runtime/node/chat/usage-limited-chats-store';
import {
  StorageWriteRefusedError,
  type StorageHostPlatform,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_AGENT_RESUME_QUEUE_MAX_ERROR,
  CORE_AGENT_RESUME_QUEUE_MAX_SUPPRESSED,
  type CoreAgentResumeQueueItem,
  type CoreAgentResumeQueueSnapshot,
} from '@canopy/protocol/canopy-core';

/*
 * The resume queue on core-daemon (CAN-9909, CAN-4708, CAN-9908), its single
 * writer on macOS, Linux and Windows. Electron main reads, enqueues, loads and
 * saves `<data>/resume-queue.json` through
 * `core.agent.usageLimit.resumeQueue.{load,save,get,enqueue}` as the launching
 * desktop's proven peer; it never reads or writes the file itself.
 */

function hostPlatform(): StorageHostPlatform {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function refuseUnlessDesktopPeer(
  caller: Parameters<typeof isDesktopPeerCaller>[0],
): void {
  if (!isDesktopPeerCaller(caller))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Only the launching desktop keeps the resume queue.',
      retry: { kind: 'never' },
    });
}

/**
 * Bound legacy stored error strings to the wire schema; refuse over-limit
 * suppression lists as unreadable rather than silently dropping stopped items.
 */
function wireSnapshot(
  snapshot: StoredResumeQueueSnapshot,
): CoreAgentResumeQueueSnapshot {
  if (
    snapshot.suppressedAutomaticResumes !== undefined &&
    snapshot.suppressedAutomaticResumes.length >
      CORE_AGENT_RESUME_QUEUE_MAX_SUPPRESSED
  ) {
    throw new ResumeQueueCorruptError(
      new Error(
        `Resume queue has ${snapshot.suppressedAutomaticResumes.length} suppressed automatic resumes, exceeding the ${CORE_AGENT_RESUME_QUEUE_MAX_SUPPRESSED} wire limit.`,
      ),
    );
  }
  return {
    version: snapshot.version,
    revision: snapshot.revision,
    paused: snapshot.paused,
    ...(snapshot.error !== undefined && {
      error: snapshot.error.slice(0, CORE_AGENT_RESUME_QUEUE_MAX_ERROR),
    }),
    ...(snapshot.suppressedAutomaticResumes !== undefined && {
      suppressedAutomaticResumes: snapshot.suppressedAutomaticResumes,
    }),
    entries: snapshot.entries.map((entry) => ({
      ...entry,
      ...(entry.error !== undefined && {
        error: entry.error.slice(0, CORE_AGENT_RESUME_QUEUE_MAX_ERROR),
      }),
    })),
  };
}

/** Typed and redacted: no chat IDs, titles or paths in the error. */
function failure(error: unknown, failed: string): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof ResumeQueueFullError) {
    return new CanopyOperationError(
      {
        kind: 'failed_precondition',
        code: 'core.agent.usageLimit.queueFull',
        message: error.message,
        retry: { kind: 'never' },
      },
      error,
    );
  }
  if (error instanceof ResumeQueueCorruptError) {
    return new CanopyOperationError(
      {
        kind: 'unavailable',
        code: 'core.agent.usageLimit.unreadable',
        message: `${failed} The saved resume queue is unsupported or corrupt.`,
        retry: { kind: 'never' },
      },
      error,
    );
  }
  const refused = error instanceof StorageWriteRefusedError;
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.agent.usageLimit.unavailable',
      message: refused
        ? `${failed} This device doesn't keep the resume queue in the background service.`
        : failed,
      retry: refused
        ? { kind: 'never' }
        : { kind: 'same_request', delayMs: 1_000 },
    },
    error,
  );
}

async function guarded<T>(failed: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw failure(error, failed);
  }
}

export interface DaemonResumeQueueOptions {
  /** Tests only: the compiled storage rows otherwise. */
  readonly rows?: readonly StorageOwnershipRow[];
  /** Decides a row scoped by platform; this host's unless given. */
  readonly platform?: StorageHostPlatform;
  /** Tests only: wall clock for newly enqueued entries. */
  readonly now?: () => number;
}

export function createDaemonResumeQueueHandlers(
  dataRoot: string,
  options: DaemonResumeQueueOptions = {},
): {
  readonly store: ResumeQueueStore;
  readonly handlers: {
    readonly 'core.agent.usageLimit.resumeQueue.load': (
      params: Record<string, never>,
      context: { readonly caller: Parameters<typeof isDesktopPeerCaller>[0] },
    ) => Promise<{ readonly snapshot: CoreAgentResumeQueueSnapshot | null }>;
    readonly 'core.agent.usageLimit.resumeQueue.save': (
      params: { readonly snapshot: CoreAgentResumeQueueSnapshot },
      context: { readonly caller: Parameters<typeof isDesktopPeerCaller>[0] },
    ) => Promise<Record<string, never>>;
    readonly 'core.agent.usageLimit.resumeQueue.get': (
      params: Record<string, never>,
      context: { readonly caller: Parameters<typeof isDesktopPeerCaller>[0] },
    ) => Promise<{ readonly snapshot: CoreAgentResumeQueueSnapshot }>;
    readonly 'core.agent.usageLimit.resumeQueue.enqueue': (
      params: {
        readonly items: readonly CoreAgentResumeQueueItem[];
        readonly automatic?: boolean;
        readonly admissionBlocked?: boolean;
        readonly dispatchingId?: string;
      },
      context: { readonly caller: Parameters<typeof isDesktopPeerCaller>[0] },
    ) => Promise<{
      readonly snapshot: CoreAgentResumeQueueSnapshot;
      readonly changed: boolean;
    }>;
  };
} {
  const store = createResumeQueueStore({
    dataRoot,
    platform:
      options.platform === undefined ? hostPlatform() : options.platform,
    ...(options.rows && { rows: options.rows }),
    ...(options.now && { now: options.now }),
  });
  const READ = "Couldn't read the resume queue.";
  const SAVE = "Couldn't save the resume queue.";

  return {
    store,
    handlers: {
      'core.agent.usageLimit.resumeQueue.load': async (_params, context) => {
        refuseUnlessDesktopPeer(context.caller);
        return guarded(READ, async () => {
          const snapshot = await store.load();
          return { snapshot: snapshot ? wireSnapshot(snapshot) : null };
        });
      },
      'core.agent.usageLimit.resumeQueue.save': async (
        { snapshot },
        context,
      ) => {
        refuseUnlessDesktopPeer(context.caller);
        await guarded(SAVE, () => store.save(snapshot));
        return {};
      },
      'core.agent.usageLimit.resumeQueue.get': async (_params, context) => {
        refuseUnlessDesktopPeer(context.caller);
        return guarded(READ, async () => {
          const snapshot = await store.get();
          return { snapshot: wireSnapshot(snapshot) };
        });
      },
      'core.agent.usageLimit.resumeQueue.enqueue': async (params, context) => {
        refuseUnlessDesktopPeer(context.caller);
        return guarded(SAVE, async () => {
          const result = await store.enqueue({
            items: params.items,
            ...(params.automatic !== undefined && {
              automatic: params.automatic,
            }),
            ...(params.admissionBlocked !== undefined && {
              admissionBlocked: params.admissionBlocked,
            }),
            ...(params.dispatchingId !== undefined && {
              dispatchingId: params.dispatchingId,
            }),
          });
          return {
            snapshot: wireSnapshot(result.snapshot),
            changed: result.changed,
          };
        });
      },
    },
  };
}
