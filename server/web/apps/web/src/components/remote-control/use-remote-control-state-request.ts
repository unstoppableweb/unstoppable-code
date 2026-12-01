'use client';

// The shell's scoped state requests (CAN-5986: Portal is retired). They go
// through the shell's own `onSendCommand`, which a directly controlled
// computer answers with a fresh read, so the shell's scope hydration and
// question landing keep working over direct and cloud.

import { useEffect, useMemo, useRef, useState } from 'react';
import type { RemoteControlStateScope } from '@canopy/protocol/remote-control/shell';
import type { RemoteControlSidebarTarget } from './remote-control-target-types';

/**
 * Debounce window for target/tab changes. Plan §F8: target change should
 * use a 150–300 ms debounce so toggling between adjacent worktrees (or
 * tabs) does not stampede local Canopy with redundant snapshot requests.
 * The initial-mount fire is intentionally immediate so the first paint
 * still hydrates without an extra round-trip.
 */
export const REMOTE_CONTROL_STATE_REQUEST_DEBOUNCE_MS = 200;

/**
 * Upper bound on how long the "syncing" state for a freshly fired scope can
 * stay sticky when no completion signal ever arrives (dead request, dropped
 * session). The PRIMARY end signal is the `portal.command.completed` event
 * for the fired `portal.state.request` — it arrives after the snapshot's
 * data events in the same ordered stream, so clearing on completion is
 * exact. The old behavior used a fixed 1.5 s timer, which expired long
 * before large real-world snapshots arrived (5–30 s observed), leaving bare
 * empty states with no indication anything was loading.
 */
export const REMOTE_CONTROL_STATE_HYDRATION_MAX_WAIT_MS = 60_000;

/**
 * The set of tabs the {@link RemoteControlShell} renders. Mirrors the literal union
 * the shell uses internally; declared here so the resolver can be exercised
 * without importing the shell itself in tests.
 */
export type RemoteControlShellTab =
  | 'chat'
  | 'activity'
  | 'terminal'
  | 'scripts'
  | 'hooks'
  | 'plans'
  | 'pipelines'
  | 'diff'
  | 'files';

export interface RemoteControlStateRequest {
  scope: RemoteControlStateScope;
  /** Canonical-keys-only target for the request, if any. */
  target?: Record<string, string>;
}

/**
 * Map an `(activeTab, sidebarTarget)` pair to the `portal.state.request`
 * scope + target the browser should enqueue. The mapping reflects the
 * frontend plan §Phase 1:
 *
 *   - Chat + worktree         → `worktree`
 *   - Chat + standalone chat  → `standalone_chat`
 *   - Terminal/Scripts/Hooks/Plans/Pipelines/Diff/Files
 *                             → matching scope, scoped to the worktree
 *                               (or standalone chat) the sidebar selected
 *   - Activity                → returns `null`; the activity tab renders
 *                               the cached `overview` snapshot the page
 *                               already requests on session activation.
 *
 * The resolver only emits canonical {@link RemoteControlTarget} keys
 * (`workspaceLocalId`, `worktreeLocalId`, `standaloneChatLocalId`, ...).
 * Legacy aliases like `workspaceId`/`worktreeId`/`standaloneChatId` are
 * never emitted on the wire.
 */
export function resolveStateRequest(
  tab: RemoteControlShellTab,
  target: RemoteControlSidebarTarget,
): RemoteControlStateRequest | null {
  switch (tab) {
    case 'activity':
      return null;
    case 'chat':
      if (target.kind === 'worktree') {
        return {
          scope: 'worktree',
          target: {
            workspaceLocalId: target.workspaceLocalId,
            worktreeLocalId: target.worktreeLocalId,
          },
        };
      }
      if (target.kind === 'standalone-chat') {
        return {
          scope: 'standalone_chat',
          target: { standaloneChatLocalId: target.standaloneChatId },
        };
      }
      if (target.kind === 'workspace') {
        return {
          scope: 'workspace',
          target: { workspaceLocalId: target.workspaceLocalId },
        };
      }
      return null;
    case 'terminal':
    case 'scripts':
    case 'hooks':
    case 'plans':
    case 'pipelines':
    case 'diff':
    case 'files': {
      const canonical = canonicalTarget(target);
      // Feature panels need a worktree (or standalone chat) selection so the
      // backend knows which subtree to scan; bail when the sidebar is empty.
      if (!canonical) return null;
      return { scope: tab, target: canonical };
    }
    default:
      return null;
  }
}

