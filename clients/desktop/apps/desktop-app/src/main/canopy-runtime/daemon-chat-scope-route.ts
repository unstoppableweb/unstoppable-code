import { randomUUID } from 'node:crypto';
import {
  CanopyClientError,
  runAgentHostWrite,
  type AgentHostWriteAttempt,
} from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { PrimaryChatProtectedError } from '@canopy/core-runtime/node/chat/host/messaging/primary-chat-protected-error';
import {
  selectAgentHostRoute,
  type AgentHostRoute,
} from '@canopy/desktop-shared/node/agent-host-route/selector';
import {
  CORE_CHAT_SCOPE_FENCE_TTL_MS,
  CORE_CHAT_SCOPE_GRANTS,
  type CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CanopySchemaInput,
  type CanopySchemaOutput,
} from '@canopy/protocol/canopy-core';
import type { WorkspaceType } from '@canopy/protocol/workspace-type';
import { hasCodeReviewTargetRowSync } from '../lib/code-review-registry';
import {
  getWorkspaceType,
  hasCompleteWorkspaceRegistryIndex,
} from '../lib/workspace-registry';
import {
  daemonOwnsChatScope,
  daemonServedChatScope,
} from './daemon-chat-scope-owner';
import type { ElectronDaemonClient } from './electron-daemon-host';

/*
 * CAN-9199 S27a: ChatStateService's scope flush and deletion fence follow
 * the agent host route. Under `in_process`, which production compiles to,
 * the service runs them on its own repository as before. Under `daemon`,
 * Electron main holds no writer of the daemon-owned chat store, so for a
 * scope the daemon serves `flushScope` and `deleteScope` take the daemon's
 * `core.chat.scope.*` fence over Electron main's proven-peer session and
 * never fall back: an unreachable daemon throws typed, and a reached
 * daemon's refusal stays typed.
 *
 * Per scope (`daemonServesChatScope`), an allow-list of the kinds the
 * daemon's workspace port serves (chat-workspace-port.ts
 * `assertServedChatScope`, chat-targets.ts `DAEMON_SERVED_CHAT_SCOPE_KINDS`):
 * a scope of a single-repo, multi-repo or (CAN-9909 8a-H SC-2) cowork
 * workspace, a legacy standalone chat scope whose cowork `home` scope is
 * that of a cowork workspace, any scope of a cowork workspace the cowork
 * id-map records before main's registry types it (sent canonical, as its
 * reads and commands are), (SC-1) a custom Bot's or App Advisor's scope by
 * its exact canonical project ID, and (SC-5a) a code review scope whose key
 * main's review registry holds, while `code-review-chat` is not indexed as a
 * user workspace. Every other kind (a Bot or code review ID in another
 * letter case, workflow assistant, pipeline editor, plan explore, a
 * standalone chat scope that resolves to no cowork workspace or names the
 * sentinel in another letter case, the app's own scopes, and a workspace
 * whose type is not known) stays in process under either route, as the
 * daemon refuses them and Electron main is their only writer. Until main's
 * registry has decided it, a workspace scope, or a standalone one whose
 * cowork `home` target it has not typed, is refused retryably instead
 * (Codex Run 4 I1, Run 5 I1).
 *
 * Not served yet (S27b): capture, import and copy of chat storage, and any
 * other write Electron main would make inside a fence. Under the daemon route
 * ChatStateService refuses them, and the public fence methods its callers
 * wrap them in, with `chatScopeWritesUnservedError` before any fence or
 * write, so no deletion is left half done.
 *
 * Electron main keeps its own command admission and drain around a routed
 * fence, as its sessions still run here. A routed fence lives for the
 * protocol's longest lifetime; a caller still inside it when it expires
 * gets `core.chat.scope.leaseExpired` on completion.
 */

export const DAEMON_CHAT_SCOPE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({
  darwin: true,
  linux: true,
  win32: true,
});

/** A routed fence's lifetime: the protocol's cap, as a fence is never extended. */
export const DAEMON_CHAT_SCOPE_ROUTE_TTL_MS = CORE_CHAT_SCOPE_FENCE_TTL_MS.max;

// The scope operations stay out of the composed core registries (scope.ts),
// so their types come from their own definitions.
type ScopeDefinitions = typeof CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS;
type ScopeParams<Name extends ScopeOperation> = CanopySchemaInput<
  ScopeDefinitions[Name]['params']
>;
type ScopeResult<Name extends ScopeOperation> = CanopySchemaOutput<
  ScopeDefinitions[Name]['result']
>;

type ScopeOperation =
  | 'core.chat.scope.flush'
  | 'core.chat.scope.deletion.begin'
  | 'core.chat.scope.deletion.complete'
  | 'core.chat.scope.deletion.abort';

