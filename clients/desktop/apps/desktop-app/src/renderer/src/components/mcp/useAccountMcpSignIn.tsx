import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  ACCOUNT_MCP_ENDPOINT_REQUIRED,
  type AccountMcpClientSetup,
} from '@canopy/protocol/mcp-servers';
import type { CuratedMcpServerEntry } from '@canopy/protocol/mcp-catalog';
import {
  AccountMcpConnectionError,
  type AccountMcpConnectionSummary,
} from '@canopy/execution-engine/types/mcp-servers';
import { overlayGeneration } from '@canopy/ui-shared/components';
import { mcpConnectErrorMessage } from '@canopy/ui-shared/lib';
import {
  useAccountMcpActions,
  accountMcpConnectionKey,
  accountMcpConfigurationKey,
  type AccountMcpActions,
  type AccountMcpConnectOptions,
  type AccountMcpConnectOutcome,
} from '@/hooks/useAccountMcpActions';
import { useCuratedMcpServers } from '@/hooks/useCuratedMcpServers';
import {
  AccountMcpCredentialDialog,
  type AccountMcpCredentialKind,
} from './AccountMcpControls';
import {
  accountMcpClientPromptStep,
  accountMcpConnectStep,
  accountMcpCredentialTarget,
  accountMcpEndpointEntry,
  accountMcpUnavailableMessage,
  type AccountMcpConnectStep,
  type AccountMcpCredentialTarget,
} from './accountMcpConnectSteps';

export interface AccountMcpSignInTarget {
  readonly connection?: AccountMcpConnectionSummary;
  readonly curatedKey?: string;
  readonly configId?: string;
}

export function accountMcpSignInTargetKey(
  target: AccountMcpSignInTarget,
): string | undefined {
  if (target.connection) return accountMcpConnectionKey(target.connection);
  return target.curatedKey
    ? accountMcpConfigurationKey(target.curatedKey, target.configId)
    : undefined;
}

export type AccountMcpSignInOutcome = Exclude<
  AccountMcpConnectOutcome,
  { kind: 'recovering' }
>;

export interface AccountMcpSignInFlow {
  readonly pendingKey?: string;
  readonly browser?: 'embedded';
  readonly label?: string;
  readonly expectedAccountId?: string;
  readonly discardOnAbandon?: boolean;
  readonly discardNamedRowOnly?: boolean;
  readonly placementAttemptId?: string;
  readonly onAuthorizing?: (embeddedUrl: string | undefined) => void;
  readonly onSettled?: (outcome: AccountMcpSignInOutcome) => void;
}

interface SignInAttempt {
  readonly key: string | undefined;
  readonly flow: AccountMcpSignInFlow;
  settled: boolean;
}

function settleAttempt(
  attempt: SignInAttempt | undefined,
  outcome: AccountMcpSignInOutcome,
): void {
  if (!attempt || attempt.settled) return;
  attempt.settled = true;
  attempt.flow.onSettled?.(outcome);
}

function attemptOptions(
  attempt: SignInAttempt | undefined,
): AccountMcpConnectOptions {
  if (!attempt) return {};
  return {
    ...(attempt.key ? { pendingKey: attempt.key } : {}),
    ...(attempt.flow.browser ? { browser: attempt.flow.browser } : {}),
    ...(attempt.flow.label ? { label: attempt.flow.label } : {}),
    ...(attempt.flow.expectedAccountId
      ? { expectedAccountId: attempt.flow.expectedAccountId }
      : {}),
    ...(attempt.flow.discardOnAbandon ? { discardOnAbandon: true } : {}),
    ...(attempt.flow.discardNamedRowOnly ? { discardNamedRowOnly: true } : {}),
    ...(attempt.flow.placementAttemptId
      ? { placementAttemptId: attempt.flow.placementAttemptId }
      : {}),
    ...(attempt.flow.onAuthorizing
      ? { onAuthorizing: attempt.flow.onAuthorizing }
      : {}),
    onOutcome: (outcome): void => {
      if (outcome.kind !== 'recovering') settleAttempt(attempt, outcome);
    },
  };
}

export interface AccountMcpSignIn {
  readonly actions: AccountMcpActions;
  readonly pending: ReadonlySet<string>;
  readonly error: string | null;
  readonly errorCode: string | null;
  readonly clearError: () => void;
  readonly setupOpen: boolean;
  readonly waitsForCatalog: (target: AccountMcpSignInTarget) => boolean;
  readonly catalogFailed: boolean;
  readonly retryCatalog: () => void;
  readonly connect: (
    target: AccountMcpSignInTarget,
    flow?: AccountMcpSignInFlow,
  ) => void;
  readonly cancel: (targetKey: string, knownConnectionId?: string) => void;
  readonly stopObserving: () => void;
  readonly dialogs: JSX.Element;
}

