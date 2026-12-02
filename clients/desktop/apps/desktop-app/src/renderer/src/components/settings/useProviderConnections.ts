import {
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
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type {
  HarnessAntigravityRuntimeStatus,
  HarnessCopilotStatus,
  HarnessCursorStatus,
  HarnessOpenCodeStatus,
} from '@canopy/protocol/remote-control/harness-setup';
import { subscribePreferencesUpdated } from '@/lib/preferences-events';
import { useClaudeAuthStatus } from '@/hooks/useClaudeAuthStatus';
import { useCodexAuthStatus } from '@/hooks/useCodexAuthStatus';
import type { OrgModelGateway } from '@/hooks/useOrgModelGateway';
import {
  antigravitySignInState,
  readAntigravityRuntimeStatus,
  recordAntigravityInstall,
  useAntigravityRuntimeStatus,
  useAntigravityHostSupport,
} from '@/lib/antigravity-settings';
import {
  useAccountProxyPageAvailable,
  useAccountProxyStatus,
} from '@/stores/accountProxyStore';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useModelCatalogStore } from '@/stores/modelCatalogStore';

/**
 * Whether each provider on Settings, Providers is connected, for the page's
 * two lists. `undefined` means not read yet: the page leaves that row out
 * until it knows which list it belongs in, so no row starts in one list and
 * jumps to the other.
 */
export interface ProviderConnections {
  readonly claude: boolean | undefined;
  readonly codex: boolean | undefined;
  /** `supported` is whether this computer can run the provider at all. */
  readonly cursor: ManagedConnection<HarnessCursorStatus> | undefined;
  readonly copilot: ManagedConnection<HarnessCopilotStatus> | undefined;
  readonly opencode: ManagedConnection<HarnessOpenCodeStatus> | undefined;
  readonly antigravity: boolean | undefined;
  /**
   * What the page read about Antigravity, for its row to start on: whether
   * the person withdrew this app's access, and the CLI's status when that
   * read answered. `undefined` until the setting has been read.
   */
  readonly antigravityRead:
    | {
        readonly disconnected: boolean;
        /** `null` when the read failed or the computer can't run the CLI. */
        readonly runtime: HarnessAntigravityRuntimeStatus | null;
      }
    | undefined;
  readonly ollama: boolean | undefined;
  /**
   * Ollama's status as the page read it, and as Ollama has published it
   * since, for its install row to start on. `undefined` until the read
   * answers, and when it failed.
   */
  readonly ollamaState: OllamaState | undefined;
  readonly accountProxy: boolean | undefined;
  /**
   * A read this hook runs is still unanswered, for a provider this computer
   * may show. The page holds its lists until this clears, so the rows land
   * together instead of one read at a time.
   */
  readonly pending: boolean;
  /**
   * How many rows the unanswered reads may still add, so the skeleton that
   * stands in for the lists has about their number of rows from its first
   * frame.
   */
  readonly unreadRows: number;
}

/** A provider this app installs and connects itself. */
export interface ManagedConnection<Status = unknown> {
  readonly supported: boolean;
  readonly connected: boolean;
  /**
   * The status the page read, for the provider's row to start on. Missing
   * when the read failed.
   */
  readonly status?: Status;
}

const UNREAD_MANAGED: ManagedConnection<never> = {
  supported: false,
  connected: false,
};

/** What the reads this hook runs itself have answered so far. */
interface ProbedConnections {
  readonly cursor?: ManagedConnection<HarnessCursorStatus>;
  readonly copilot?: ManagedConnection<HarnessCopilotStatus>;
  readonly opencode?: ManagedConnection<HarnessOpenCodeStatus>;
  readonly antigravityDisconnected?: boolean;
  readonly ollama?: boolean;
  /** `undefined` again once a status read has failed. */
  readonly ollamaState?: OllamaState | undefined;
}

/**
 * The last answers, kept while the app runs. The page opens on them and
 * reads again, so only the first visit waits for the reads; a later visit
 * shows its rows at once and moves a row only if its connection changed
 * meanwhile (Daniil, 2026-11-26).
 */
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