function canonicalTarget(
  target: RemoteControlSidebarTarget,
): Record<string, string> | undefined {
  if (target.kind === 'worktree') {
    return {
      workspaceLocalId: target.workspaceLocalId,
      worktreeLocalId: target.worktreeLocalId,
    };
  }
  if (target.kind === 'workspace') {
    return { workspaceLocalId: target.workspaceLocalId };
  }
  if (target.kind === 'standalone-chat') {
    return { standaloneChatLocalId: target.standaloneChatId };
  }
  return undefined;
}

/**
 * Compose a stable string key for a `portal.state.request`. Used to dedupe
 * enqueues per `(sessionId, target key, tab)` per the frontend plan §F1. The
 * function is exported so tests can pin the keying rule without standing up
 * the shell.
 */
export function buildStateRequestKey(input: {
  sessionId: string;
  scope: RemoteControlStateScope;
  target?: Record<string, string>;
}): string {
  const sortedKeys = Object.keys(input.target ?? {}).sort();
  const targetKey = sortedKeys
    .map((k) => `${k}=${input.target?.[k] ?? ''}`)
    .join(';');
  return `${input.sessionId}|${input.scope}|${targetKey}`;
}

export interface UseRemoteControlStateRequestOptions {
  sessionId: string | null;
  target: RemoteControlSidebarTarget;
  activeTab: RemoteControlShellTab;
  /** True when the visible status is inactive/ended/pending. */
  commandsDisabled: boolean;
  /**
   * Recently completed/failed command ids from the shell state
   * (`RemoteControlSessionShellState.completedCommandIds`). Ends the syncing hint
   * exactly when the fired state request finishes on the desktop.
   */
  completedCommandIds?: readonly string[];
  /** Terminal failures are not authoritative snapshots. */
  failedCommandErrors?: Readonly<Record<string, string | undefined>>;
  /** False while another surface covers the target; returning may retry it. */
  scopeVisible?: boolean;
  send: (request: {
    type: string;
    target?: Record<string, string | undefined>;
    payload: unknown;
  }) => Promise<{ commandId: string; queuedWhileReconnecting: boolean }>;
}

/**
 * Pure decision function: should the hook enqueue a state-request now?
 *
 * Returns the canonical request + dedupe key when the inputs map to a
 * fresh `(sessionId, target key, tab)` combination, or `null` when the
 * hook should be a no-op (no session, disabled, no scope, or already
 * fired). Exported so tests can pin the decision without standing up
 * React.
 */
export function decideStateRequest(input: {
  issued: Set<string>;
  sessionId: string | null;
  commandsDisabled: boolean;
  activeTab: RemoteControlShellTab;
  target: RemoteControlSidebarTarget;
}): {
  key: string;
  command: {
    type: 'portal.state.request';
    target?: Record<string, string>;
    payload: {
      scope: RemoteControlStateScope;
      target?: Record<string, string>;
    };
  };
} | null {
  if (!input.sessionId) return null;
  const request = resolveStateRequest(input.activeTab, input.target);
  if (!request) return null;
  const key =
    buildStateRequestKey({
      sessionId: input.sessionId,
      scope: request.scope,
      target: request.target,
    }) + (input.commandsDisabled ? '|cached' : '');
  if (input.issued.has(key)) return null;
  return {
    key,
    command: {
      type: 'portal.state.request',
      target: request.target,
      payload: { scope: request.scope, target: request.target },
    },
  };
}

/**
 * Pure decision: is the syncing hint for the CURRENT selection still live?
 *
 * True while the last fired state request (a) matches the scope the user is
 * looking at, (b) has not yet been acknowledged complete/failed by local
 * Canopy, and (c) is within the max-wait safety window. A `null`
 * `firedCommandId` means the command POST has not resolved yet — still
 * in flight. Exported so tests can pin the rule without standing up React.
 */
export function resolveScopeHydration(input: {
  firedKey: string | null;
  firedCommandId: string | null;
  currentKey: string | null;
  completedCommandIds: readonly string[];
  firedAtMs: number | null;
  nowMs: number;
  maxWaitMs?: number;
}): boolean {
  if (!input.firedKey || !input.currentKey) return false;
  if (input.firedKey !== input.currentKey) return false;
  if (
    input.firedCommandId !== null &&
    input.completedCommandIds.includes(input.firedCommandId)
  ) {
    return false;
  }
  const maxWaitMs =
    input.maxWaitMs ?? REMOTE_CONTROL_STATE_HYDRATION_MAX_WAIT_MS;
  if (input.firedAtMs !== null && input.nowMs - input.firedAtMs >= maxWaitMs) {
    return false;
  }
  return true;
}

