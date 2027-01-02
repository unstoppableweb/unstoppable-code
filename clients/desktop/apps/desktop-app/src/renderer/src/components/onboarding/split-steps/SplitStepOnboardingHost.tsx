import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  ShimmerCopies,
  SplitStepOnboardingDialog,
  TextLink,
  type OnboardingDirection,
  type OnboardingGateView,
} from '@canopy/ui-shared/components';
import {
  AI_GATEWAY_MODELS,
  type PreferencesSavePatch,
} from '@canopy/desktop-shared/types';
import { listPersonalGatewayDefaultModels } from '@canopy/desktop-shared/lib/org-model-gateway';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { BrandLogo } from '@/components/BrandLogo';
import type {
  WindowsGitGateState,
  WindowsGitRequirement,
} from '@/hooks/useWindowsGitRequirement';
import { useFirstRunEligibility } from '@/hooks/useFirstRunEligibility';
import { brand } from '@/lib/brand';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { useSharedBotsRefresh } from '@canopy/app-state/bots';
import {
  useLabsExperimentEnabled,
  useLabsExperimentsStore,
} from '@/stores/labsExperimentsStore';
import { useModelCatalogStore } from '@/stores/modelCatalogStore';
import {
  ONBOARDING_STEPS,
  onboardingSteps,
  useOnboardingSteps,
  type OnboardingAccountFailure,
  type OnboardingAccountNext,
  type OnboardingAccountWait,
  type OnboardingDataChoicesState,
  type OnboardingStepId,
} from './useOnboardingSteps';
import {
  useOnboardingActiveStore,
  useOnboardingReport,
} from './onboardingActive';
import {
  endOnboardingReplay,
  onboardingReplayAvailable,
  useOnboardingReplayStore,
} from './onboardingReplay';
import { OnboardingDebugger } from './OnboardingDebugger';
import { finishOnboarding } from './onboardingImports';
import { useOnboardingProjects } from './useOnboardingProjects';
import { OnboardingAccountProbe } from './OnboardingAccountProbe';
import { useOnboardingGatewayDraftStore } from './onboardingGatewayDraft';
import {
  useOnboardingBotIdentity,
  type OnboardingBotAvailability,
} from './useOnboardingBotIdentity';
import { useOnboardingFirstJob } from './useOnboardingFirstJob';
import { handOffFirstJob } from './firstJobHandoff';
import type { ConsentDataChoicesSeed } from '../useConsentDataChoices';

const CTA_LABELS = ['Install', 'Skip', 'Next', 'Done', 'Start'] as const;

function gateView(
  git: WindowsGitRequirement,
  state: WindowsGitGateState,
  link: (label: string, run: () => void) => ReactNode,
  checked: AlreadyHaveGit,
): OnboardingGateView | null {
  switch (state.kind) {
    case 'service-unavailable':
    case 'not-required':
    case 'detected':
      return null;
    case 'checking':
      return {
        mark: 'busy',
        stateKey: 'checking',
        title: 'Looking for Git',
        description: 'This takes a few seconds.',
        primary: { label: 'Install', disabled: true, run: noop },
        footer: <span className="text-s fg-tertiary">Checking…</span>,
      };
    case 'installing':
      return {
        mark: 'busy',
        stateKey: 'installing',
        title: 'Installing Git',
        description:
          'Follow the steps in Apple’s window. This moves on by itself when Git is ready.',
        footer: link('Cancel', git.cancelInstall),
      };
    case 'required':
      return {
        mark: 'idle',
        stateKey: 'missing',
        title: 'Install Git',
        description: `${brand.displayName} needs Git to work with your projects. Apple installs it for free in a few minutes.`,
        primary: {
          label: 'Install',
          disabled: checked.checking,
          run: (): void => void git.autoInstall(),
        },
        ...alreadyHaveGit(link, git, checked),
      };
    case 'error':
      return {
        mark: 'problem',
        stateKey: 'error',
        title: 'Couldn’t set up Git',
        description: state.message,
        primary: {
          label: 'Install',
          disabled: checked.checking,
          run: (): void => void git.autoInstall(),
        },
        ...alreadyHaveGit(link, git, checked),
      };
  }
}

interface AlreadyHaveGit {
  readonly checkedEmpty: boolean;
  readonly checking: boolean;
  readonly check: () => void;
}

