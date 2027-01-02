import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { isOllamaSupportedOnPlatform } from '@canopy/desktop-shared/platform-capabilities';
import type { OllamaState } from '@canopy/desktop-shared/types';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import type {
  HarnessAntigravityRuntimeStatus,
  HarnessCopilotStatus,
  HarnessCursorStatus,
  HarnessOpenCodeStatus,
} from '@canopy/protocol/remote-control/harness-setup';
import { subscribePreferencesUpdated } from '@/lib/preferences-events';
import { useClaudeAuthStatus } from '@/hooks/useClaudeAuthStatus';
import { useCodexAuthStatus } from '@/hooks/useCodexAuthStatus';
import { copilotRefusalOf } from '@/hooks/useCopilotRefusal';
import type { OrgModelGateway } from '@/hooks/useOrgModelGateway';
import {
  antigravitySignInState,
  readAntigravityRuntimeStatus,
  recordAntigravityInstall,
  useAntigravityRuntimeStatus,
  useAntigravityHostSupport,
} from '@/lib/antigravity-settings';
import { useAccountProxyStatus } from '@/stores/accountProxyStore';
import { useModelCatalogStore } from '@/stores/modelCatalogStore';

export interface ProviderConnections {
  readonly claude: boolean | undefined;
  readonly codex: boolean | undefined;
  readonly cursor: ManagedConnection<HarnessCursorStatus> | undefined;
  readonly copilot: ManagedConnection<HarnessCopilotStatus> | undefined;
  readonly opencode: ManagedConnection<HarnessOpenCodeStatus> | undefined;
  readonly antigravity: boolean | undefined;
  readonly antigravityRead:
    | {
        readonly disconnected: boolean;
        readonly runtime: HarnessAntigravityRuntimeStatus | null;
      }
    | undefined;
  readonly ollama: boolean | undefined;
  readonly ollamaState: OllamaState | undefined;
  readonly accountProxy: boolean | undefined;
  readonly pending: boolean;
  readonly unreadRows: number;
  readonly readCopilot: () => void;
}

export interface ManagedConnection<Status = unknown> {
  readonly supported: boolean;
  readonly connected: boolean;
  readonly status?: Status;
}

const UNREAD_MANAGED: ManagedConnection<never> = {
  supported: false,
  connected: false,
};

const REFUSED_MANAGED: ManagedConnection<never> = {
  supported: true,
  connected: false,
};

interface ProbedConnections {
  readonly cursor?: ManagedConnection<HarnessCursorStatus>;
  readonly copilot?: ManagedConnection<HarnessCopilotStatus>;
  readonly opencode?: ManagedConnection<HarnessOpenCodeStatus>;
  readonly antigravityDisconnected?: boolean;
  readonly ollama?: boolean;
  readonly ollamaState?: OllamaState | undefined;
}

let lastProbed: ProbedConnections = {};

interface ManagedStatus {
  readonly supported?: boolean;
  readonly enabled?: boolean;
  readonly installed?: boolean;
}

function managedConnection<Status extends ManagedStatus>(
  status: Status | undefined,
): ManagedConnection<Status> {
  return {
    supported: status?.supported === true,
    connected: Boolean(status?.supported && status.enabled && status.installed),
    ...(status ? { status } : {}),
  };
}

function useLastKnown(value: boolean | undefined): boolean | undefined {
  const last = useRef(value);
  if (value !== undefined) last.current = value;
  return last.current;
}

function ollamaSetUp(state: OllamaState): boolean {
  return (
    state.installation.ready ||
    state.status === 'running-managed' ||
    state.status === 'running-external'
  );
}

function probeAnswers(
  setProbed: Dispatch<SetStateAction<ProbedConnections>>,
  isCurrent: () => boolean,
): {
  readonly answer: (next: ProbedConnections) => void;
  readonly failed: (next: ProbedConnections) => (cause: unknown) => void;
} {
  const answer = (next: ProbedConnections): void => {
    lastProbed = { ...lastProbed, ...next };
    if (isCurrent()) setProbed((previous) => ({ ...previous, ...next }));
  };
  return {
    answer,
    failed:
      (next) =>
      (cause): void => {
        reportClientAppError(cause);
        answer(next);
      },
  };
}