/** One routed scope instruction's daemon side; tests inject them. */
export type DaemonChatScopeWrite = <Name extends ScopeOperation>(
  operation: Name,
  params: ScopeParams<Name>,
  attempt: AgentHostWriteAttempt,
) => Promise<ScopeResult<Name>>;

export interface ChatScopeRouteOptions {
  readonly route?: () => AgentHostRoute;
  readonly daemon?: DaemonChatScopeWrite;
  readonly platform?: () => PlatformOperatingSystem | null;
  /** A project's registered workspace type; tests inject it. */
  readonly workspaceType?: (projectId: string) => WorkspaceType | null;
  /** Whether main's registry has published a complete index; tests inject it. */
  readonly registryComplete?: () => boolean;
  /** Whether main's code review registry holds this key; tests inject it. */
  readonly hasCodeReviewRow?: (scopeKey: string) => boolean;
}

type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

// The owner policy lives in its own module so this route stays a thin
// forwarder; re-exported for its existing importers.
export {
  CHAT_SCOPE_OWNER_UNRESOLVED_REASON,
  CHAT_SCOPE_WRITES_UNSERVED_REASON,
  chatScopeOwnerUnresolvedError,
  chatScopeWritesUnservedError,
  daemonChatScopeDecided,
  daemonServesChatScope,
} from './daemon-chat-scope-owner';

/** The scope operations ChatStateService routes. */
export interface ChatScopeRoute {
  /**
   * Whether the daemon serves this scope's operations now. Under the daemon
   * route a scope it does not serve yet that main's registry has not decided
   * throws {@link chatScopeOwnerUnresolvedError}, before any store access.
   */
  isDaemon(scope: ScopeKey): boolean;
  /** `core.chat.scope.flush`, outside any fence. */
  flush(scope: ScopeKey): Promise<void>;
  /**
   * Runs `operation` inside a daemon fence: complete on success, abort on
   * failure. A complete that does not apply aborts the fence and fails.
   */
  withFence<T>(
    scope: ScopeKey,
    fence: 'service' | 'storage',
    operation: () => Promise<T>,
  ): Promise<T>;
  /** A storage fence completed with `wipe`; answers the removed chat ids. */
  wipe(scope: ScopeKey): Promise<readonly string[]>;
}

const owner = new AbortController();

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Electron main's chat scope session; the import tabs route shares it. */
export async function daemonSession(): Promise<ElectronDaemonClient> {
  // Loaded on first use: the in-process route never opens a daemon session.
  const { getElectronDaemonConnections, getElectronDaemonFilesContext } =
    await import('./electron-daemon-access');
  const { markUnreachable } = await import('./electron-daemon-connection');
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:chat-scope',
    authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_CHAT_SCOPE_GRANTS.flush, CORE_CHAT_SCOPE_GRANTS.host],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

/** The default daemon side: the instruction on Electron main's own session. */
export const electronDaemonChatScopeWrite: DaemonChatScopeWrite = async (
  operation,
  params,
  attempt,
) => {
  const client = await daemonSession();
  attempt.markReached();
  attempt.markDispatched();
  // One call site for the four instructions; each name and its params agree
  // by the DaemonChatScopeWrite signature.
  return client.instruction(
    operation as 'core.chat.scope.flush',
    params as ScopeParams<'core.chat.scope.flush'>,
  ) as Promise<never>;
};

/** Where scope operations run: the injected route, else the compiled one. */
export function resolveChatScopeRoute(
  options: ChatScopeRouteOptions = {},
): () => AgentHostRoute {
  const select =
    options.route ?? ((): AgentHostRoute => selectAgentHostRoute());
  const readPlatform = options.platform ?? hostPlatform;
  return (): AgentHostRoute => {
    const platform = readPlatform();
    return platform !== null && DAEMON_CHAT_SCOPE_PLATFORMS[platform]
      ? select()
      : 'in_process';
  };
}

const hasScopeCode = (error: unknown, code: string): boolean =>
  error instanceof CanopyOperationError &&
  error.payload.code === `core.chat.scope.${code}`;