function CheckingGit(): JSX.Element {
  return (
    <span role="status" className="canopy-text-shimmer-strong text-s">
      Checking…
      <ShimmerCopies>Checking…</ShimmerCopies>
    </span>
  );
}

function alreadyHaveGit(
  link: (label: string, run: () => void) => ReactNode,
  git: WindowsGitRequirement,
  { checkedEmpty, checking, check }: AlreadyHaveGit,
): Pick<OnboardingGateView, 'footer' | 'footerKey'> {
  if (checking) return { footerKey: 'checking', footer: <CheckingGit /> };
  return checkedEmpty
    ? {
        footerKey: 'not-found',
        footer: (
          <span className="inline-flex items-baseline gap-2 text-s fg-secondary">
            <span>Couldn’t find Git.</span>
            {link('Browse', (): void => void git.browse())}
          </span>
        ),
      }
    : {
        footerKey: 'check',
        footer: (
          <span className="inline-flex items-baseline gap-2 text-s fg-secondary">
            <span>Already have Git?</span>
            {link('Check again', check)}
          </span>
        ),
      };
}

function noop(): void {}

const ACCOUNT_NEXT_WAIT_MS = 20_000;

const LOCAL_LABS_SCOPE = 'local';

type AccountNextState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'waiting';
      readonly id: number;
      readonly gatewaySaved: boolean;
      readonly scope: string | null;
    }
  | {
      readonly kind: 'failed';
      readonly gatewaySaved: boolean;
      readonly scope: string | null;
      readonly reason: OnboardingAccountFailure;
    };

function sameGatewayAccount(from: string | null, to: string | null): boolean {
  return (
    from === null || from === LOCAL_LABS_SCOPE || to === null || to === from
  );
}

function accountNextVerdict({
  availability,
  settled,
  connected,
  gatewayExpected,
}: {
  readonly availability: OnboardingBotAvailability;
  readonly settled: boolean;
  readonly connected: boolean;
  readonly gatewayExpected: boolean;
}): 'bot' | 'projects' | 'pending' {
  if (availability === 'off') return 'projects';
  if (!connected) return gatewayExpected ? 'pending' : 'projects';
  return availability === 'editable' && settled ? 'bot' : 'pending';
}

const CHECK_HOLD_MS = 800;