/** A sign-in status that keeps its last answer while it is checked again. */
function useLastKnown(value: boolean | undefined): boolean | undefined {
  const last = useRef(value);
  if (value !== undefined) last.current = value;
  return last.current;
}

/**
 * Whether Ollama is set up on this computer: a usable install, or a server
 * that answers on the configured port.
 */
function ollamaSetUp(state: OllamaState): boolean {
  return (
    state.installation.ready ||
    state.status === 'running-managed' ||
    state.status === 'running-external'
  );
}

/**
 * How a read reports its answer: kept for the app's lifetime (`lastProbed`)
 * and shown while the effect that asked is still the current one.
 */
function probeAnswers(
  setProbed: Dispatch<SetStateAction<ProbedConnections>>,
  isCurrent: () => boolean,
): {
  readonly answer: (next: ProbedConnections) => void;
  /** A read that failed is reported, then answered with `next`. */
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

/**
 * Reads which providers are connected when the page opens, and again when a
 * provider row reports that its connection changed (the local preferences
 * broadcast a row sends once its connect or disconnect has finished). It
 * does not follow the computer's own preference changes, which can arrive
 * while a row is still setting a provider up: moving the row to the other
 * list then would unmount it and cancel that setup.
 *
 * Each provider is read on its own, through the client its row reads
 * through, so the row can start on the answer. A failed read counts as not
 * connected.
 */
export function useProviderConnections({
  antigravityHostSupported,
}: {
  /**
   * Whether this computer runs the Antigravity CLI, from the page's own
   * check (one read per window); `undefined` until it answers or while
   * Antigravity is off. Its status is read only once this is `true`.
   */
  readonly antigravityHostSupported: boolean | undefined;
}): ProviderConnections {
  const cursorEnabled = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopCursorHarness.key),
  );
  const copilotEnabled = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopCopilotHarness.key),
  );
  const opencodeEnabled = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopOpenCodeHarness.key),
  );
  const antigravityEnabled = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopAntigravityHarness.key),
  );
  const harness = useOptionalCanopyClient()?.harnessSetup;
  const [probed, setProbed] = useState<ProbedConnections>(lastProbed);

  useEffect(() => {
    let current = true;
    const { answer, failed } = probeAnswers(setProbed, () => current);
    // Statuses Ollama has published to this effect. A read that was asked
    // before one of them answers with older news, so its answer is dropped.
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
      if (cursorEnabled)
        void Promise.resolve(harness?.cursor.status())
          .then((status) => {
            answer({ cursor: managedConnection(status) });
          })
          .catch(failed({ cursor: UNREAD_MANAGED }));
      if (copilotEnabled)
        void Promise.resolve(harness?.copilot.status())
          .then((status) => {
            answer({ copilot: managedConnection(status) });
          })
          .catch(failed({ copilot: UNREAD_MANAGED }));
      if (opencodeEnabled)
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
            // Not connected, and nothing known about its install: the row
            // must not act on the status an earlier read left behind.
            answer({ ollama: false, ollamaState: undefined });
          });
      }
    };
    read();
    const off = subscribePreferencesUpdated(read);
    // Choosing or detecting an install in Ollama's own dialog saves no
    // preference, so the row follows Ollama's status as it is published.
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
  }, [cursorEnabled, copilotEnabled, opencodeEnabled, harness]);

  // Antigravity's CLI is read on its own: the page's host check answers a
  // moment after the page opens, and that answer must not send the other
  // providers' reads a second time.
  useEffect(() => {
    // Only on a computer that can run the CLI, by the page's own host
    // check: an unsupported computer is never asked for its status.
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
    // Sign-in can install the managed CLI even if authentication later fails.
    const offExit = window.api.authTerminal.onExit(({ provider }) => {
      if (provider === 'antigravity') read();
    });
    return (): void => {
      offPreferences();
      offProgress?.();
      offExit();
    };
  }, [antigravityHostSupported, harness]);

  // Claude's and Codex's rows follow their sign-in status as it is. The page
  // holds their dialogs, so a row changing lists closes nothing.
  const claudeStatus = useClaudeAuthStatus();
  const codexStatus = useCodexAuthStatus();
  const claude = useLastKnown(claudeStatus?.authenticated);
  const codex = useLastKnown(codexStatus?.authenticated);
  const antigravityConnected = useModelCatalogStore(
    (state) => antigravitySignInState(state.snapshot) === 'connected',
  );
  const proxy = useAccountProxyStatus();
  // A flag that is off reads nothing, and an answer kept from while it was
  // on must not bring its row back.
  const cursor = cursorEnabled ? probed.cursor : undefined;
  const copilot = copilotEnabled ? probed.copilot : undefined;
  const opencode = opencodeEnabled ? probed.opencode : undefined;
  // Settled as "no CLI" once the computer is known not to run it.
  const runtimeStatus = useAntigravityRuntimeStatus((state) => state.status);
  const antigravityRuntime =
    antigravityHostSupported === true
      ? runtimeStatus
      : antigravityHostSupported === false || !antigravityEnabled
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
      (cursorEnabled && cursor === undefined) ||
      (copilotEnabled && copilot === undefined) ||
      (opencodeEnabled && opencode === undefined) ||
      !antigravitySettled ||
      (isOllamaSupportedOnPlatform() && probed.ollama === undefined),
    unreadRows:
      // Cursor brings Grok's row with it.
      (cursorEnabled && cursor === undefined ? 2 : 0) +
      (copilotEnabled && copilot === undefined ? 1 : 0) +
      (opencodeEnabled && opencode === undefined ? 1 : 0),
  };
}