export function createChatScopeRoute(
  options: ChatScopeRouteOptions = {},
): ChatScopeRoute {
  const route = resolveChatScopeRoute(options);
  const injected = options.daemon;
  const workspaceType = options.workspaceType ?? getWorkspaceType;
  const registryComplete =
    options.registryComplete ?? hasCompleteWorkspaceRegistryIndex;
  const hasCodeReviewRow =
    options.hasCodeReviewRow ?? hasCodeReviewTargetRowSync;

  const sendScope = async <Name extends ScopeOperation>(
    operation: Name,
    params: ScopeParams<Name>,
  ): Promise<ScopeResult<Name>> => {
    try {
      return await runAgentHostWrite({
        operation,
        // Main's own write is named so the census proves each send (CAN-7837).
        daemon: (attempt) =>
          injected
            ? injected(operation, params, attempt)
            : electronDaemonChatScopeWrite(operation, params, attempt),
      });
    } catch (error) {
      // A lost reply stays CanopyOutcomeUnknownError: the caller reconciles
      // under the same key instead of reading it as a refusal.
      if (error instanceof CanopyOutcomeUnknownError) throw error;
      throw error instanceof CanopyClientError
        ? new CanopyOperationError(error.payload, error)
        : error;
    }
  };
  const meta = (): { idempotencyKey: string } => ({
    idempotencyKey: randomUUID(),
  });

  const begin = async (
    scope: ScopeKey,
    fence: 'service' | 'storage',
  ): Promise<string> => {
    const { fenceId } = await sendScope('core.chat.scope.deletion.begin', {
      scope: daemonServedChatScope(scope),
      fence,
      ttlMs: DAEMON_CHAT_SCOPE_ROUTE_TTL_MS,
      _meta: meta(),
    });
    return fenceId;
  };
  /** Ends a fence; answers whether the daemon no longer holds it. */
  const abort = async (fenceId: string): Promise<boolean> => {
    try {
      await sendScope('core.chat.scope.deletion.abort', {
        fenceId,
        _meta: meta(),
      });
      return true;
    } catch (error) {
      // Already ended (completed, expired or its lease ended).
      return hasScopeCode(error, 'fenceNotFound');
    }
  };

  /**
   * A lost complete reply is retried once under the same key: it answers the
   * first result, or runs once if the daemon never saw it. Only the replayed
   * final failure of a claimed complete (`queueNotDiscarded`, CQ-2c-0)
   * settles it; any other retry failure (unreached, or fenceNotFound after a
   * restart) proves nothing, so the outcome stays unknown.
   */
  const complete = async (
    fenceId: string,
    wipe: boolean,
  ): Promise<ScopeResult<'core.chat.scope.deletion.complete'>> => {
    const params = { fenceId, wipe, _meta: meta() };
    try {
      return await sendScope('core.chat.scope.deletion.complete', params);
    } catch (error) {
      if (!(error instanceof CanopyOutcomeUnknownError)) throw error;
      try {
        return await sendScope('core.chat.scope.deletion.complete', params);
      } catch (retryError) {
        if (hasScopeCode(retryError, 'queueNotDiscarded')) throw retryError;
        throw error;
      }
    }
  };

  return {
    isDaemon: (scope) =>
      route() === 'daemon' &&
      daemonOwnsChatScope(
        scope,
        workspaceType,
        registryComplete,
        hasCodeReviewRow,
      ),
    flush: async (scope) => {
      await sendScope('core.chat.scope.flush', {
        scope: daemonServedChatScope(scope),
      });
    },
    withFence: async (scope, fence, operation) => {
      const fenceId = await begin(scope, fence);
      let result: Awaited<ReturnType<typeof operation>>;
      try {
        result = await operation();
      } catch (error) {
        // The operation's own failure is the one the caller sees; an abort
        // that fails leaves a fence that ends at its expiry or lease end.
        await abort(fenceId);
        throw error;
      }
      // CAN-9199 CQ-2c-0: the daemon commits the scope's queue deletion
      // (discarding its queued sends) only on a complete it applied; an
      // abort or expiry rolls it back. So this answers success only once
      // complete applied, and a deletion whose complete failed fails too,
      // never a success whose queued sends the daemon kept.
      try {
        const completed = await complete(fenceId, false);
        // A schema-valid refusal did not apply either.
        if (completed.outcome !== 'applied')
          throw new PrimaryChatProtectedError(
            completed.refusal?.operation ?? 'delete',
          );
      } catch (error) {
        // An expired fence reopened the scope while the operation ran.
        if (hasScopeCode(error, 'leaseExpired')) throw error;
        // Ends a fence the daemon still holds; the queue deletion rolls back.
        await abort(fenceId);
        throw error;
      }
      return result;
    },
    wipe: async (scope) => {
      const fenceId = await begin(scope, 'storage');
      let completed: ScopeResult<'core.chat.scope.deletion.complete'>;
      try {
        completed = await complete(fenceId, true);
      } catch (error) {
        // Complete ends the fence on the daemon whatever it answers; the
        // abort only covers a call the daemon never saw.
        await abort(fenceId);
        throw error;
      }
      if (completed.outcome === 'rejected')
        throw new PrimaryChatProtectedError(
          completed.refusal?.operation ?? 'delete',
        );
      return completed.removedChatIds;
    },
  };
}
