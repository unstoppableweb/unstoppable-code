import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  resolveProviderChoices,
  type CreditsBalanceState,
  type ProviderChoices,
  type ProviderSourceId,
} from '@canopy/app-state/provider-choice';
import type {
  CreditsCheckFeedbackKind,
  CreditsPromptCondition,
  CreditsPromptOwner,
  CreditsPromptViewer,
} from '@canopy/app-state/billing/credits';
import type { CreditsNoticeProviderChoice } from '@canopy/ui-app/credits';
import {
  ProviderChoiceActionButton,
  ChooseProviderDialog,
  type ProviderChoiceActionContext,
  type ProviderChoicePresentations,
  type ProviderChoiceRowError,
} from '@canopy/ui-app/providers';
import {
  CREDITS_ROW_DESCRIPTION,
  CREDITS_ROW_EMPTY_DESCRIPTION,
  ModelProviderIcon,
  PROVIDER_ROW_DESCRIPTIONS,
  providerSignInFailedMessage,
  providerSwitchFailedMessage,
} from '@canopy/ui-shared/components';
import { BrandLogo } from '@/components/BrandLogo';
import { aiGatewayPresentation } from '@canopy/ui-app/settings/ai-gateway/AiGatewayEntry';
import {
  DesktopAiGatewayDialog,
  useDesktopAiGatewayEntry,
} from '@/components/aiGateway/DesktopAiGatewayEntry';
import { brandText } from '@/lib/brand';
import { openProviderSignIn } from '@/stores/providerSignInStore';
import {
  trackCreditsRecoveryClick,
  type CreditsRecoverySurface,
} from '@/lib/creditsRecoveryTelemetry';
import {
  isDesktopSubscriptionSource,
  type DesktopChoiceModel,
  type DesktopChoiceRow,
  type DesktopProviderChoiceContext,
} from './providerChoiceFacts';

export interface DesktopCreditsChoiceFacts {
  readonly balance: CreditsBalanceState;
  readonly viewer: CreditsPromptViewer;
  readonly owner: CreditsPromptOwner;
  readonly pending: boolean;
  readonly pendingFeedback?: CreditsCheckFeedbackKind | null;
  readonly billingEnabled?: boolean;
}

const SOURCE_NAMES: Readonly<Record<ProviderSourceId, string>> = {
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  copilot: 'Copilot',
  antigravity: 'Antigravity',
  gateway: 'AI gateway',
  ollama: 'Ollama',
  credits: brandText.appName,
};

function sourceName(source: ProviderSourceId, gatewayName?: string): string {
  return source === 'gateway' && gatewayName
    ? gatewayName
    : SOURCE_NAMES[source];
}

function sourceIcon(source: ProviderSourceId): ReactNode {
  if (source === 'credits') return <BrandLogo size={16} aria-hidden />;
  if (source === 'gateway') return undefined;
  return <ModelProviderIcon provider={source} size={16} aria-hidden="true" />;
}

export const DESKTOP_PROVIDER_PRESENTATION: ProviderChoicePresentations = {
  claude: {
    name: SOURCE_NAMES.claude,
    icon: sourceIcon('claude'),
    description: PROVIDER_ROW_DESCRIPTIONS.claude,
  },
  codex: {
    name: SOURCE_NAMES.codex,
    icon: sourceIcon('codex'),
    description: PROVIDER_ROW_DESCRIPTIONS.codex,
  },
  credits: {
    name: SOURCE_NAMES.credits,
    icon: sourceIcon('credits'),
    description: CREDITS_ROW_DESCRIPTION,
  },
};