export function useProviderConnections({
  antigravityHostSupported,
}: {
  readonly antigravityHostSupported: boolean | undefined;
}): ProviderConnections {
  const harness = useOptionalCanopyClient()?.harnessSetup;
  const [probed, setProbed] = useState<ProbedConnections>(lastProbed);

  useEffect(() => {
    let current = true;
    const { answer, failed } = probeAnswers(setProbed, () => current);
    let ollamaPublished = 0;
    const read = (): void => {
      void window.api
        .loadPreferences()
        .then((preferences) => {
          answer({
            antigravityDisconnected:
              preferences.googleSubscriptionDisconnected === true,
          });
        })
        .catch(failed({ antigravityDisconnected: false }));
      void Promise.resolve(harness?.cursor.status())
        .then((status) => {
          answer({ cursor: managedConnection(status) });
        })
        .catch(failed({ cursor: UNREAD_MANAGED }));
      void Promise.resolve(harness?.opencode.status())
        .then((status) => {
          answer({ opencode: managedConnection(status) });
        })
        .catch(failed({ opencode: UNREAD_MANAGED }));
      if (isOllamaSupportedOnPlatform()) {
        const publishedWhenAsked = ollamaPublished;
        const superseded = (): boolean =>
          ollamaPublished !== publishedWhenAsked;
        void window.api
          .getOllamaState()
          .then((state) => {
            if (superseded()) return;
            answer({ ollama: ollamaSetUp(state), ollamaState: state });
          })
          .catch((cause: unknown) => {
            reportClientAppError(cause);
            if (superseded()) return;
            answer({ ollama: false, ollamaState: undefined });
          });
      }
    };
    read();
    const off = subscribePreferencesUpdated(read);
    const offOllama = isOllamaSupportedOnPlatform()
      ? window.api.onOllamaStatus((state) => {
          ollamaPublished += 1;
          answer({ ollama: ollamaSetUp(state), ollamaState: state });
        })
      : undefined;
    return (): void => {
      current = false;
      off();
      offOllama?.();
    };
  }, [harness]);

  const [copilotRound, setCopilotRound] = useState(0);
  const readCopilot = useCallback(
    (): void => setCopilotRound((round) => round + 1),
    [],
  );
  useEffect(() => {
    let current = true;
    const { answer } = probeAnswers(setProbed, () => current);
    const read = (): void => {
      void Promise.resolve(harness?.copilot.status())
        .then((status) => {
          answer({ copilot: managedConnection(status) });
        })
        .catch((cause: unknown) => {
          reportClientAppError(cause);
          answer({
            copilot:
              copilotRefusalOf(cause) === undefined
                ? UNREAD_MANAGED
                : REFUSED_MANAGED,
          });
        });
    };
    read();
    const off = subscribePreferencesUpdated(read);
    return (): void => {
      current = false;
      off();
    };
  }, [harness, copilotRound]);

  useEffect(() => {
    if (antigravityHostSupported !== true) return undefined;
    const read = (): void => {
      void readAntigravityRuntimeStatus(harness?.antigravity);
    };
    read();
    const offPreferences = subscribePreferencesUpdated(read);
    const offProgress = harness?.antigravity.onProgress((status) => {
      if (status.phase === 'installed' && status.managed)
        recordAntigravityInstall(status);
    });
    const offExit = window.api.authTerminal.onExit(({ provider }) => {
      if (provider === 'antigravity') read();
    });
    return (): void => {
      offPreferences();
      offProgress?.();
      offExit();
    };
  }, [antigravityHostSupported, harness]);

  const claudeStatus = useClaudeAuthStatus();
  const codexStatus = useCodexAuthStatus();
  const claude = useLastKnown(claudeStatus?.authenticated);
  const codex = useLastKnown(codexStatus?.authenticated);
  const antigravityConnected = useModelCatalogStore(
    (state) => antigravitySignInState(state.snapshot) === 'connected',
  );
  const proxy = useAccountProxyStatus();
  const { cursor, copilot, opencode } = probed;
  const runtimeStatus = useAntigravityRuntimeStatus((state) => state.status);
  const antigravityRuntime =
    antigravityHostSupported === true
      ? runtimeStatus
      : antigravityHostSupported === false
        ? null
        : undefined;
  const antigravitySettled =
    probed.antigravityDisconnected !== undefined &&
    antigravityRuntime !== undefined;
  const antigravityRead = useMemo(
    () =>
      probed.antigravityDisconnected === undefined ||
      antigravityRuntime === undefined
        ? undefined
        : {
            disconnected: probed.antigravityDisconnected,
            runtime: antigravityRuntime,
          },
    [probed.antigravityDisconnected, antigravityRuntime],
  );

  return {
    claude,
    codex,
    cursor,
    copilot,
    opencode,
    antigravity: !antigravitySettled
      ? undefined
      : antigravityConnected && probed.antigravityDisconnected === false,
    antigravityRead,
    ollama: probed.ollama,
    ollamaState: probed.ollamaState,
    accountProxy:
      proxy === null
        ? undefined
        : proxy.available && proxy.state === 'connected',
    pending:
      claude === undefined ||
      codex === undefined ||
      cursor === undefined ||
      copilot === undefined ||
      opencode === undefined ||
      !antigravitySettled ||
      (isOllamaSupportedOnPlatform() && probed.ollama === undefined),
    unreadRows:
      (cursor === undefined ? 2 : 0) +
      (copilot === undefined ? 1 : 0) +
      (opencode === undefined ? 1 : 0),
    readCopilot,
  };
}