/** A gateway's key, by the gateway it was read for. */
const lastGatewayReady = new Map<string, boolean>();

function gatewayKey(gateway: OrgModelGateway): string {
  return `${gateway.organizationId}\n${gateway.baseUrl}`;
}

/**
 * Whether this computer holds a working key for each AI gateway, by
 * organization id; a gateway is missing from the record until its key has
 * been read. Reads again when a gateway's key changes.
 */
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
  // The list is a new array each render; its ids and addresses are what the
  // read depends on.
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
            [gateway.organizationId]: value,
          }));
      };
      void window.api
        .loadModelGatewayCredential(gateway.organizationId, gateway.baseUrl)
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
  // A gateway read on an earlier visit shows on its last answer while it is
  // read again, as the providers do.
  const known: Record<string, boolean> = {};
  for (const gateway of gateways) {
    const last = lastGatewayReady.get(gatewayKey(gateway));
    if (last !== undefined) known[gateway.organizationId] = last;
  }
  return { ...known, ...ready };
}

/** The providers Settings, Providers lists besides Claude and Codex. */
export interface OfferedProviders {
  readonly cursor: boolean;
  readonly copilot: boolean;
  readonly opencode: boolean;
  readonly antigravity: boolean;
  readonly ollama: boolean;
  readonly accountProxy: boolean;
}

/**
 * Which providers this computer can run, with their connections: the one
 * answer the Providers page builds its rows from and Settings search offers
 * them by. A provider behind a flag that is off, on a platform that cannot
 * run it, or whose support has not been read yet is not offered.
 */
export function useOfferedProviders(): {
  readonly connections: ProviderConnections;
  readonly offered: OfferedProviders;
} {
  const antigravityEnabled = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopAntigravityHarness.key),
  );
  const antigravityHostSupport = useAntigravityHostSupport(antigravityEnabled);
  const connections = useProviderConnections({
    antigravityHostSupported: antigravityHostSupport,
  });
  const accountProxyFlagEnabled = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopAccountProxy.key),
  );
  const accountProxyPageAvailable = useAccountProxyPageAvailable();
  return {
    connections,
    offered: {
      // `undefined` covers both a flag that is off and a read not answered
      // yet.
      cursor: connections.cursor?.supported === true,
      copilot:
        connections.copilot !== undefined &&
        (connections.copilot.supported || window.platform === 'linux'),
      opencode: connections.opencode?.supported === true,
      antigravity: antigravityEnabled && antigravityHostSupport === true,
      ollama: isOllamaSupportedOnPlatform(),
      // Nothing until the account proxy's flag is on and its page is
      // available.
      accountProxy: accountProxyFlagEnabled && accountProxyPageAvailable,
    },
  };
}