function held(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

export function SplitStepOnboardingHost({
  git,
  acceptTerms,
  preferences,
}: {
  readonly git: WindowsGitRequirement | null;
  readonly acceptTerms: ((patch: PreferencesSavePatch) => Promise<void>) | null;
  readonly preferences: ConsentDataChoicesSeed | null;
}): JSX.Element | null {
  const titleId = useId();
  const [dataChoices, setDataChoices] = useState<{
    readonly state: OnboardingDataChoicesState;
    readonly seed: ConsentDataChoicesSeed | null;
  }>({ state: 'loading', seed: null });
  const startupPreferences = useRef(preferences);
  startupPreferences.current = preferences;
  useEffect(() => {
    let cancelled = false;
    window.api.loadPreferences().then(
      (prefs): void => {
        if (!cancelled) setDataChoices({ state: 'ready', seed: prefs });
      },
      (error: unknown): void => {
        reportClientAppError(error);
        if (cancelled) return;
        const fallback = startupPreferences.current;
        setDataChoices(
          fallback === null
            ? { state: 'unknown', seed: null }
            : { state: 'ready', seed: fallback },
        );
      },
    );
    return (): void => {
      cancelled = true;
    };
  }, []);
  const [eligible, dismissEligible, eligibility] = useFirstRunEligibility();
  const [termsOwed, setTermsOwed] = useState(acceptTerms !== null);
  const replaying = useOnboardingReplayStore((state) => state.replaying);
  const firstRun = eligible || termsOwed || replaying;
  const dismissFirstRun = (): void => {
    setTermsOwed(false);
    dismissEligible();
    endOnboardingReplay();
  };
  const [direction, setDirection] = useState<OnboardingDirection>('none');
  const [step, setStep] = useState<OnboardingStepId>(() => {
    const { replaying: replay, startStep } =
      useOnboardingReplayStore.getState();
    return replay &&
      acceptTerms === null &&
      ONBOARDING_STEPS.includes(startStep)
      ? startStep
      : 'welcome';
  });
  useEffect(() => {
    if (git?.state.kind === 'detected') git.dismiss();
  }, [git]);
  const link = (label: string, run: () => void): ReactNode => (
    <span className="text-s">
      <TextLink
        variant="inline"
        href="#git"
        onClick={(event): void => {
          event.preventDefault();
          run();
        }}
      >
        {label}
      </TextLink>
    </span>
  );
  const [checkedEmpty, setCheckedEmpty] = useState(false);
  const [checkedFrom, setCheckedFrom] = useState<WindowsGitGateState | null>(
    null,
  );
  const checking =
    checkedFrom !== null &&
    (git?.state.kind === 'checking' || git?.state.kind === 'required');
  const gate = git
    ? gateView(git, checking ? checkedFrom : git.state, link, {
        checkedEmpty,
        checking,
        check: (): void => {
          setCheckedFrom(git.state);
          void Promise.all([git.recheck(), held(CHECK_HOLD_MS)]).then(() => {
            setCheckedFrom(null);
            setCheckedEmpty(true);
          });
        },
      })
    : null;
  const go = (next: OnboardingStepId, way: OnboardingDirection): void => {
    setDirection(way);
    setStep(next);
  };
  const projects = useOnboardingProjects(
    firstRun && acceptTerms === null && gate === null,
    firstRun && step === 'projects',
  );
  const bot = useOnboardingBotIdentity();
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const [accountConnected, setAccountConnected] = useState(false);
  const gatewayKeyHeld = useModelCatalogStore(
    (state) =>
      listPersonalGatewayDefaultModels(state.gatewayIndex, AI_GATEWAY_MODELS)
        .length > 0,
  );
  const gatewayCantList = useModelCatalogStore((state) => {
    const index = state.gatewayIndex;
    if (index.personalUnavailable) return true;
    const gateway = index.personalOrganizationId
      ? index.byOrganization.get(index.personalOrganizationId)
      : undefined;
    return gateway !== undefined && (gateway.unavailable || gateway.enforced);
  });
  const gatewayConfigured = useOnboardingGatewayDraftStore(
    (state) => state.configured,
  );
  const labsScope = useLabsExperimentsStore((state) =>
    state.snapshot?.ready === true ? state.snapshot.scope : null,
  );
  const refreshBots = useSharedBotsRefresh();
  const [botSteps, setBotSteps] = useState(() => {
    const { replaying: replay, startStep } =
      useOnboardingReplayStore.getState();
    return replay && startStep === 'job';
  });
  const connected = accountConnected || gatewayKeyHeld;
  const botStepsNow = botsEnabled && bot.editable && connected;
  const steps = onboardingSteps(step === 'agents' ? botStepsNow : botSteps);
  const [accountNext, setAccountNext] = useState<AccountNextState>({
    kind: 'idle',
  });
  const waitingFor: OnboardingAccountWait = connected ? 'bot' : 'gateway';
  const latestFacts = {
    step,
    labsScope,
    waitingFor,
    availability: bot.availability,
    refreshBots,
    accountNext,
    submitBot: bot.submit,
  };
  const latest = useRef(latestFacts);
  latest.current = latestFacts;
  const nextWaitId = useRef(0);
  const namedFor = useRef<number | null>(null);
  const verdict =
    accountNext.kind === 'waiting'
      ? accountNextVerdict({
          availability: bot.availability,
          settled: bot.settled,
          connected,
          gatewayExpected:
            accountNext.gatewaySaved || (gatewayConfigured && !gatewayCantList),
        })
      : null;
  const commitBotSteps = (decided: boolean): void => {
    setBotSteps(decided);
    const list = onboardingSteps(decided);
    const next = list[list.indexOf('agents') + 1];
    if (next) go(next, 'forward');
  };
  const commitRef = useRef(commitBotSteps);
  commitRef.current = commitBotSteps;
  useLayoutEffect(() => {
    if (accountNext.kind === 'idle') return;
    if (step !== 'agents') {
      setAccountNext({ kind: 'idle' });
      return;
    }
    if (
      accountNext.kind === 'waiting' &&
      labsScope !== null &&
      labsScope !== accountNext.scope
    ) {
      if (
        accountNext.gatewaySaved &&
        !sameGatewayAccount(accountNext.scope, labsScope)
      ) {
        setAccountNext({
          kind: 'failed',
          gatewaySaved: false,
          scope: labsScope,
          reason: 'account',
        });
        return;
      }
      setAccountNext({ ...accountNext, scope: labsScope });
      return;
    }
    if (verdict === null || verdict === 'pending') return;
    if (verdict === 'projects') {
      setAccountNext({ kind: 'idle' });
      commitRef.current(false);
      return;
    }
    if (accountNext.kind !== 'waiting' || namedFor.current === accountNext.id)
      return;
    const id = accountNext.id;
    namedFor.current = id;
    const moveOn = (): void => {
      const now = latest.current.accountNext;
      if (
        latest.current.step !== 'agents' ||
        now.kind !== 'waiting' ||
        now.id !== id
      )
        return;
      setAccountNext({ kind: 'idle' });
      commitRef.current(true);
    };
    void latest.current.submitBot().then(moveOn, (error: unknown): void => {
      reportClientAppError(error);
      moveOn();
    });
  }, [accountNext, verdict, step, labsScope]);
  const waitId = accountNext.kind === 'waiting' ? accountNext.id : null;
  useEffect(() => {
    if (waitId === null) return undefined;
    const timer = window.setTimeout((): void => {
      setAccountNext((current) =>
        current.kind === 'waiting' && current.id === waitId
          ? {
              kind: 'failed',
              gatewaySaved: current.gatewaySaved,
              scope: current.scope,
              reason: latest.current.waitingFor,
            }
          : current,
      );
    }, ACCOUNT_NEXT_WAIT_MS);
    return (): void => window.clearTimeout(timer);
  }, [waitId]);
  const accountStep: OnboardingAccountNext = {
    status:
      accountNext.kind === 'waiting'
        ? { kind: 'waiting', waitingFor }
        : accountNext.kind === 'failed'
          ? { kind: 'failed', reason: accountNext.reason }
          : { kind: 'idle' },
    run: (gatewaySaved): void => {
      const current = latest.current.accountNext;
      if (latest.current.step !== 'agents' || current.kind === 'waiting')
        return;
      if (latest.current.availability === 'pending')
        latest.current.refreshBots();
      const scope = latest.current.labsScope;
      nextWaitId.current += 1;
      setAccountNext({
        kind: 'waiting',
        id: nextWaitId.current,
        gatewaySaved:
          gatewaySaved ||
          (current.kind === 'failed' &&
            current.gatewaySaved &&
            sameGatewayAccount(current.scope, scope)),
        scope,
      });
    },
    skip: (): void => {
      if (latest.current.step !== 'agents') return;
      setAccountNext({ kind: 'idle' });
      commitRef.current(false);
    },
  };
  const firstJob = useOnboardingFirstJob(
    firstRun && botSteps,
    firstRun && step === 'job',
    projects,
  );
  const isFinishing = useRef(false);
  useEffect(() => {
    if (!firstRun) isFinishing.current = false;
  }, [firstRun]);
  const finish = (): void => {
    if (isFinishing.current) return;
    isFinishing.current = true;
    const work =
      step === 'job'
        ? handOffFirstJob(firstJob.submit())
        : finishOnboarding(projects.finish());
    dismissFirstRun();
    void work.catch((error: unknown): void => {
      reportClientAppError(error);
    });
  };
  const view = useOnboardingSteps({
    step,
    steps,
    accountNext: accountStep,
    bot,
    firstJob,
    go,
    finish,
    projects,
    acceptTerms,
    dataChoicesSeed: dataChoices.seed,
    dataChoicesState: dataChoices.state,
    showDataChoices: termsOwed || replaying,
    mark: <BrandLogo size={48} className="select-none fg-primary" />,
  });
  const showing = firstRun || gate !== null;
  useOnboardingReport('split', showing, eligibility);
  useEffect(() => {
    useOnboardingActiveStore.setState({ active: showing });
    return (): void => useOnboardingActiveStore.setState({ active: false });
  }, [showing]);
  if (!showing) return null;
  return (
    <>
      <SplitStepOnboardingDialog
        titleId={titleId}
        gate={gate}
        step={view}
        direction={direction}
        ctaLabels={CTA_LABELS}
      />
      <div ref={bot.rootRef} hidden />
      {firstRun && acceptTerms === null && (
        <OnboardingAccountProbe onChange={setAccountConnected} />
      )}
      {onboardingReplayAvailable() && firstRun && (
        <OnboardingDebugger
          step={step}
          termsOwed={acceptTerms !== null}
          close={dismissFirstRun}
        />
      )}
    </>
  );
}
