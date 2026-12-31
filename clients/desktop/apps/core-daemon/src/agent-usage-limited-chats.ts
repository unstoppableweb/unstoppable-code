import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  type CanopyDispatcherInstructionHandlerMap,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  createUsageLimitedChatsStore,
  type UsageLimitedChatsStore,
} from '@canopy/core-runtime/node/chat/usage-limited-chats-store';
import {
  StorageWriteRefusedError,
  type StorageHostPlatform,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_AGENT_USAGE_LIMIT_GRANTS,
  CORE_AGENT_USAGE_LIMIT_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_USAGE_LIMIT_MAX_ENTRIES,
  CORE_AGENT_USAGE_LIMIT_MAX_LABEL,
  CORE_AGENT_USAGE_LIMIT_OPERATIONS,
  CoreAgentUsageLimitEntrySchema,
  type CoreAgentUsageLimitEntry,
} from '@canopy/protocol/canopy-core';
import { createDaemonResumeQueueHandlers } from './agent-resume-queue';

/*
 * The usage-limited chats registry on core-daemon (CAN-9909), its single
 * writer on macOS, Linux and Windows. Electron main records, clears and
 * lists interrupted chats, and keeps the Codex sign-in resume grants and
 * claims, through `core.agent.usageLimit.*` as the launching desktop's proven
 * peer; it never writes the files.
 */

function hostPlatform(): StorageHostPlatform {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    // An unknown host decides the row as written (writer-authority).
    return null;
  }
}

function refuseUnlessDesktopPeer(
  caller: Parameters<typeof isDesktopPeerCaller>[0],
): void {
  if (!isDesktopPeerCaller(caller))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Only the launching desktop keeps interrupted chats.',
      retry: { kind: 'never' },
    });
}

/** A registry or side file that is not valid JSON; never fixed by a retry. */
function isUnreadable(error: unknown): boolean {
  return (
    error instanceof SyntaxError ||
    (typeof error === 'object' &&
      error !== null &&
      'name' in error &&
      error.name === 'SyntaxError')
  );
}

/** Typed and redacted: no chat IDs, titles or paths in the error. */
function failure(error: unknown, failed: string): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  const refused = error instanceof StorageWriteRefusedError;
  const unreadable = !refused && isUnreadable(error);
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: unreadable
        ? 'core.agent.usageLimit.unreadable'
        : 'core.agent.usageLimit.unavailable',
      message: refused
        ? `${failed} This device doesn't keep interrupted chats in the background service.`
        : unreadable
          ? `${failed} The saved list is damaged.`
          : failed,
      // Rows refusing the daemon on this host, or a file that is not valid
      // JSON, stay that way: only a failed read or replace is worth a retry.
      retry:
        refused || unreadable
          ? { kind: 'never' }
          : { kind: 'same_request', delayMs: 1_000 },
    },
    error,
  );
}

/**
 * The newest entries that fit one reply, labels cut to the wire bound. An
 * entry an older Electron main stored outside the wire bounds (an empty or
 * oversized ID) is left out, so one bad entry never fails the whole list.
 */
function wireEntries(
  entries: readonly CoreAgentUsageLimitEntry[],
): CoreAgentUsageLimitEntry[] {
  return [...entries]
    .sort((a, b) => a.detectedAt - b.detectedAt)
    .map((entry) => ({
      ...entry,
      workspaceName: entry.workspaceName.slice(
        0,
        CORE_AGENT_USAGE_LIMIT_MAX_LABEL,
      ),
      chatTitle: entry.chatTitle.slice(0, CORE_AGENT_USAGE_LIMIT_MAX_LABEL),
    }))
    .filter((entry) => CoreAgentUsageLimitEntrySchema.safeParse(entry).success)
    .slice(-CORE_AGENT_USAGE_LIMIT_MAX_ENTRIES);
}

async function guarded<T>(failed: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw failure(error, failed);
  }
}

type UsageLimitHandlers = CanopyDispatcherInstructionHandlerMap<
  typeof CORE_AGENT_USAGE_LIMIT_INSTRUCTION_DEFINITIONS
>;

export interface DaemonUsageLimitedChatsOptions {
  /** Tests only: the compiled storage rows otherwise. */
  readonly rows?: readonly StorageOwnershipRow[];
  /** Decides a row scoped by platform; this host's unless given. */
  readonly platform?: StorageHostPlatform;
}

