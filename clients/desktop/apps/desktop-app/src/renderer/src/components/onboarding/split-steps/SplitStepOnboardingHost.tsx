import {
  useEffect,
  useId,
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
import type { PreferencesSavePatch } from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { BrandLogo } from '@/components/BrandLogo';
import type {
  WindowsGitGateState,
  WindowsGitRequirement,
} from '@/hooks/useWindowsGitRequirement';
import { useFirstRunEligibility } from '@/hooks/useFirstRunEligibility';
import { brand } from '@/lib/brand';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import {
  ONBOARDING_STEPS,
  onboardingSteps,
  useOnboardingSteps,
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
import { personalGatewaySwitch } from '@/stores/chat/defaults';
import { OnboardingAccountProbe } from './OnboardingAccountProbe';
import { useOnboardingBotIdentity } from './useOnboardingBotIdentity';
import { useOnboardingFirstJob } from './useOnboardingFirstJob';
import { handOffFirstJob } from './firstJobHandoff';
import type { ConsentDataChoicesSeed } from '../useConsentDataChoices';

/** Every label the main button takes across the flow (`CtaLabel`). */
const CTA_LABELS = ['Install', 'Skip', 'Next', 'Done', 'Start'] as const;

/**
 * The Git gate's message for each state of the app's Git check
 * (`useWindowsGitRequirement`). A Git found by Check again needs no screen:
 * the gate is passed at once.
 */
function gateView(
  git: WindowsGitRequirement,
  state: WindowsGitGateState,
  link: (label: string, run: () => void) => ReactNode,
  checked: AlreadyHaveGit,
): OnboardingGateView | null {
  switch (state.kind) {
    case 'service-unavailable': // Startup owns service recovery, including on macOS.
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
        // Not while Check again runs: its late answer would replace the
        // installing state and take Cancel away.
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
        // Not while Check again runs: its late answer would replace the
        // installing state and take Cancel away.
        primary: {
          label: 'Install',
          disabled: checked.checking,
          run: (): void => void git.autoInstall(),
        },
        ...alreadyHaveGit(link, git, checked),
      };
  }
}

/** What the footer offers, and whether a check came up empty. */
interface AlreadyHaveGit {
  readonly checkedEmpty: boolean;
  /** Check again is running: the step stays put and the foot shimmers. */
  readonly checking: boolean;
  readonly check: () => void;
}

/** Check again at work, alone in the foot it was pressed in. */
function CheckingGit(): JSX.Element {
  return (
    <span role="status" className="canopy-text-shimmer-strong text-s">
      Checking…
      <ShimmerCopies>Checking…</ShimmerCopies>
    </span>
  );
}

/**
 * The foot for a missing Git, and its key: "Already have Git? Check again",
 * then "Checking…" while that runs, then, if it found nothing, "Couldn’t
 * find Git. Browse" for a Git outside the paths the check looks in. Each
 * change crossfades (`footerKey`).
 */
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

/** The least time "Checking…" shows, so a quick check doesn't flash. */
const CHECK_HOLD_MS = 800;

function held(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

/**
 * The split-step onboarding over the app (`canopy-desktop-split-step-
 * onboarding`): the full flow on first run, with the Git step first when
 * Git is missing, or the Git step alone for anyone else whose Git is
 * missing (macOS). It renders nothing once there is nothing to ask.
 */
export function SplitStepOnboardingHost({
  git,
  acceptTerms,
  preferences,
}: {
  /** The app's Git check, or `null` where this dialog does not own it. */
  readonly git: WindowsGitRequirement | null;
  /**
   * Records agreement to the terms, with the first step's data choices in
   * the same save, while it is still owed. Owed terms open the whole flow,
   * whatever else is true: the app stays behind the dialog until the first
   * step accepts them.
   */
  readonly acceptTerms: ((patch: PreferencesSavePatch) => Promise<void>) | null;
  /** The preferences the app loaded at startup, or `null` if it has none. */
  readonly preferences: ConsentDataChoicesSeed | null;
}): JSX.Element | null {
  const titleId = useId();
  // The stored data choices, read fresh for each run of the flow, so the
  // first step's switches start from them (`useConsentDataChoices`). Until
  // the read lands the switches and Get started are off, so a default never
  // goes over a stored opt-out. A read that fails falls back to what the app
  // loaded at startup; with neither, the step asks nothing and saves none.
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
  // Owed terms hold the flow open to its end, not only until they are
  // accepted on the first step.
  const [termsOwed, setTermsOwed] = useState(acceptTerms !== null);
  // A development replay shows the whole flow again (`onboardingReplay`).
  const replaying = useOnboardingReplayStore((state) => state.replaying);
  const firstRun = eligible || termsOwed || replaying;
  const dismissFirstRun = (): void => {
    setTermsOwed(false);
    dismissEligible();
    endOnboardingReplay();
  };
  const [direction, setDirection] = useState<OnboardingDirection>('none');
  // A replay may open on a later step (the debugger), but never past the
  // first while the terms it records are still owed.
  const [step, setStep] = useState<OnboardingStepId>(() => {
    const { replaying: replay, startStep } =
      useOnboardingReplayStore.getState();
    return replay &&
      acceptTerms === null &&
      ONBOARDING_STEPS.includes(startStep)
      ? startStep
      : 'welcome';
  });
  // A Git found by Check again goes straight on.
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
  // A check that finds nothing swaps Check again for Browse.
  const [checkedEmpty, setCheckedEmpty] = useState(false);
  // While Check again runs, the step it was pressed on stays, rather than
  // the "Looking for Git" screen of the first check. "Checking…" holds for
  // CHECK_HOLD_MS at least, so a quick check reads as one and doesn't flash.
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
  // Projects are looked for only once the terms are recorded and Git is in:
  // nothing about them is read before the person agrees, and a repository is
  // never taken for a plain folder because Git was missing.
  // Done hides the dialog without leaving the step, so the step counts as
  // shown only while the flow is open.
  const projects = useOnboardingProjects(
    firstRun && acceptTerms === null && gate === null,
    firstRun && step === 'projects',
  );
  // The bot step ("Make it yours", CAN-10443) follows the account step only
  // with Bots on, something connected to run the bot, and its name and
  // avatar editable. It is decided once, as the account step's Next is
  // pressed, so a late flag or connection never swaps steps under the
  // person. Until then the account step's copy and dots follow the live
  // answer. A replay opened on a bot step (the name, the first job) shows
  // them.
  const bot = useOnboardingBotIdentity();
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const [accountConnected, setAccountConnected] = useState(false);
  const [botSteps, setBotSteps] = useState(() => {
    const { replaying: replay, startStep } =
      useOnboardingReplayStore.getState();
    return replay && (startStep === 'bot' || startStep === 'job');
  });
  const botStepsNow = (): boolean =>
    botsEnabled &&
    bot.editable &&
    // The gateway's key is a renderer singleton: read again at Next.
    (accountConnected || personalGatewaySwitch().keyHeld);
  const steps = onboardingSteps(step === 'agents' ? botStepsNow() : botSteps);
  const chooseSteps = (): readonly OnboardingStepId[] => {
    const decided = botStepsNow();
    setBotSteps(decided);
    return onboardingSteps(decided);
  };
  const viewBot = useRef(bot.viewed);
  viewBot.current = bot.viewed;
  const botShown = firstRun && step === 'bot';
  useEffect(() => {
    if (botShown) viewBot.current();
  }, [botShown]);
  // The first-job step (CAN-10444) takes the projects step's place with
  // the bot steps. Its GitHub CLI check starts once they are decided, so it
  // has answered by the time the step opens.
  const firstJob = useOnboardingFirstJob(
    firstRun && botSteps,
    firstRun && step === 'job',
    projects,
  );
  const finish = (): void => {
    // The dialog closes at once; setting up, adding projects and handing
    // the first job to the bot go on in the app (`finishOnboarding`,
    // `handOffFirstJob`).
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
    chooseSteps,
    bot,
    firstJob,
    go,
    finish,
    projects,
    acceptTerms,
    dataChoicesSeed: dataChoices.seed,
    dataChoicesState: dataChoices.state,
    // The sharing choices belong to the step that records the terms. When a
    // screen before this flow already took both (the Welcome gate, under the
    // sign-in wall), the welcome step doesn't ask again. A development
    // replay shows them, to look at.
    showDataChoices: termsOwed || replaying,
    mark: <BrandLogo size={48} className="select-none fg-primary" />,
  });
  // Git passed first: a returning user's gate alone closes once Git is in.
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
      {/* Once the terms are recorded, as the project scan: the account
          step's copy is then right when it opens. */}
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
