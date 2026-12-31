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

/**
 * How long the account step's Next waits for the bot steps' facts (the
 * gateway's models listed, Labs, the Bot registry) before it says it
 * couldn't, with Next to try again.
 */
const ACCOUNT_NEXT_WAIT_MS = 20_000;

/** Main's Labs scope while no account is signed in. */
const LOCAL_LABS_SCOPE = 'local';

/**
 * The account step's Next once it is pressed: `waiting` for the facts the
 * bot steps need, or `failed` when they didn't come in time, saying which.
 * `gatewaySaved` remembers a gateway saved by an earlier press, for Next to
 * wait for again; `scope` is the account the wait started under, from main's
 * ready Labs snapshot, whose generation or scope changes with the account.
 */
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

/**
 * Whether a gateway saved under the account `from` still belongs to the
 * account `to`: not once a signed-in account gave way to another. Signed out
 * (`local`) or not yet known (`null`), it carries over (a sign-in on the
 * account step saves the gateway under the new account).
 */
function sameGatewayAccount(from: string | null, to: string | null): boolean {
  return (
    from === null || from === LOCAL_LABS_SCOPE || to === null || to === from
  );
}

/**
 * Where the account step goes, from the facts as they are now: the bot
 * steps, the projects, or nothing yet while a fact is still read. Bots known
 * off, or nothing to run the bot with and no gateway set up, go to the
 * projects as before. A gateway set up here waits for the catalog to list
 * it; Bots on wait for the registry to say the Orchestrator can be named.
 */
function accountNextVerdict({
  availability,
  connected,
  gatewayExpected,
}: {
  readonly availability: OnboardingBotAvailability;
  readonly connected: boolean;
  readonly gatewayExpected: boolean;
}): 'bot' | 'projects' | 'pending' {
  if (availability === 'off') return 'projects';
  if (!connected) return gatewayExpected ? 'pending' : 'projects';
  return availability === 'editable' ? 'bot' : 'pending';
}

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
  // The Personal gateway's key is here once the catalog lists its models
  // (`personalGatewaySwitch().keyHeld`), after the refresh that follows a
  // save. It reads the store's `gatewayIndex`, the object `refreshPolicy`
  // hands to the renderer singleton `personalGatewaySwitch` reads in the same
  // step, so the two agree. The gateway models are a renderer singleton that
  // `applySnapshot` fills before the store's `set`, so this reads it on each
  // catalog change.
  const gatewayKeyHeld = useModelCatalogStore(
    (state) =>
      listPersonalGatewayDefaultModels(state.gatewayIndex, AI_GATEWAY_MODELS)
        .length > 0,
  );
  // A Personal gateway the index says can't list models (its read failed, or
  // it is unavailable or enforced) will never be connected here: Next doesn't
  // wait for it, unless the press itself just saved it.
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
  // The account, from main's ready Labs snapshot: `local` signed out, else
  // the account's own scope. Not the generation, which also moves when main
  // reconnects to the daemon, nor a snapshot not yet ready, whose scope is a
  // placeholder.
  const labsScope = useLabsExperimentsStore((state) =>
    state.snapshot?.ready === true ? state.snapshot.scope : null,
  );
  const refreshBots = useSharedBotsRefresh();
  const [botSteps, setBotSteps] = useState(() => {
    const { replaying: replay, startStep } =
      useOnboardingReplayStore.getState();
    return replay && (startStep === 'bot' || startStep === 'job');
  });
  const connected = accountConnected || gatewayKeyHeld;
  const botStepsNow = botsEnabled && bot.editable && connected;
  const steps = onboardingSteps(step === 'agents' ? botStepsNow : botSteps);
  // Next on the account step waits for every fact it decides on: a gateway
  // saved a moment ago is listed only once the catalog refreshes, and Labs
  // and the Bot registry read as off until they are read. A fact still read
  // is never taken for a no. The decision is made from the facts of the
  // render it lands in, never from those of the press.
  const [accountNext, setAccountNext] = useState<AccountNextState>({
    kind: 'idle',
  });
  // What the wait is held up by now: the gateway's models, until something
  // can run the bot, then the bot.
  const waitingFor: OnboardingAccountWait = connected ? 'bot' : 'gateway';
  const latestFacts = {
    step,
    labsScope,
    waitingFor,
    availability: bot.availability,
    refreshBots,
    accountNext,
  };
  const latest = useRef(latestFacts);
  latest.current = latestFacts;
  const nextWaitId = useRef(0);
  const verdict =
    accountNext.kind === 'waiting'
      ? accountNextVerdict({
          availability: bot.availability,
          connected,
          // A gateway this press saved is always waited for: the index may
          // still be the one from before the save.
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
  // Before paint, so a Next whose facts are all in moves on without a flash
  // of the waiting line.
  useLayoutEffect(() => {
    if (accountNext.kind === 'idle') return;
    // Left the step (Back): the press no longer stands, and a late answer
    // moves no one.
    if (step !== 'agents') {
      setAccountNext({ kind: 'idle' });
      return;
    }
    // A signed-in account changed under a press that saved a gateway: that
    // gateway was the other account's. The step says so, for Next again. Any
    // other wait goes on under the new account, whose facts the verdict reads:
    // a sign-in on this step (from `local`) lands here once main republishes
    // Labs, with the gateway already saved under the new account. A press
    // made before Labs named any account can't tell, so it carries over too.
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
      // The effect runs again with the new scope and decides then.
      setAccountNext({ ...accountNext, scope: labsScope });
      return;
    }
    if (verdict === null || verdict === 'pending') return;
    // Settled: the press is spent, then the step moves (`commitRef` holds this
    // render's `go`).
    setAccountNext({ kind: 'idle' });
    commitRef.current(verdict === 'bot');
  }, [accountNext, verdict, step, labsScope]);
  // A failed wait stays failed, though a fact comes in later: the step
  // changes only on Next (Try again) or Continue without your bot.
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
    // Read through refs: it runs after the gateway's save, from the press's
    // render.
    run: (gatewaySaved): void => {
      const current = latest.current.accountNext;
      if (latest.current.step !== 'agents' || current.kind === 'waiting')
        return;
      // A registry read that failed is read again only on a notice: ask
      // now, so Next after a failure can find the Orchestrator.
      if (latest.current.availability === 'pending')
        latest.current.refreshBots();
      const scope = latest.current.labsScope;
      nextWaitId.current += 1;
      setAccountNext({
        kind: 'waiting',
        id: nextWaitId.current,
        // A gateway an earlier press saved, while it is still this account's.
        gatewaySaved:
          gatewaySaved ||
          (current.kind === 'failed' &&
            current.gatewaySaved &&
            sameGatewayAccount(current.scope, scope)),
        scope,
      });
    },
    // Offered once the wait failed: the person goes on without the bot.
    skip: (): void => {
      if (latest.current.step !== 'agents') return;
      setAccountNext({ kind: 'idle' });
      commitRef.current(false);
    },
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
    accountNext: accountStep,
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