function createDaemonUsageLimitedChats(
  dataRoot: string,
  options: DaemonUsageLimitedChatsOptions = {},
): {
  readonly module: RuntimeModule;
  readonly store: UsageLimitedChatsStore;
  /** The instruction handlers the module serves, typed by their definitions. */
  readonly handlers: UsageLimitHandlers;
} {
  const store = createUsageLimitedChatsStore({
    dataRoot,
    platform:
      options.platform === undefined ? hostPlatform() : options.platform,
    ...(options.rows && { rows: options.rows }),
  });
  const resumeQueue = createDaemonResumeQueueHandlers(dataRoot, options);
  const SAVE = "Couldn't save the interrupted chat.";
  const READ = "Couldn't read the interrupted chats.";
  const AUTH = "Couldn't save the sign-in resume state.";

  const handlers: UsageLimitHandlers = {
    'core.agent.usageLimit.list': async (_params, context) => {
      refuseUnlessDesktopPeer(context.caller);
      return guarded(READ, async () => ({
        entries: wireEntries(await store.list(true)),
      }));
    },
    'core.agent.usageLimit.hasCodexAuthenticationGrant': async (
      { attemptId, authFingerprint },
      context,
    ) => {
      refuseUnlessDesktopPeer(context.caller);
      return guarded(AUTH, async () => ({
        granted: await store.hasCodexAuthenticationGrant(
          attemptId,
          authFingerprint,
        ),
      }));
    },
    'core.agent.usageLimit.record': async ({ entry }, context) => {
      refuseUnlessDesktopPeer(context.caller);
      await guarded(SAVE, () => store.record(entry));
      return {};
    },
    'core.agent.usageLimit.recordInterrupted': async ({ entries }, context) => {
      refuseUnlessDesktopPeer(context.caller);
      await guarded(SAVE, () => store.recordInterrupted(entries));
      return {};
    },
    'core.agent.usageLimit.claimAutoArm': async (
      { target, interruption, armedAt },
      context,
    ) => {
      refuseUnlessDesktopPeer(context.caller);
      return guarded(SAVE, async () => ({
        claimed: await store.claimAutoArm(target, interruption, armedAt),
      }));
    },
    'core.agent.usageLimit.releaseAutoArm': async (
      { target, interruption },
      context,
    ) => {
      refuseUnlessDesktopPeer(context.caller);
      await guarded(SAVE, () => store.releaseAutoArm(target, interruption));
      return {};
    },
    'core.agent.usageLimit.suppressAccountProxyRecovery': async (
      { interruptions },
      context,
    ) => {
      refuseUnlessDesktopPeer(context.caller);
      await guarded(SAVE, () =>
        store.suppressAccountProxyRecovery(interruptions),
      );
      return {};
    },
    'core.agent.usageLimit.clear': async (
      { target, onlyIfDetectedBefore, onlyIfDetectedAt },
      context,
    ) => {
      refuseUnlessDesktopPeer(context.caller);
      return guarded(SAVE, () =>
        store.clear(target, {
          ...(onlyIfDetectedBefore !== undefined && {
            onlyIfDetectedBefore,
          }),
          ...(onlyIfDetectedAt !== undefined && { onlyIfDetectedAt }),
        }),
      );
    },
    'core.agent.usageLimit.clearAuthentication': async (
      { target, attemptId },
      context,
    ) => {
      refuseUnlessDesktopPeer(context.caller);
      await guarded(SAVE, () => store.clearAuthentication(target, attemptId));
      return {};
    },
    'core.agent.usageLimit.recordCodexAuthenticationGrant': async (
      { attemptId, authFingerprint },
      context,
    ) => {
      refuseUnlessDesktopPeer(context.caller);
      await guarded(AUTH, () =>
        store.recordCodexAuthenticationGrant(attemptId, authFingerprint),
      );
      return {};
    },
    'core.agent.usageLimit.revokeCodexAuthenticationGrant': async (
      { attemptId },
      context,
    ) => {
      refuseUnlessDesktopPeer(context.caller);
      await guarded(AUTH, () =>
        store.revokeCodexAuthenticationGrant(attemptId),
      );
      return {};
    },
    'core.agent.usageLimit.claimCodexAuthenticationResume': async (
      { key, equivalentKeys },
      context,
    ) => {
      refuseUnlessDesktopPeer(context.caller);
      return guarded(AUTH, async () => ({
        claimed: await store.claimCodexAuthenticationResume(
          key,
          equivalentKeys,
        ),
      }));
    },
    'core.agent.usageLimit.clearCodexAuthenticationResumeClaim': async (
      { keys },
      context,
    ) => {
      refuseUnlessDesktopPeer(context.caller);
      await guarded(AUTH, () =>
        store.clearCodexAuthenticationResumeClaim(keys),
      );
      return {};
    },
    ...resumeQueue.handlers,
  };

  const module = defineRuntimeModule({
    name: 'core.agent.usageLimit',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_AGENT_USAGE_LIMIT_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: handlers,
      streams: {},
    },
  });
  return { module, store, handlers };
}

/**
 * The module, the peer-only grant, and its operations, which
 * route-registry/agent.ts lists as lease-bound.
 */
export const daemonUsageLimitedChats = {
  create: createDaemonUsageLimitedChats,
  callerGrants: [CORE_AGENT_USAGE_LIMIT_GRANTS.host],
  operations: CORE_AGENT_USAGE_LIMIT_OPERATIONS,
} as const;
