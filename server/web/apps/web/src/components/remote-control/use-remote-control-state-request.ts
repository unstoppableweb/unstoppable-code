'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { RemoteControlStateScope } from '@canopy/protocol/remote-control/shell';
import type { RemoteControlSidebarTarget } from './remote-control-target-types';

export const REMOTE_CONTROL_STATE_REQUEST_DEBOUNCE_MS = 200;

export const REMOTE_CONTROL_STATE_HYDRATION_MAX_WAIT_MS = 60_000;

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
  target?: Record<string, string>;
}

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
  commandsDisabled: boolean;
  completedCommandIds?: readonly string[];
  failedCommandErrors?: Readonly<Record<string, string | undefined>>;
  scopeVisible?: boolean;
  send: (request: {
    type: string;
    target?: Record<string, string | undefined>;
    payload: unknown;
  }) => Promise<{ commandId: string; queuedWhileReconnecting: boolean }>;
}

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

export function resolveScopeHydration(input: {
  firedKey: string | null;
  firedCommandId: string | null;
  currentKey: string | null;
  completedCommandIds: readonly string[];
  failedCommandErrors?: Readonly<Record<string, string | undefined>>;
  firedAtMs: number | null;
  nowMs: number;
  maxWaitMs?: number;
}): boolean {
  if (!input.firedKey || !input.currentKey) return false;
  if (input.firedKey !== input.currentKey) return false;
  if (
    input.firedCommandId !== null &&
    (input.completedCommandIds.includes(input.firedCommandId) ||
      input.failedCommandErrors?.[input.firedCommandId] !== undefined)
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
  isScopeReady: boolean;
  isHydratingScope: boolean;
}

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
  const hadFirstFireRef = useRef<boolean>(false);
  const lastVisibleScopeRef = useRef<string | null>(null);
  const failedScopesRef = useRef<Set<string>>(new Set());
  const processedFailuresRef = useRef<Map<string, string>>(new Map());

  const [fired, setFired] = useState<FiredStateRequest | null>(null);
  const [scopeRequests, setScopeRequests] = useState<
    ReadonlyMap<
      string,
      { commandId: string | null; status: 'pending' | 'complete' | 'failed' }
    >
  >(() => new Map());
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
        failedCommandErrors,
        firedAtMs: null,
        nowMs: 0,
      }),
  };
}
