import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import { useCanopyClient } from '@canopy/app-state';
import {
  CURATED_MCP_TRY_IT_SOURCE_ID,
  ACCOUNT_MCP_TRY_IT_SOURCE_ID,
  type TryItCapability,
} from '@canopy/protocol/try-it';
import type { AccountMcpConnectionSummary } from '@canopy/execution-engine/types/mcp-servers';
import type { TryItSetupAction } from '@canopy/ui-shared/components';
import {
  useAccountMcpSignIn,
  accountMcpSignInTargetKey,
  type AccountMcpSignInTarget,
} from '@/components/mcp/useAccountMcpSignIn';
import type { DesktopTryItTarget } from '@/hooks/useTryItSignInContinuation';
import { isInAppBrowserAvailable } from '@/lib/remote-control/in-app-browser-availability';
import { useTryItSetupPaneStore } from '@/stores/tryItSetupPaneStore';

export type TryItSetupPhase = 'idle' | 'active' | 'cancelled' | 'failed';

export interface UseTryItSetupInput {
  target: DesktopTryItTarget;
  capability: TryItCapability | null;
  requestId: string | null;
  accountKey: string | null;
  phase: TryItSetupPhase;
  setPhase: (phase: TryItSetupPhase) => void;
  resume: (requestId: string) => boolean;
}

export interface TryItSetup {
  setup?: TryItSetupAction;
  loading: boolean;
  errorMessage?: string;
  dialogs: JSX.Element;
}

type ResolvedTarget =
  | {
      kind: 'ready';
      target: AccountMcpSignInTarget;
      requiresSignIn: boolean;
      connected: boolean;
    }
  | { kind: 'unavailable'; message: string };

type Connections =
  | { status: 'loading'; key: string }
  | {
      status: 'ready';
      key: string;
      list: readonly AccountMcpConnectionSummary[];
    }
  | { status: 'error'; key: string };

export function resolveTryItSetupTarget(
  capability: TryItCapability,
  connections: readonly AccountMcpConnectionSummary[],
): ResolvedTarget {
  if (
    capability.kind !== 'mcp' ||
    (capability.sourceId !== CURATED_MCP_TRY_IT_SOURCE_ID &&
      capability.sourceId !== ACCOUNT_MCP_TRY_IT_SOURCE_ID)
  )
    return {
      kind: 'unavailable',
      message: `${capability.name} needs setup from its details page.`,
    };
  const curated = capability.sourceId === CURATED_MCP_TRY_IT_SOURCE_ID;
  const matching = connections.filter(
    (connection) =>
      connection.kind === (curated ? 'CURATED' : 'CUSTOM') &&
      connection.serverKey === capability.catalogId,
  );
  if (matching.length > 1)
    return {
      kind: 'unavailable',
      message: `${capability.name} has more than one connection. Remove the extra one in Settings, then retry.`,
    };
  const connection = matching[0];
  if (connection) {
    if (connection.status === 'CONNECTED' && connection.enabled === false)
      return {
        kind: 'unavailable',
        message: `${capability.name} is turned off. Turn it on in Settings, then retry.`,
      };
    return {
      kind: 'ready',
      target: { connection, configId: connection.configId },
      requiresSignIn: connection.authMode !== 'NONE',
      connected: connection.status === 'CONNECTED',
    };
  }
  if (!curated)
    return {
      kind: 'unavailable',
      message: `${capability.name} isn't connected to your account. Add it in Settings, then retry.`,
    };
  return {
    kind: 'ready',
    target: { curatedKey: capability.catalogId },
    requiresSignIn: true,
    connected: false,
  };
}