export interface UseRemoteControlStateRequestResult {
  /**
   * True once the current scope's successful request completion is observed.
   * Includes scheduling/POST time in the pending state and remembers cached
   * scopes, independently of the syncing hint's safety expiry.
   */
  isScopeReady: boolean;
  /**
   * True while a state request was just enqueued for the *current*
   * `(sessionId, target, activeTab)` and the panel has not yet had time
   * to receive events back. Panels can OR this with the page-level
   * hydration flag to swap their "No X synced" empty messaging for a
   * "Syncing X from Canopy..." hint while the user is waiting.
   */
  isHydratingScope: boolean;
}

/**
 * Resolve the canonical scope key the panel for `(sessionId, target,
 * activeTab)` would request. Returns `null` for the activity tab and any
 * combination that does not map to a request (no session, empty target,
 * etc.). Exported so tests can pin the resolution rule without standing
 * up React.
 */
export function currentScopeKey(input: {
  sessionId: string | null;
  target: RemoteControlSidebarTarget;
  activeTab: RemoteControlShellTab;
}): string | null {
  if (!input.sessionId) return null;
  const request = resolveStateRequest(input.activeTab, input.target);
  if (!request) return null;
  return buildStateRequestKey({
    sessionId: input.sessionId,
    scope: request.scope,
    target: request.target,
  });
}

/**
 * Targeted-state-request driver. Watches `(sessionId, target, activeTab)`
 * and enqueues a `portal.state.request` once per unique combination, per
 * the frontend plan §Phase 1.
 *
 * Dedupe semantics:
 *
 *  - The dedupe key is `(sessionId, scope, sorted target kvs)` so flipping
 *    back to a previously-visited tab/target does not re-fire while the
 *    cached snapshot is still warm.
 *  - The dedupe set resets whenever `sessionId` changes so a new session
 *    starts with a clean slate.
 *  - When `commandsDisabled` is true (inactive/ended/pending) the hook
 *    skips sending — the page-level command POST would 409 anyway, and
 *    skipping prevents the dedupe set from being polluted with combos
 *    that never received data.
 *  - If the send fails, the dedupe entry is dropped so the user can
 *    retry by re-selecting the tab/target. Refresh buttons inside each
 *    panel issue their own scoped command and remain the explicit
 *    "force a new snapshot" affordance.
 *
 * Returns `isHydratingScope` so the shell can flip per-panel empty copy
 * to a "Syncing..." hint while the long-poll catches up after a fresh
 * fire.
 */
interface FiredStateRequest {
  key: string;
  commandId: string | null;
  firedAtMs: number;
}

