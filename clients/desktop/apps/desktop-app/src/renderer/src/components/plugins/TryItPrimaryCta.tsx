import { raiseActionFailure } from '@/stores/actionFailureStore';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  resolveDetailPrimaryCta,
  type TryItCapability,
} from '@canopy/protocol/try-it';
import {
  DetailPrimaryCta,
  type DetailPrimaryCtaState,
} from '@canopy/ui-shared/components';
import { useTryItAccount } from '@/hooks/useCanopyCloudConnected';
import { useClaudeAuthStatus } from '@/hooks/useClaudeAuthStatus';
import { useCodexAuthStatus } from '@/hooks/useCodexAuthStatus';
import { useCursorChatAvailable } from '@/hooks/useCursorChatAvailable';
import {
  startTryItChat,
  TryItStageCancelledError,
  type TryItChatRequest,
} from '@/lib/tryItChat';
import { tryItStagedMessage } from '@/lib/tryItStage';
import {
  resolveTryItRuntime,
  type TryItHarnessSupport,
  type TryItRuntime,
} from '@/lib/tryItRuntime';
import { useChatStore } from '@/stores/chatStore';
import { useGitHubStore } from '@/stores/githubStore';

export const TRY_IT_START_ERROR = "Couldn't open the chat. Try again.";

export interface TryItPrimaryCtaProps {
  capability: TryItCapability;
  prompt: string;
  installation: 'loading' | 'pending' | 'installed' | 'not-installed';
  runtimeSelections?: TryItChatRequest['runtimeSelections'];
  harnessSupport?: TryItHarnessSupport;
  onInstall: () => void;
  installLabel?: string;
  installBusyLabel?: string;
  installBusy?: boolean;
  installDisabled?: boolean;
  guestInstallAction?: ReactNode;
}

const DEFAULT_RUNTIME: TryItRuntime = { status: 'default' };

export interface TryItLaunchController {
  readonly state: DetailPrimaryCtaState;
  readonly launching: boolean;
  readonly onTry: () => void;
  readonly primary: JSX.Element;
}

interface TryItLaunchProps extends TryItPrimaryCtaProps {
  children: (controller: TryItLaunchController) => ReactNode;
}

export function TryItLaunch(props: TryItLaunchProps): JSX.Element {
  return props.harnessSupport ? (
    <HarnessAwareTryItLaunch {...props} harnessSupport={props.harnessSupport} />
  ) : (
    <TryItLaunchView {...props} runtime={DEFAULT_RUNTIME} />
  );
}

export function TryItPrimaryCta(props: TryItPrimaryCtaProps): JSX.Element {
  return <TryItLaunch {...props}>{(launch) => launch.primary}</TryItLaunch>;
}

function HarnessAwareTryItLaunch(
  props: TryItLaunchProps & { harnessSupport: TryItHarnessSupport },
): JSX.Element {
  const claude = useClaudeAuthStatus();
  const codex = useCodexAuthStatus();
  const cursor = useCursorChatAvailable(true);
  const modelDefaults = useChatStore((state) => state.modelDefaults);
  useEffect(() => {
    void useChatStore.getState().ensureModelDefaultsLoaded();
  }, []);
  const runtime = resolveTryItRuntime({
    support: props.harnessSupport,
    defaults: modelDefaults,
    signedIn: {
      claude: claude ? claude.authenticated : null,
      codex: codex ? codex.authenticated : null,
      cursor,
    },
  });
  return <TryItLaunchView {...props} runtime={runtime} />;
}

function TryItLaunchView({
  children,
  capability,
  prompt,
  installation,
  runtimeSelections,
  harnessSupport,
  runtime,
  onInstall,
  installLabel,
  installBusyLabel,
  installBusy = false,
  installDisabled = false,
  guestInstallAction,
}: TryItLaunchProps & { runtime: TryItRuntime }): JSX.Element {
  const account = useTryItAccount();
  const [launching, setLaunching] = useState(false);
  const launchingRef = useRef(false);
  const state = resolveDetailPrimaryCta({
    account: account.status,
    installation,
    runtime:
      runtime.status === 'loading' || runtime.status === 'setup-required'
        ? runtime.status
        : 'ready',
  });
  const accountId = account.accountId;
  const model = runtime.status === 'model' ? runtime.selection : undefined;
  const accountRef = useRef(accountId);
  useEffect(() => {
    accountRef.current = accountId;
  }, [accountId]);

  const onTry = useCallback(async (): Promise<void> => {
    if (accountId === null || launchingRef.current) return;
    launchingRef.current = true;
    setLaunching(true);
    await startTryItChat({
      accountId,
      capability,
      prompt,
      runtimeSelections,
      ...(model ? { model } : {}),
      ...(harnessSupport ? { harnessSupport } : {}),
      isCurrent: () => accountRef.current === accountId,
    })
      .then((result): void => {
        if (result === 'joined') return;
        useGitHubStore
          .getState()
          .addToast(tryItStagedMessage(capability.name), 'success', undefined, {
            forceInApp: true,
            suppressOsNotification: true,
          });
      })
      .catch((error: unknown): void => {
        if (error instanceof TryItStageCancelledError) return;
        raiseActionFailure('page:customize', {
          source: 'try-it-start',
          message: TRY_IT_START_ERROR,
          caught: error,
          retry: onTry,
        });
      })
      .finally((): void => {
        launchingRef.current = false;
        setLaunching(false);
      });
  }, [accountId, capability, prompt, runtimeSelections, model, harnessSupport]);

  const cta = (
    <DetailPrimaryCta
      state={state}
      disabled={state === 'install' && installDisabled}
      subjectName={capability.name}
      onTry={onTry}
      onInstall={onInstall}
      busy={state === 'install' ? installBusy : launching}
      installLabel={installLabel}
      installBusyLabel={installBusyLabel}
    />
  );
  const primary =
    account.status === 'guest' &&
    installation === 'not-installed' &&
    state !== 'install' &&
    guestInstallAction ? (
      <span className="inline-flex items-center gap-2">
        {guestInstallAction}
        {cta}
      </span>
    ) : (
      cta
    );
  return <>{children({ state, launching, onTry, primary })}</>;
}