export interface DesktopProviderChoice {
  readonly choices: ProviderChoices<DesktopChoiceModel>;
  readonly open: boolean;
  readonly openDialog: () => void;
  readonly closeDialog: () => void;
  readonly notePurchaseStart: () => void;
  readonly choose: (row: DesktopChoiceRow) => void;
  readonly connect: (row: DesktopChoiceRow) => void;
  readonly busy: boolean;
  readonly rowError: ProviderChoiceRowError | null;
  readonly condition: CreditsPromptCondition;
  readonly creditsBalance: CreditsBalanceState;
  readonly notice: (testId: string) => CreditsNoticeProviderChoice;
  readonly restoreFocusRef: RefObject<HTMLElement | null>;
  readonly restoreFocusWhen: () => boolean;
  readonly surface: CreditsRecoverySurface;
  readonly context: DesktopProviderChoiceContext;
}

export function useDesktopProviderChoice({
  context,
  condition,
  credits,
  surface = 'chat_banner',
}: {
  readonly context: DesktopProviderChoiceContext | undefined;
  readonly condition: CreditsPromptCondition;
  readonly credits: DesktopCreditsChoiceFacts;
  readonly surface?: CreditsRecoverySurface;
}): DesktopProviderChoice | null {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [rowError, setRowError] = useState<
    | { readonly kind: 'switch'; readonly error: ProviderChoiceRowError }
    | {
        readonly kind: 'sign-in';
        readonly chatKey: DesktopProviderChoiceContext['chatKey'];
        readonly error: ProviderChoiceRowError;
      }
    | null
  >(null);
  const [errorCondition, setErrorCondition] = useState(condition);
  if (errorCondition !== condition) {
    setErrorCondition(condition);
    if (rowError?.kind === 'switch') setRowError(null);
  }
  if (
    rowError?.kind === 'sign-in' &&
    context !== undefined &&
    rowError.chatKey !== context.chatKey
  ) {
    setRowError(null);
  }
  const busyRef = useRef(false);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const purchaseStartedRef = useRef(false);
  useEffect(() => {
    if (credits.pending && purchaseStartedRef.current) {
      purchaseStartedRef.current = false;
      setOpen(false);
    }
  }, [credits.pending]);
  const choices = useMemo(
    () =>
      context === undefined
        ? null
        : resolveProviderChoices<DesktopChoiceModel>({
            current: context.current,
            condition,
            target: {
              kind: 'continue-chat',
              ...(context.currentModel !== undefined
                ? { model: context.currentModel }
                : {}),
            },
            sources: [
              ...context.accountSources,
              {
                source: 'credits',
                balance: credits.balance,
                runsTargetModel: context.credits.runsTargetModel,
                ...(context.credits.defaultModel !== undefined
                  ? { defaultModel: context.credits.defaultModel }
                  : {}),
                ...(credits.balance === 'spendable' &&
                context.credits.useBlockedReason !== undefined
                  ? { blockedReason: context.credits.useBlockedReason }
                  : {}),
                billingEnabled: credits.billingEnabled ?? true,
                viewer: credits.viewer,
                owner: credits.owner,
                purchaseMode: 'handoff',
                pending: credits.pending,
                pendingFeedback: credits.pendingFeedback ?? null,
              },
            ],
          }),
    [
      condition,
      context,
      credits.balance,
      credits.billingEnabled,
      credits.owner,
      credits.pending,
      credits.pendingFeedback,
      credits.viewer,
    ],
  );
  const latest = useRef(choices);
  latest.current = choices;
  const latestContext = useRef(context);
  latestContext.current = context;
  const originChatKeyRef = useRef<string | undefined>(undefined);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
    };
  }, []);
  const signInHandoffRef = useRef(false);
  const stillInOrigin = useCallback(
    (): boolean =>
      mountedRef.current &&
      originChatKeyRef.current !== undefined &&
      latestContext.current?.chatKey === originChatKeyRef.current,
    [],
  );
  const restoreFocusWhen = useCallback(
    (): boolean =>
      !signInHandoffRef.current &&
      stillInOrigin() &&
      restoreFocusRef.current?.isConnected === true,
    [stillInOrigin],
  );

  const choose = useCallback(
    (row: DesktopChoiceRow): void => {
      if (context === undefined || busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      if (!open) {
        originChatKeyRef.current = context.chatKey;
        const active = document.activeElement;
        restoreFocusRef.current = active instanceof HTMLElement ? active : null;
      }
      setOpen(false);
      setRowError(null);
      trackCreditsRecoveryClick({
        surface,
        action: 'provider_use',
        provider: row.source,
      });
      const failed = (): void => {
        setRowError({
          kind: 'switch',
          error: {
            source: row.source,
            message: providerSwitchFailedMessage(
              row.source,
              sourceName(row.source, context.gatewayName),
            ),
          },
        });
        setOpen(true);
      };
      void Promise.resolve()
        .then(() => context.onUse(row))
        .then((moved) => {
          if (!moved) failed();
        }, failed)
        .finally(() => {
          busyRef.current = false;
          setBusy(false);
        });
    },
    [context, open, surface],
  );
  const connect = useCallback(
    (row: DesktopChoiceRow): void => {
      const source = row.source;
      if (context === undefined || !isDesktopSubscriptionSource(source)) {
        return;
      }
      trackCreditsRecoveryClick({
        surface,
        action: 'provider_sign_in',
        provider: source,
      });
      const chatKey = context.chatKey;
      const returnFocus = restoreFocusRef.current;
      const signInFailed = (): void => {
        setRowError({
          kind: 'sign-in',
          chatKey,
          error: {
            source,
            message: providerSignInFailedMessage(sourceName(source)),
          },
        });
      };
      const opened = openProviderSignIn(source, ({ startFailed }) => {
        signInHandoffRef.current = false;
        const sameList =
          stillInOrigin() && originChatKeyRef.current === chatKey;
        if (!sameList) return;
        if (startFailed) {
          signInFailed();
          setOpen(true);
          return;
        }
        if (
          returnFocus === restoreFocusRef.current &&
          returnFocus?.isConnected
        ) {
          returnFocus.focus();
        }
      });
      if (!opened.ok) {
        signInFailed();
        return;
      }
      signInHandoffRef.current = true;
      setRowError(null);
      setOpen(false);
    },
    [context, stillInOrigin, surface],
  );
  const openDialog = useCallback((): void => {
    signInHandoffRef.current = false;
    originChatKeyRef.current = latestContext.current?.chatKey;
    const active = document.activeElement;
    restoreFocusRef.current = active instanceof HTMLElement ? active : null;
    trackCreditsRecoveryClick({ surface, action: 'provider_switch_open' });
    setRowError(null);
    purchaseStartedRef.current = false;
    setOpen(true);
  }, [surface]);
  const closeDialog = useCallback((): void => {
    setOpen(false);
    setRowError(null);
  }, []);
  const notePurchaseStart = useCallback((): void => {
    purchaseStartedRef.current = true;
  }, []);

  if (context === undefined || choices === null) return null;
  return {
    choices,
    open,
    openDialog,
    closeDialog,
    notePurchaseStart,
    choose,
    connect,
    busy,
    rowError: rowError?.error ?? null,
    condition,
    creditsBalance: credits.balance,
    restoreFocusRef,
    restoreFocusWhen,
    surface,
    context,
    notice: (testId: string): CreditsNoticeProviderChoice => ({
      primary: choices.primary,
      providerName:
        choices.primary.kind === 'continue-with'
          ? sourceName(choices.primary.source, context.gatewayName)
          : '',
      onContinue: (): void => {
        const now = latest.current;
        const source =
          now?.primary.kind === 'continue-with' ? now.primary.source : null;
        const row = now?.rows.find((r) => r.source === source);
        if (row !== undefined && row.action === 'use') choose(row);
        else openDialog();
      },
      onSwitchProvider: openDialog,
      busy,
      testId,
    }),
  };
}