export function useRemoteControlStateRequest(
  options: UseRemoteControlStateRequestOptions,
): UseRemoteControlStateRequestResult {
  const {
    sessionId,
    target,
    activeTab,
    commandsDisabled,
    completedCommandIds,
    failedCommandErrors,
    scopeVisible = true,
    send,
  } = options;

  const issuedRef = useRef<Set<string>>(new Set());
  const lastSessionRef = useRef<string | null>(null);
  // First fire after a session arrives is immediate; subsequent
  // target/tab toggles within the same session are debounced. Plan §F8.
  const hadFirstFireRef = useRef<boolean>(false);
  const lastVisibleScopeRef = useRef<string | null>(null);
  const failedScopesRef = useRef<Set<string>>(new Set());
  const processedFailuresRef = useRef<Map<string, string>>(new Map());

  // Last fired request (scope key + the commandId the server assigned).
  // The syncing hint stays live until the command's completion event lands
  // or the max-wait safety expires.
  const [fired, setFired] = useState<FiredStateRequest | null>(null);
  const [scopeRequests, setScopeRequests] = useState<
    ReadonlyMap<
      string,
      { commandId: string | null; status: 'pending' | 'complete' | 'failed' }
    >
  >(() => new Map());
  // Scope key whose max-wait safety window has elapsed. Kept as state (set
  // by a timer) so render stays pure — no Date.now() during render.
  const [expiredKey, setExpiredKey] = useState<string | null>(null);

  useEffect(() => {
    if (lastSessionRef.current !== sessionId) {
      lastSessionRef.current = sessionId;
      issuedRef.current = new Set();
      hadFirstFireRef.current = false;
      lastVisibleScopeRef.current = null;
      failedScopesRef.current = new Set();
      processedFailuresRef.current = new Map();
      setScopeRequests(new Map());
      // No need to reset `fired` here: the key encodes sessionId (via
      // {@link buildStateRequestKey}), so a stale key from the old session
      // can never match `currentScopeKey` for the new session.
    }
  }, [sessionId]);

  useEffect(() => {
    const requestKey =
      currentScopeKey({ sessionId, target, activeTab })?.concat(
        commandsDisabled ? '|cached' : '',
      ) ?? null;
    const visibleKey = scopeVisible ? requestKey : null;
    const entered = visibleKey !== lastVisibleScopeRef.current;
    lastVisibleScopeRef.current = visibleKey;
    if (
      requestKey !== null &&
      failedScopesRef.current.has(requestKey) &&
      (!scopeVisible || !entered)
    )
      return;
    const decision = decideStateRequest({
      issued: issuedRef.current,
      sessionId,
      commandsDisabled,
      activeTab,
      target,
    });
    if (!decision) return;
    failedScopesRef.current.delete(decision.key);
    const issued = issuedRef.current;

    // Capture the current target/tab in the closure so the debounced
    // dispatch only fires when the user has settled. If they keep moving,
    // each new effect run cancels the prior timer.
    const fire = (): void => {
      issuedRef.current.add(decision.key);
      hadFirstFireRef.current = true;
      setFired({ key: decision.key, commandId: null, firedAtMs: Date.now() });
      setScopeRequests((current) =>
        new Map(current).set(decision.key, {
          commandId: null,
          status: 'pending',
        }),
      );
      setExpiredKey((current) => (current === decision.key ? null : current));
      send(decision.command)
        .then((result) => {
          if (issuedRef.current !== issued) return;
          setScopeRequests((current) =>
            new Map(current).set(decision.key, {
              commandId: result.commandId,
              status: 'pending',
            }),
          );
          setFired((current) =>
            current && current.key === decision.key
              ? { ...current, commandId: result.commandId }
              : current,
          );
        })
        .catch(() => {
          if (issuedRef.current !== issued) return;
          issuedRef.current.delete(decision.key);
          setScopeRequests((current) => {
            const next = new Map(current);
            next.delete(decision.key);
            return next;
          });
          setFired((current) =>
            current && current.key === decision.key ? null : current,
          );
        });
    };

    if (!hadFirstFireRef.current) {
      // Initial shell hydration fires immediately — there's no prior
      // request in flight, and the user is waiting on data to render.
      fire();
      return undefined;
    }

    const debounceTimer = setTimeout(
      fire,
      REMOTE_CONTROL_STATE_REQUEST_DEBOUNCE_MS,
    );
    return (): void => {
      clearTimeout(debounceTimer);
    };
  }, [sessionId, target, activeTab, commandsDisabled, scopeVisible, send]);

  useEffect(() => {
    for (const [key, request] of scopeRequests) {
      if (
        request.status === 'failed' &&
        request.commandId !== null &&
        processedFailuresRef.current.get(key) !== request.commandId
      ) {
        processedFailuresRef.current.set(key, request.commandId);
        failedScopesRef.current.add(key);
        issuedRef.current.delete(key);
      }
    }
  }, [scopeRequests]);

  // Safety expiry: mark the fired key expired when the max wait elapses so
  // a dead request's hint cannot spin forever.
  useEffect(() => {
    if (!fired) return;
    const remaining =
      fired.firedAtMs + REMOTE_CONTROL_STATE_HYDRATION_MAX_WAIT_MS - Date.now();
    const timer = setTimeout(
      () => {
        setExpiredKey(fired.key);
      },
      Math.max(0, remaining),
    );
    return (): void => {
      clearTimeout(timer);
    };
  }, [fired]);

  const completed = new Set(completedCommandIds);
  const newlyCompleted = [...scopeRequests].filter(
    ([, request]) =>
      request.status === 'pending' &&
      request.commandId !== null &&
      (completed.has(request.commandId) ||
        failedCommandErrors?.[request.commandId] !== undefined),
  );
  if (newlyCompleted.length > 0) {
    const next = new Map(scopeRequests);
    for (const [key, request] of newlyCompleted) {
      next.set(key, {
        ...request,
        status:
          request.commandId !== null &&
          failedCommandErrors?.[request.commandId] !== undefined
            ? 'failed'
            : 'complete',
      });
    }
    setScopeRequests(next);
  }

  const scopeKey = useMemo(
    () =>
      currentScopeKey({ sessionId, target, activeTab })?.concat(
        commandsDisabled ? '|cached' : '',
      ) ?? null,
    [sessionId, target, activeTab, commandsDisabled],
  );

  const maxWaitElapsed = expiredKey !== null && expiredKey === fired?.key;

  return {
    isScopeReady:
      scopeKey !== null && scopeRequests.get(scopeKey)?.status === 'complete',
    isHydratingScope:
      !maxWaitElapsed &&
      resolveScopeHydration({
        firedKey: fired?.key ?? null,
        firedCommandId: fired?.commandId ?? null,
        currentKey: scopeKey,
        completedCommandIds: completedCommandIds ?? [],
        // Time-based expiry is handled via the expiredKey state above so
        // render stays pure; the pure function's clock clause is unused here.
        firedAtMs: null,
        nowMs: 0,
      }),
  };
}