export function useTryItSetup(input: UseTryItSetupInput): TryItSetup {
  const { target, capability, requestId, accountKey, phase, setPhase, resume } =
    input;
  const { projectId, worktreeId, chatId } = target;
  const client = useCanopyClient();
  const identity =
    requestId !== null && accountKey !== null && capability
      ? `${accountKey}\u0000${projectId}\u0000${worktreeId}\u0000${chatId}\u0000${requestId}\u0000${capability.sourceId}\u0000${capability.catalogId}`
      : null;

  const [connections, setConnections] = useState<Connections | null>(null);
  const connectionsRead = useRef(0);
  const loadConnections = useCallback(async (): Promise<void> => {
    if (identity === null) return;
    const read = ++connectionsRead.current;
    try {
      const list = await window.mcpServers.listAccountConnections();
      if (read === connectionsRead.current)
        setConnections({ status: 'ready', key: identity, list });
    } catch {
      if (read === connectionsRead.current)
        setConnections({ status: 'error', key: identity });
    }
  }, [identity]);
  useEffect(() => {
    if (identity === null) return;
    setConnections({ status: 'loading', key: identity });
    void loadConnections();
    return (): void => {
      connectionsRead.current += 1;
    };
  }, [identity, loadConnections]);

  const signIn = useAccountMcpSignIn(loadConnections, {
    enabled: identity !== null,
  });
  const current = connections?.key === identity ? connections : null;
  const resolved = useMemo((): ResolvedTarget | null => {
    if (!capability || current?.status !== 'ready') return null;
    return resolveTryItSetupTarget(capability, current.list);
  }, [capability, current]);
  const loading =
    identity !== null &&
    (current === null ||
      current.status === 'loading' ||
      (resolved?.kind === 'ready' &&
        !signIn.catalogFailed &&
        signIn.waitsForCatalog(resolved.target)));
  const resolutionError =
    identity === null || !capability
      ? undefined
      : current?.status === 'error' ||
          (resolved?.kind === 'ready' &&
            signIn.catalogFailed &&
            signIn.waitsForCatalog(resolved.target))
        ? `Couldn't load ${capability.name} setup. Try again.`
        : resolved?.kind === 'unavailable'
          ? resolved.message
          : undefined;

  const [failure, setFailure] = useState<string | undefined>(undefined);
  const attemptRef = useRef<{ cancel: () => void } | null>(null);
  const latest = useRef({ signIn, setPhase, capability });
  latest.current = { signIn, setPhase, capability };

  useLayoutEffect(
    () => (): void => {
      const attempt = attemptRef.current;
      attemptRef.current = null;
      setFailure(undefined);
      latest.current.setPhase('idle');
      if (!attempt) return;
      useTryItSetupPaneStore.getState().close(attempt);
      attempt.cancel();
    },
    [identity],
  );

  const cancel = useCallback((): void => {
    const attempt = attemptRef.current;
    if (!attempt) return;
    attemptRef.current = null;
    setPhase('cancelled');
    setFailure(undefined);
    useTryItSetupPaneStore.getState().close(attempt);
    attempt.cancel();
  }, [setPhase]);

  const fail = useCallback(
    (
      attempt: { cancel: () => void },
      message: string | undefined,
      cancelConnection = true,
    ): void => {
      if (attemptRef.current !== attempt) return;
      attemptRef.current = null;
      setPhase('failed');
      setFailure(message);
      useTryItSetupPaneStore.getState().close(attempt);
      if (cancelConnection) attempt.cancel();
    },
    [setPhase],
  );

  const embeddedAllowed =
    client.capabilities.embeddedOAuthBrowser === true &&
    isInAppBrowserAvailable();

  const start = useCallback(
    (route: 'embedded' | 'external'): void => {
      if (
        attemptRef.current ||
        !requestId ||
        !capability ||
        resolved?.kind !== 'ready' ||
        loading
      )
        return;
      const embedded = route === 'embedded' && embeddedAllowed;
      const cancellationKey = accountMcpSignInTargetKey(resolved.target);
      const attempt = {
        cancel: (): void => {
          if (cancellationKey)
            signIn.cancel(cancellationKey, resolved.target.connection?.id);
        },
      };
      if (embedded && !useTryItSetupPaneStore.getState().reserve(attempt)) {
        setPhase('failed');
        setFailure(
          'Another connection is using the login panel. Finish or close it, then retry.',
        );
        return;
      }
      attemptRef.current = attempt;
      setFailure(undefined);
      setPhase('active');
      const owned = (): boolean => attemptRef.current === attempt;
      signIn.connect(resolved.target, {
        pendingKey: cancellationKey,
        ...(embedded ? { browser: 'embedded' as const } : {}),
        onAuthorizing: (embeddedUrl): void => {
          if (!owned() || !embedded) return;
          if (!embeddedUrl) {
            fail(
              attempt,
              "Couldn't open the login panel. Open in default browser to continue.",
            );
            return;
          }
          const opened = useTryItSetupPaneStore.getState().open({
            projectId,
            worktreeId,
            chatId,
            attempt,
            url: embeddedUrl,
            capabilityName: capability.name,
            onClose: cancel,
            onError: (): void =>
              fail(
                attempt,
                "Couldn't open the login panel. Open in default browser to continue.",
              ),
          });
          if (!opened)
            fail(
              attempt,
              'Another chat is authorizing a connection. Finish or cancel it, then retry.',
            );
        },
        onSettled: (outcome): void => {
          if (!owned()) return;
          if (outcome.kind === 'connected') {
            attemptRef.current = null;
            useTryItSetupPaneStore.getState().close(attempt);
            setPhase('idle');
            if (!resume(requestId)) void loadConnections();
            return;
          }
          if (outcome.kind === 'cancelled') {
            attemptRef.current = null;
            useTryItSetupPaneStore.getState().close(attempt);
            setPhase('cancelled');
            return;
          }
          fail(attempt, outcome.message ?? undefined, false);
        },
      });
    },
    [
      requestId,
      capability,
      resolved,
      loading,
      embeddedAllowed,
      setPhase,
      signIn,
      fail,
      cancel,
      resume,
      loadConnections,
      projectId,
      worktreeId,
      chatId,
    ],
  );

  const autoResumed = useRef<string | null>(null);
  const connectedTarget = resolved?.kind === 'ready' && resolved.connected;
  useEffect(() => {
    if (
      !connectedTarget ||
      identity === null ||
      !requestId ||
      phase !== 'idle' ||
      attemptRef.current ||
      autoResumed.current === identity
    )
      return;
    autoResumed.current = identity;
    resume(requestId);
  }, [connectedTarget, identity, requestId, phase, resume]);

  useEffect(() => {
    if (resolutionError !== undefined && phase === 'idle') setPhase('failed');
  }, [resolutionError, phase, setPhase]);

  const retryResolution = useCallback((): void => {
    if (identity === null) return;
    setFailure(undefined);
    setConnections({ status: 'loading', key: identity });
    setPhase('idle');
    if (signIn.catalogFailed) signIn.retryCatalog();
    void loadConnections();
  }, [identity, setPhase, signIn, loadConnections]);

  if (identity === null) return { loading: false, dialogs: signIn.dialogs };
  if (resolutionError !== undefined && phase !== 'active')
    return {
      setup: {
        requiresSignIn: true,
        route: 'external',
        onActivate: retryResolution,
      },
      loading: false,
      errorMessage: resolutionError,
      dialogs: signIn.dialogs,
    };
  const requiresSignIn =
    resolved?.kind === 'ready' ? resolved.requiresSignIn : true;
  return {
    setup: {
      requiresSignIn,
      route: embeddedAllowed ? 'embedded' : 'external',
      onActivate: (): void => start('embedded'),
      ...(embeddedAllowed
        ? { onActivateExternal: (): void => start('external') }
        : {}),
      onCancel: cancel,
    },
    loading,
    ...(failure !== undefined ? { errorMessage: failure } : {}),
    dialogs: signIn.dialogs,
  };
}