export function DesktopProviderChoiceDialog({
  choice,
  renderCreditsAction,
}: {
  readonly choice: DesktopProviderChoice | null;
  readonly renderCreditsAction: (row: DesktopChoiceRow) => ReactNode;
}): JSX.Element | null {
  const gateway = useDesktopAiGatewayEntry();
  const [gatewaySetupOpen, setGatewaySetupOpen] = useState(false);
  if (choice === null) {
    if (gatewaySetupOpen) setGatewaySetupOpen(false);
    return null;
  }
  const openGatewaySetup = (): void => {
    trackCreditsRecoveryClick({
      surface: choice.surface,
      action: 'provider_sign_in',
      provider: 'gateway',
    });
    choice.closeDialog();
    setGatewaySetupOpen(true);
  };
  const gatewayRowReady = [
    ...choice.choices.rows,
    ...(choice.choices.current !== null ? [choice.choices.current] : []),
  ].some((row) => row.source === 'gateway' && row.connection.kind === 'ready');
  const presentation: ProviderChoicePresentations = {
    ...DESKTOP_PROVIDER_PRESENTATION,
    credits: {
      ...DESKTOP_PROVIDER_PRESENTATION.credits,
      name: SOURCE_NAMES.credits,
      description:
        choice.creditsBalance === 'empty'
          ? CREDITS_ROW_EMPTY_DESCRIPTION
          : CREDITS_ROW_DESCRIPTION,
    },
    antigravity: {
      name: SOURCE_NAMES.antigravity,
      icon: sourceIcon('antigravity'),
      description: PROVIDER_ROW_DESCRIPTIONS.antigravity,
    },
    gateway: aiGatewayPresentation(gateway?.summary ?? null, gatewayRowReady),
  };
  const renderAction = (
    row: DesktopChoiceRow,
    { recommended }: ProviderChoiceActionContext,
  ): ReactNode => {
    switch (row.action) {
      case 'use':
        return (
          <ProviderChoiceActionButton
            source={row.source}
            action="use"
            recommended={recommended}
            busy={choice.busy}
            onClick={(): void => choice.choose(row)}
          />
        );
      case 'connect':
        return isDesktopSubscriptionSource(row.source) ? (
          <ProviderChoiceActionButton
            source={row.source}
            action="connect"
            isCurrent={row.isCurrent}
            onClick={(): void => choice.connect(row)}
          />
        ) : null;
      case 'buy':
      case 'sign-in-to-buy':
      case 'check-again':
        return renderCreditsAction(row);
      case 'set-up':
        return row.source === 'gateway' && gateway !== null ? (
          <ProviderChoiceActionButton
            source="gateway"
            action="set-up"
            isCurrent={row.isCurrent}
            onClick={openGatewaySetup}
          />
        ) : null;
      case 'ask-admin':
      case 'none':
        return null;
    }
  };
  return (
    <>
      <ChooseProviderDialog
        open={choice.open}
        onClose={choice.closeDialog}
        choices={choice.choices}
        target={{
          kind: 'continue-chat',
          ...(choice.context.currentModel !== undefined
            ? { model: choice.context.currentModel }
            : {}),
        }}
        condition={choice.condition}
        presentation={presentation}
        renderAction={renderAction}
        formatResetsAt={choice.context.formatResetsAt}
        restoreFocusRef={choice.restoreFocusRef}
        restoreFocusWhen={choice.restoreFocusWhen}
        rowError={choice.rowError}
      />
      {gateway !== null && gatewaySetupOpen && (
        <DesktopAiGatewayDialog
          key={gateway.dialogKey}
          client={gateway.client}
          organizationId={gateway.organizationId}
          onClose={() => {
            setGatewaySetupOpen(false);
            choice.openDialog();
          }}
          onSaved={(config) => {
            gateway.onSaved(config);
            setGatewaySetupOpen(false);
            choice.openDialog();
          }}
          testIdPrefix="provider-choice-gateway"
        />
      )}
    </>
  );
}