interface CredentialPrompt {
  readonly target: AccountMcpCredentialTarget;
  readonly kind: AccountMcpCredentialKind;
  readonly clientSetup?: AccountMcpClientSetup;
  readonly intro?: string;
  readonly entry?: CuratedMcpServerEntry;
  readonly connection?: AccountMcpConnectionSummary;
  readonly attempt?: SignInAttempt;
}

interface CatalogSetup {
  readonly entry: CuratedMcpServerEntry;
  readonly configId: string;
  readonly requiresOAuthClient: boolean;
  readonly clientSetup?: AccountMcpClientSetup;
  readonly endpointUrl?: string;
  readonly attempt?: SignInAttempt;
}

const ACCOUNT_CHANGED = new AccountMcpConnectionError('account-changed')
  .message;

const McpServerDialog = lazy(() =>
  import('@/components/pages/McpServersTab').then((module) => ({
    default: module.McpServerDialog,
  })),
);

export function useAccountMcpSignIn(
  refresh: () => Promise<void>,
  options: { enabled?: boolean } = {},
): AccountMcpSignIn {
  const actions = useAccountMcpActions(refresh);
  const catalog = useCuratedMcpServers({ enabled: options.enabled ?? true });
  const curatedEntries = catalog.entries;
  const catalogReady = !catalog.loading && catalog.error === null;
  const waitsForCatalog = useCallback(
    ({ connection, curatedKey }: AccountMcpSignInTarget): boolean =>
      !catalogReady &&
      (curatedKey !== undefined || connection?.kind === 'CURATED'),
    [catalogReady],
  );
  const [credentialPrompt, setCredentialPrompt] =
    useState<CredentialPrompt | null>(null);
  const [catalogSetup, setCatalogSetup] = useState<CatalogSetup | null>(null);
  const [setupError, setSetupError] = useState<string | null>(null);
  const capturedAccountId = useRef<string | undefined>(undefined);
  const setupRequest = useRef(0);
  const setupOpen = credentialPrompt !== null || catalogSetup !== null;
  const setupOpenRef = useRef(setupOpen);
  setupOpenRef.current = setupOpen;

  const setupAttempt = useRef<SignInAttempt | undefined>(undefined);
  const setupTargetKey = useRef<string | undefined>(undefined);
  const closeSetup = useCallback((): void => {
    setupRequest.current += 1;
    capturedAccountId.current = undefined;
    settleAttempt(setupAttempt.current, { kind: 'cancelled' });
    setupAttempt.current = undefined;
    setupTargetKey.current = undefined;
    setCredentialPrompt(null);
    setCatalogSetup(null);
  }, []);
  const failSetup = (
    attempt: SignInAttempt | undefined,
    message: string,
  ): void => {
    setSetupError(message);
    settleAttempt(attempt, { kind: 'failed', message });
  };

  const withCapturedAccount = (
    open: () => void,
    attempt: SignInAttempt | undefined,
  ): void => {
    const request = ++setupRequest.current;
    if (setupAttempt.current !== attempt)
      settleAttempt(setupAttempt.current, { kind: 'cancelled' });
    setupAttempt.current = attempt;
    setupTargetKey.current = attempt?.key;
    setSetupError(null);
    void (async (): Promise<void> => {
      let accountId: string | undefined;
      try {
        accountId = (await window.api?.loadCanopyCloudAccount?.())?.account?.id;
      } catch {
        accountId = undefined;
      }
      if (request !== setupRequest.current) return;
      if (!accountId) {
        setupAttempt.current = undefined;
        failSetup(attempt, 'Log in to connect account servers.');
        return;
      }
      capturedAccountId.current = accountId;
      open();
    })();
  };

  useEffect(
    (): (() => void) | undefined =>
      window.mcpServers?.onAuthChanged?.((): void => {
        if (!setupOpenRef.current) return;
        const captured = capturedAccountId.current;
        if (captured === undefined) {
          closeSetup();
          return;
        }
        void window.api
          ?.loadCanopyCloudAccount?.()
          .then((state): void => {
            if (setupOpenRef.current && state.account?.id !== captured)
              closeSetup();
          })
          .catch((): void => closeSetup());
      }),
    [closeSetup],
  );

  const promptForOAuthClient = (
    entry: CuratedMcpServerEntry | undefined,
    connection: AccountMcpConnectionSummary | undefined,
    configId: string,
    clientSetup?: AccountMcpClientSetup,
    endpointUrl?: string,
    attempt?: SignInAttempt,
  ): void => {
    const step = accountMcpClientPromptStep({
      ...(entry ? { entry } : {}),
      ...(connection ? { connection } : {}),
      configId,
      ...(clientSetup ? { clientSetup } : {}),
      ...(endpointUrl ? { endpointUrl } : {}),
    });
    const carried = attempt ? { attempt } : {};
    if (step.kind === 'error') failSetup(attempt, step.message);
    else if (step.kind === 'token')
      withCapturedAccount(
        (): void =>
          setCredentialPrompt({
            target: step.target,
            kind: 'bearer',
            intro: step.intro,
            ...(entry ? { entry } : {}),
            ...carried,
          }),
        attempt,
      );
    else if (step.kind === 'setup')
      withCapturedAccount(
        (): void =>
          setCatalogSetup({
            entry: step.entry,
            configId: step.configId,
            requiresOAuthClient: true,
            ...(step.clientSetup ? { clientSetup: step.clientSetup } : {}),
            ...(step.endpointUrl ? { endpointUrl: step.endpointUrl } : {}),
            ...carried,
          }),
        attempt,
      );
    else
      withCapturedAccount(
        (): void =>
          setCredentialPrompt({
            target: accountMcpCredentialTarget(step.connection),
            kind: 'oauth-client',
            connection: step.connection,
            ...(step.clientSetup ? { clientSetup: step.clientSetup } : {}),
            ...(entry ? { entry } : {}),
            ...carried,
          }),
        attempt,
      );
  };

  const openCatalogSetup = (
    entry: CuratedMcpServerEntry,
    configId: string,
    attempt: SignInAttempt | undefined,
  ): void =>
    withCapturedAccount(
      (): void =>
        setCatalogSetup({
          entry,
          configId,
          requiresOAuthClient: false,
          ...(attempt ? { attempt } : {}),
        }),
      attempt,
    );

  const promptForEndpoint = (
    serverKey: string,
    configId: string,
    attempt: SignInAttempt | undefined,
  ): void => {
    const request = ++setupRequest.current;
    const overlays = overlayGeneration(document);
    void accountMcpEndpointEntry(
      serverKey,
      curatedEntries,
      catalog.refresh,
    ).then((entry): void => {
      if (
        request !== setupRequest.current ||
        overlays !== overlayGeneration(document)
      ) {
        settleAttempt(attempt, { kind: 'cancelled' });
        return;
      }
      if (entry) openCatalogSetup(entry, configId, attempt);
      else
        failSetup(
          attempt,
          mcpConnectErrorMessage(ACCOUNT_MCP_ENDPOINT_REQUIRED),
        );
    });
  };

  const start = (
    step: AccountMcpConnectStep<AccountMcpConnectionSummary>,
    entry: CuratedMcpServerEntry | undefined,
    connection: AccountMcpConnectionSummary | undefined,
    attempt: SignInAttempt | undefined,
  ): void => {
    if (step.kind === 'unavailable')
      failSetup(attempt, accountMcpUnavailableMessage(entry));
    else if (step.kind === 'setup')
      openCatalogSetup(step.entry, step.configId, attempt);
    else if (step.kind === 'credential')
      withCapturedAccount(
        (): void =>
          setCredentialPrompt({
            target: accountMcpCredentialTarget(step.connection),
            kind: 'bearer',
            connection: step.connection,
            ...(attempt ? { attempt } : {}),
          }),
        attempt,
      );
    else if (step.kind === 'connect')
      void actions.connect(step.serverKey, step.configId, {
        ...attemptOptions(attempt),
        onOAuthClientRequired: (clientSetup): void =>
          promptForOAuthClient(
            entry,
            connection,
            step.configId,
            clientSetup,
            undefined,
            attempt,
          ),
        onEndpointRequired: (): void =>
          promptForEndpoint(step.serverKey, step.configId, attempt),
      });
  };

  const connect = (
    target: AccountMcpSignInTarget,
    flow?: AccountMcpSignInFlow,
  ): void => {
    const key = flow?.pendingKey ?? accountMcpSignInTargetKey(target);
    const attempt: SignInAttempt = { key, flow: flow ?? {}, settled: false };
    if (waitsForCatalog(target)) {
      settleAttempt(attempt, { kind: 'failed', message: null });
      return;
    }
    setSetupError(null);
    actions.clearError();
    const { connection, curatedKey, configId } = target;
    settleAttempt(setupAttempt.current, { kind: 'cancelled' });
    setupAttempt.current = attempt;
    setupTargetKey.current = key;
    const entry = curatedEntries.find(
      (candidate): boolean =>
        candidate.key === (curatedKey ?? connection?.serverKey),
    );
    start(
      accountMcpConnectStep({
        ...(entry ? { entry } : {}),
        ...(connection ? { connection } : {}),
        ...(curatedKey ? { curatedKey } : {}),
        ...(configId ? { configId } : {}),
      }),
      entry,
      connection,
      attempt,
    );
  };

  const expectedAccount = (
    attempt: SignInAttempt | undefined,
  ): string | undefined => {
    const accountId = capturedAccountId.current;
    setupAttempt.current = undefined;
    closeSetup();
    const expected = attempt?.flow.expectedAccountId;
    if (!accountId || (expected !== undefined && accountId !== expected)) {
      failSetup(attempt, ACCOUNT_CHANGED);
      return undefined;
    }
    return accountId;
  };

  const dialogs = (
    <>
      {credentialPrompt && (
        <AccountMcpCredentialDialog
          key={`${credentialPrompt.kind}:${credentialPrompt.target.id}`}
          kind={credentialPrompt.kind}
          displayName={credentialPrompt.target.displayName}
          {...(credentialPrompt.intro ? { intro: credentialPrompt.intro } : {})}
          {...(credentialPrompt.clientSetup
            ? { clientSetup: credentialPrompt.clientSetup }
            : {})}
          onSubmit={(credential): void => {
            const { target, entry, connection, attempt } = credentialPrompt;
            const expectedAccountId = expectedAccount(attempt);
            if (!expectedAccountId) return;
            void actions.connect(target.serverKey, target.configId, {
              ...credential,
              ...attemptOptions(attempt),
              expectedAccountId,
              onOAuthClientRequired: (clientSetup): void =>
                promptForOAuthClient(
                  entry,
                  connection,
                  target.configId,
                  clientSetup,
                  undefined,
                  attempt,
                ),
            });
          }}
          onClose={closeSetup}
        />
      )}
      {catalogSetup && (
        <Suspense fallback={null}>
          <McpServerDialog
            key={`account:${catalogSetup.entry.key}`}
            serverId={null}
            mode="account"
            initialCurated={catalogSetup.entry}
            curatedEntries={curatedEntries}
            requiresOAuthClient={catalogSetup.requiresOAuthClient}
            {...(catalogSetup.clientSetup
              ? { clientSetup: catalogSetup.clientSetup }
              : {})}
            {...(catalogSetup.endpointUrl
              ? { initialEndpointUrl: catalogSetup.endpointUrl }
              : {})}
            onAccountConnect={(options): void => {
              const { entry, configId, attempt } = catalogSetup;
              const expectedAccountId = expectedAccount(attempt);
              if (!expectedAccountId) return;
              void actions.connect(entry.key, configId, {
                ...options,
                ...attemptOptions(attempt),
                expectedAccountId,
                onOAuthClientRequired: (clientSetup): void =>
                  promptForOAuthClient(
                    entry,
                    undefined,
                    configId,
                    clientSetup,
                    options.endpointUrl,
                    attempt,
                  ),
              });
            }}
            onClose={closeSetup}
            onSaved={refresh}
          />
        </Suspense>
      )}
    </>
  );

  return {
    actions,
    stopObserving: (): void => {
      actions.stopObserving();
      closeSetup();
      setSetupError(null);
    },
    pending: actions.pending,
    error: setupError ?? actions.error,
    errorCode: setupError === null ? actions.errorCode : null,
    clearError: (): void => {
      setSetupError(null);
      actions.clearError();
    },
    setupOpen,
    waitsForCatalog,
    catalogFailed: !catalog.loading && catalog.error !== null,
    retryCatalog: (): void => void catalog.refresh(),
    connect,
    cancel: (targetKey: string, knownConnectionId?: string): void => {
      if (setupTargetKey.current === targetKey) closeSetup();
      void actions.cancel(targetKey, knownConnectionId);
    },
    dialogs,
  };
}