const lastGatewayReady = new Map<string, boolean>();

function gatewayKey(gateway: OrgModelGateway): string {
  return `${gateway.organizationId}\n${gateway.gatewayId ?? ''}\n${gateway.baseUrl}`;
}

export function gatewayReadinessId(gateway: OrgModelGateway): string {
  return gateway.gatewayId
    ? `${gateway.organizationId}:${gateway.gatewayId}`
    : gateway.organizationId;
}

export function useGatewayKeyReadiness(
  gateways: readonly OrgModelGateway[],
): Readonly<Record<string, boolean>> {
  const [ready, setReady] = useState<Readonly<Record<string, boolean>>>({});
  const [changes, setChanges] = useState(0);
  useEffect(
    () =>
      window.api.onModelGatewayCredentialChanged?.(() => {
        setChanges((count) => count + 1);
      }),
    [],
  );
  const key = gateways.map(gatewayKey).join('\n\n');
  const gatewaysRef = useRef(gateways);
  gatewaysRef.current = gateways;
  useEffect(() => {
    let current = true;
    for (const gateway of gatewaysRef.current) {
      const answer = (value: boolean): void => {
        lastGatewayReady.set(gatewayKey(gateway), value);
        if (current)
          setReady((previous) => ({
            ...previous,
            [gatewayReadinessId(gateway)]: value,
          }));
      };
      void window.api
        .loadModelGatewayCredential(
          gateway.organizationId,
          gateway.baseUrl,
          gateway.gatewayId,
        )
        .then((stored) => {
          const usable =
            !stored.secureStorageFailure &&
            stored.storageAvailable &&
            Boolean(stored.apiKey) &&
            !stored.lastError &&
            normalizeModelGatewayBaseUrl(stored.baseUrlAtSave) ===
              normalizeModelGatewayBaseUrl(gateway.baseUrl);
          answer(usable);
        })
        .catch((cause: unknown) => {
          reportClientAppError(cause);
          answer(false);
        });
    }
    return (): void => {
      current = false;
    };
  }, [key, changes]);
  const known: Record<string, boolean> = {};
  for (const gateway of gateways) {
    const last = lastGatewayReady.get(gatewayKey(gateway));
    if (last !== undefined) known[gatewayReadinessId(gateway)] = last;
  }
  return { ...known, ...ready };
}

export interface OfferedProviders {
  readonly cursor: boolean;
  readonly copilot: boolean;
  readonly opencode: boolean;
  readonly antigravity: boolean;
  readonly ollama: boolean;
  readonly accountProxy: boolean;
}

export function useOfferedProviders(): {
  readonly connections: ProviderConnections;
  readonly offered: OfferedProviders;
} {
  const antigravityHostSupport = useAntigravityHostSupport(true);
  const connections = useProviderConnections({
    antigravityHostSupported: antigravityHostSupport,
  });
  return {
    connections,
    offered: {
      cursor: connections.cursor?.supported === true,
      copilot:
        connections.copilot !== undefined &&
        (connections.copilot.supported || window.platform === 'linux'),
      opencode: connections.opencode?.supported === true,
      antigravity: antigravityHostSupport === true,
      ollama: isOllamaSupportedOnPlatform(),
      accountProxy: true,
    },
  };
}
