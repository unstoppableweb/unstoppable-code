import { useId, useState, type JSX, type ReactNode } from 'react';
import {
  AI_CREDITS_REOPEN_BILLING_LABEL,
  AuthLoginTerminalFrame,
  Button,
  CodeBlock,
  OnboardingAgentList,
  OnboardingAgentRow,
  OnboardingDataChoices,
  OnboardingGitGate,
  OnboardingPoint,
  OnboardingPoints,
  OnboardingProjectList,
  OnboardingWelcomeScene,
  RoleBubbles,
  SplitStepOnboardingDialog,
  StepDots,
  TextLink,
  USAGE_DATA_GROUP_ROWS,
  type BubbleTuning,
  type ChoiceBubble,
  type DataChoicesActivityValue,
  type GitMark,
  type OnboardingAgentRowState,
  type OnboardingProjectItem,
  type OnboardingProjectScan,
  type UsageDataRowKey,
  type UsageDataRowLocks,
  ShimmerCopies,
} from '@canopy/ui-shared/components';
import {
  CodeIcon,
  ForkSplitIcon,
  GlobeIcon,
  LogoutIcon,
  KeyIcon,
  PencilIcon,
  RefreshIcon,
  ShieldCheck,
  TerminalIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { ClaudeLogo } from '@canopy/ui-shared/icons/ClaudeLogo';
import { CodexLogo } from '@canopy/ui-shared/icons/CodexLogo';
import { OpenCodeLogo } from '@canopy/ui-shared/icons/OpenCodeLogo';
import { TERMINAL_BG_COLOR, TERMINAL_THEME } from '@canopy/ui-app/terminal';
import {
  SpecimenCell,
  SpecimenGrid,
  SpecimenPanel,
} from './componentsLabParts';

function noop(): void {}

const MENU = [
  {
    id: 'change',
    label: 'Change account',
    icon: <RefreshIcon size="sm" />,
    testId: 'lab-onboarding-change',
    onSelect: noop,
  },
  {
    id: 'disconnect',
    label: 'Disconnect',
    icon: <LogoutIcon size="sm" />,
    testId: 'lab-onboarding-disconnect',
    onSelect: noop,
    destructive: true,
  },
];

/**
 * Every state an agent row can be in, as first run's agents step draws it.
 * A state marked `download` shows OpenCode: Codex ships with the app, so
 * only agents like OpenCode add support on the first press.
 */
const AGENT_STATES: readonly (readonly [
  string,
  OnboardingAgentRowState,
  'download'?,
])[] = [
  ['Checking whether it is signed in', { kind: 'checking' }],
  ['Not connected', { kind: 'idle', onConnect: noop }],
  [
    'Not connected, and a press downloads its support first',
    { kind: 'idle', onConnect: noop, line: 'Add OpenCode support · 48 MB' },
    'download',
  ],
  [
    'Connecting by itself: a download with its progress',
    {
      kind: 'connecting',
      status: 'Adding OpenCode support…',
      asks: false,
      progress: 0.4,
      cancel: noop,
    },
    'download',
  ],
  [
    'Needs the person: lifted onto a card, with a code and its action',
    {
      kind: 'connecting',
      status: 'Enter this code in your browser',
      asks: true,
      code: { value: 'WXYZ-1234' },
      action: { label: 'Open', run: noop },
      more: [
        {
          id: 'paste',
          label: 'Paste a code',
          icon: <TerminalIcon size="sm" />,
          run: noop,
        },
      ],
      cancel: noop,
    },
  ],
  [
    'Logging in under the row: the terminal, for a code from the browser',
    {
      kind: 'connecting',
      status: 'Paste the code from your browser below',
      asks: true,
      cancel: noop,
      expanded: (
        <div className="pb-4">
          {/* A still of the sign-in terminal: the real one runs the
              provider's sign-in command (`InlineAuthTerminal`). */}
          <AuthLoginTerminalFrame
            style={{ height: 168, backgroundColor: TERMINAL_BG_COLOR }}
          >
            <div
              className="absolute inset-0 p-2"
              style={{ color: TERMINAL_THEME.foreground }}
            >
              <CodeBlock variant="bare" size="xs" tone="inherit">
                {
                  'Opening the browser to log in…\nPaste code here if prompted >'
                }
              </CodeBlock>
            </div>
          </AuthLoginTerminalFrame>
        </div>
      ),
    },
  ],
  [
    'A form under the row: a press on the header folds it back',
    {
      kind: 'connecting',
      status: 'Choose a gateway and add your key',
      asks: true,
      collapsible: true,
      cancel: noop,
      expanded: (
        <div className="pb-4 text-xs fg-secondary">
          The AI gateway setup form opens here.
        </div>
      ),
    },
  ],
  [
    'Billing open in the browser, with Reopen billing',
    {
      kind: 'connecting',
      status: 'Finish in your browser, then check again',
      asks: true,
      control: (
        <span className="flex items-center gap-1">
          <Button size="compact" onClick={noop}>
            {AI_CREDITS_REOPEN_BILLING_LABEL}
          </Button>
          <Button size="compact" variant="primary" onClick={noop}>
            Check again
          </Button>
        </span>
      ),
      cancel: noop,
    },
  ],
  [
    'Waiting for another login to finish',
    {
      kind: 'idle',
      onConnect: noop,
      waiting: 'Finish the login in progress first',
    },
  ],
  [
    'Failed, with Try again',
    {
      kind: 'failed',
      message: 'Couldn’t start login',
      retry: noop,
      cancel: noop,
    },
  ],
  [
    'Connected: the account, and its menu',
    { kind: 'connected', line: 'ada@example.com', menu: MENU },
  ],
];

const PROJECTS: readonly OnboardingProjectItem[] = [
  {
    id: 'storefront',
    name: 'storefront-web',
    location: 'code/storefront-web',
    age: '2h',
    color: '#3B82F6',
  },
  {
    id: 'payments',
    name: 'payments-api',
    location: 'code/payments-api',
    age: '3d',
    color: '#22C55E',
  },
  {
    id: 'long',
    name: 'a-project-with-a-very-long-name-that-runs-past-its-row',
    location: 'work/clients/acme/a-project-with-a-very-long-name',
    age: '',
  },
];

const SCANS: readonly (readonly [
  string,
  OnboardingProjectScan,
  string | null,
  boolean,
])[] = [
  ['Looking for projects', 'scanning', null, false],
  ['Found: two picked, one fresh, a long name', 'found', null, true],
  ['Checking a folder chosen by hand', 'found', 'notes', true],
  ['None found', 'none', null, false],
  ['The search failed, with Try again', 'failed', null, false],
  [
    'A later search failed: the projects found stay, with Try again',
    'failed',
    null,
    true,
  ],
];

/** A footer link as the app's Git step draws it, inert here. */
function GateLink({
  label,
  onClick = noop,
}: {
  readonly label: string;
  readonly onClick?: () => void;
}): JSX.Element {
  return (
    <span className="text-s">
      <TextLink
        variant="inline"
        href="#git"
        onClick={(event): void => {
          event.preventDefault();
          onClick();
        }}
      >
        {label}
      </TextLink>
    </span>
  );
}

/** The Git footer before a check, while Check again runs, and after it finds nothing. */
type GitFooter = 'ready' | 'checking' | 'empty';

function alreadyHaveGit(
  footer: GitFooter,
  onCheck: () => void = noop,
  onBrowse: () => void = noop,
): JSX.Element {
  if (footer === 'checking') {
    return (
      <span role="status" className="canopy-text-shimmer-strong text-s">
        Checking…
        <ShimmerCopies>Checking…</ShimmerCopies>
      </span>
    );
  }
  return (
    <span className="inline-flex items-baseline gap-2 text-s fg-secondary">
      {footer === 'empty' ? (
        <>
          <span>Couldn’t find Git.</span>
          <GateLink label="Browse" onClick={onBrowse} />
        </>
      ) : (
        <>
          <span>Already have Git?</span>
          <GateLink label="Check again" onClick={onCheck} />
        </>
      )}
    </span>
  );
}

/**
 * Check again for real: the foot crossfades to "Checking…", which shimmers
 * for 1.5s, then to "Couldn’t find Git. Browse"; Browse starts over.
 */
function CheckAgainSpecimen(): JSX.Element {
  const [footer, setFooter] = useState<GitFooter>('ready');
  const check = (): void => {
    setFooter('checking');
    window.setTimeout(() => setFooter('empty'), 1500);
  };
  return (
    <div className="flex h-96 w-96 flex-col">
      <OnboardingGitGate
        mark="idle"
        stateKey="missing"
        footerKey={footer}
        titleId="lab-git-check-again"
        title="Install Git"
        description="Unstoppable Code needs Git to work with your projects. Apple installs it for free in a few minutes."
        // Install is off while Check again runs, as in the app.
        actions={installButton(footer === 'checking')}
        footer={alreadyHaveGit(footer, check, (): void => setFooter('ready'))}
      />
    </div>
  );
}

function installButton(disabled: boolean): JSX.Element {
  return (
    <Button variant="primary" size="lg" disabled={disabled} onClick={noop}>
      Install
    </Button>
  );
}

/** The Git step's states, with their controls, as the app shows them. */
const GATES: readonly {
  readonly label: string;
  readonly mark: GitMark;
  readonly key: string;
  readonly title: string;
  readonly description: string;
  readonly actions: ReactNode;
  readonly footer: ReactNode;
}[] = [
  {
    label: 'Looking for Git: Install waits',
    mark: 'busy',
    key: 'checking',
    title: 'Looking for Git',
    description: 'This takes a few seconds.',
    actions: installButton(true),
    footer: <span className="text-s fg-tertiary">Checking…</span>,
  },
  {
    label: 'Git is missing: Install, and Check again',
    mark: 'idle',
    key: 'missing',
    title: 'Install Git',
    description:
      'Unstoppable Code needs Git to work with your projects. Apple installs it for free in a few minutes.',
    actions: installButton(false),
    footer: alreadyHaveGit('ready'),
  },
  {
    label: 'Check again running: Checking… alone, shimmering, Install off',
    mark: 'idle',
    key: 'missing-rechecking',
    title: 'Install Git',
    description:
      'Unstoppable Code needs Git to work with your projects. Apple installs it for free in a few minutes.',
    actions: installButton(true),
    footer: alreadyHaveGit('checking'),
  },
  {
    label: 'A check found nothing: Browse replaces Check again',
    mark: 'idle',
    key: 'missing-checked',
    title: 'Install Git',
    description:
      'Unstoppable Code needs Git to work with your projects. Apple installs it for free in a few minutes.',
    actions: installButton(false),
    footer: alreadyHaveGit('empty'),
  },
  {
    label: 'Installing: the ring turns, with Cancel',
    mark: 'busy',
    key: 'installing',
    title: 'Installing Git',
    description:
      'Follow the steps in Apple’s window. This moves on by itself when Git is ready.',
    actions: null,
    footer: <GateLink label="Cancel" />,
  },
  {
    label: 'Setup failed: Install again, and Check again',
    mark: 'problem',
    key: 'error',
    title: 'Couldn’t set up Git',
    description: 'The installer didn’t open.',
    actions: installButton(false),
    footer: alreadyHaveGit('ready'),
  },
];

const ROLES: readonly ChoiceBubble[] = [
  { id: 'build', label: 'Build apps', icon: CodeIcon },
  { id: 'web', label: 'Websites', icon: GlobeIcon },
  { id: 'write', label: 'Writing', icon: PencilIcon },
];

/**
 * The first-job step's tuning (CAN-10444): livelier drift, and an entrance
 * that blooms out of the middle. Replay restarts the entrance.
 */
const LIVELY_TUNING: Partial<BubbleTuning> = {
  drift: 26,
  swirl: 0.16,
  entranceGrow: 2.4,
  entranceStagger: 0.28,
};

function RolesSpecimen({
  initial = 'build',
  tuning,
}: {
  readonly initial?: string | null;
  readonly tuning?: Partial<BubbleTuning>;
}): JSX.Element {
  const [picked, setPicked] = useState<string | null>(initial);
  const [round, setRound] = useState(0);
  return (
    <div className="flex w-full max-w-96 flex-col gap-2">
      <div className="relative h-72 w-full">
        <RoleBubbles
          key={round}
          aria-label="Kind of work"
          items={ROLES}
          selectedId={picked}
          onChoose={setPicked}
          tuning={tuning}
        />
      </div>
      {tuning !== undefined && (
        <Button
          size="compact"
          variant="secondary"
          onClick={(): void => setRound((value) => value + 1)}
        >
          Replay
        </Button>
      )}
    </div>
  );
}

const USAGE_ON: Readonly<Record<UsageDataRowKey, boolean>> = {
  productAnalytics: true,
  sessionReplay: true,
  errorReports: true,
  activeUseSignal: true,
  featureFlagIdentity: true,
  skillSafetyCheck: true,
};
const SYNC_OFF: DataChoicesActivityValue = {
  metadata: false,
  plans: false,
  summaries: false,
  transcripts: false,
};
const ORGANIZATION_LOCK = 'Turned off by Acme';

/** The welcome step's points, the last two of them the data choices. */
function WelcomePointsSpecimen({
  id,
  usage = USAGE_ON,
  sync = SYNC_OFF,
  locks,
  disabled = false,
}: {
  readonly id: string;
  readonly usage?: Readonly<Record<UsageDataRowKey, boolean>>;
  readonly sync?: DataChoicesActivityValue;
  readonly locks?: UsageDataRowLocks<UsageDataRowKey>;
  readonly disabled?: boolean;
}): JSX.Element {
  const [value, setValue] = useState(usage);
  const [activity, setActivity] = useState(sync);
  return (
    <div className="w-80">
      <OnboardingPoints>
        <OnboardingPoint icon={<ShieldCheck size="md" aria-hidden />}>
          We never sell or train on your data
        </OnboardingPoint>
        <OnboardingPoint icon={<KeyIcon size="md" aria-hidden />}>
          <span className="flex flex-col gap-0.5">
            <span>Bring your own subscription</span>
            <span className="text-xs fg-tertiary">Claude, Codex and more</span>
          </span>
        </OnboardingPoint>
        <OnboardingDataChoices
          rows={USAGE_DATA_GROUP_ROWS}
          value={value}
          locks={locks}
          onChange={setValue}
          activity={{ value: activity, onChange: setActivity }}
          disabled={disabled}
          idPrefix={`lab-onboarding-${id}`}
        />
      </OnboardingPoints>
    </div>
  );
}

/**
 * The dialog itself, opened inside its cell: a step (card and section), or
 * the narrow Git gate. Its button closes it, since nothing else can.
 */
function DialogSpecimen({ gate }: { readonly gate: boolean }): JSX.Element {
  const [open, setOpen] = useState(false);
  const titleId = useId();
  const close = (): void => setOpen(false);
  return (
    <div className="relative flex h-140 w-192 items-center justify-center">
      <Button onClick={(): void => setOpen(true)}>Open</Button>
      {open && (
        <SplitStepOnboardingDialog
          containment="parent"
          titleId={titleId}
          gate={
            gate
              ? {
                  mark: 'idle',
                  stateKey: 'missing',
                  title: 'Install Git',
                  description:
                    'Unstoppable Code needs Git to work with your projects. Apple installs it for free in a few minutes.',
                  primary: { label: 'Install', run: close },
                  footer: alreadyHaveGit('ready'),
                }
              : null
          }
          step={{
            key: 'welcome',
            index: 0,
            count: 3,
            title: 'Welcome to Unstoppable Code',
            description: '',
            mark: <CodeIcon size="lg" />,
            detail: <WelcomePointsSpecimen id="dialog" />,
            foot: (
              <span className="text-xs fg-tertiary">
                By continuing, you agree to the Terms of Service and Privacy
                Policy
              </span>
            ),
            parts: {
              bleed: true,
              intro: true,
              primary: { label: 'Done', run: close },
              content: <OnboardingWelcomeScene />,
            },
          }}
          direction="none"
          ctaLabels={['Install', 'Done']}
        />
      )}
    </div>
  );
}

/**
 * First run's split-step onboarding parts: agent rows, the project list,
 * step dots, the Git step, the role bubbles, the welcome picture, the
 * welcome points with their data choices, and the dialog that holds them.
 */
export function OnboardingSpecimen(): JSX.Element {
  return (
    <SpecimenPanel>
      <SpecimenGrid min={360}>
        {AGENT_STATES.map(([label, state, download]) => (
          <SpecimenCell key={label} label={label}>
            <div className="w-96 px-4 pt-4">
              <OnboardingAgentList aria-label={label}>
                <OnboardingAgentRow
                  name={
                    state.kind === 'connected'
                      ? 'Claude'
                      : download
                        ? 'OpenCode'
                        : 'Codex'
                  }
                  mark={
                    state.kind === 'connected' ? (
                      <ClaudeLogo className="size-5" />
                    ) : download ? (
                      <OpenCodeLogo className="size-5" />
                    ) : (
                      <CodexLogo className="size-5" />
                    )
                  }
                  fill={state.kind === 'connected' ? '#D97757' : undefined}
                  state={state}
                />
              </OnboardingAgentList>
            </div>
          </SpecimenCell>
        ))}
        <SpecimenCell label="Two lists: API billing, then the subscriptions a person brings">
          <div className="flex w-96 flex-col gap-6 px-4 pt-4">
            <OnboardingAgentList aria-label="API billing" title="API billing">
              <OnboardingAgentRow
                name="Unstoppable Code"
                mark={<CodeIcon size="md" />}
                state={{
                  kind: 'idle',
                  onConnect: noop,
                  line: 'Pay as you go with AI Credits',
                }}
              />
              <OnboardingAgentRow
                name="AI gateway"
                mark={<ForkSplitIcon size="lg" aria-hidden />}
                state={{ kind: 'idle', onConnect: noop }}
              />
            </OnboardingAgentList>
            <OnboardingAgentList
              aria-label="Bring your own subscription"
              title="Bring your own subscription"
            >
              <OnboardingAgentRow
                name="Claude"
                mark={<ClaudeLogo className="size-5" />}
                fill="#D97757"
                state={{
                  kind: 'connected',
                  line: 'ada@example.com',
                  menu: MENU,
                }}
              />
              <OnboardingAgentRow
                name="Codex"
                mark={<CodexLogo className="size-5" />}
                state={{ kind: 'idle', onConnect: noop }}
              />
              <OnboardingAgentRow
                name="OpenCode"
                mark={<OpenCodeLogo className="size-5" />}
                state={{
                  kind: 'idle',
                  onConnect: noop,
                  line: 'Add OpenCode support · 48 MB',
                }}
              />
            </OnboardingAgentList>
          </div>
        </SpecimenCell>
        {SCANS.map(([label, scan, adding, found]) => (
          <SpecimenCell key={label} label={label}>
            <div className="w-96 px-4 pt-4">
              <OnboardingProjectList
                scan={scan}
                projects={found ? PROJECTS : []}
                picked={new Set(['storefront', 'payments'])}
                adding={adding}
                fresh={new Set(['long'])}
                onToggle={noop}
                allPicked={false}
                onToggleAll={noop}
                onRetry={noop}
                onChooseFolder={noop}
              />
            </div>
          </SpecimenCell>
        ))}
        <SpecimenCell label="Step dots: the first, second and last of three">
          <StepDots count={3} current={0} />
          <StepDots count={3} current={1} />
          <StepDots count={3} current={2} />
        </SpecimenCell>
        <SpecimenCell label="Step dots before the steps start">
          <StepDots count={3} current={null} />
        </SpecimenCell>
        <SpecimenCell label="Check again, live: press it to run a check">
          <CheckAgainSpecimen />
        </SpecimenCell>
        {GATES.map((gate) => (
          <SpecimenCell key={gate.key} label={gate.label}>
            <div className="flex h-96 w-96 flex-col">
              <OnboardingGitGate
                mark={gate.mark}
                stateKey={gate.key}
                titleId={`lab-git-${gate.key}`}
                title={gate.title}
                description={gate.description}
                actions={gate.actions}
                footer={gate.footer}
              />
            </div>
          </SpecimenCell>
        ))}
        <SpecimenCell label="Role bubbles: one picked">
          <RolesSpecimen />
        </SpecimenCell>
        <SpecimenCell label="Role bubbles: first-job tuning, entrance, none picked">
          <RolesSpecimen initial={null} tuning={LIVELY_TUNING} />
        </SpecimenCell>
        <SpecimenCell label="Welcome picture: the app in the other color mode">
          <div className="h-140 w-96 overflow-hidden">
            <OnboardingWelcomeScene />
          </div>
        </SpecimenCell>
        <SpecimenCell label="Welcome points: a fresh profile, usage on and sync off">
          <WelcomePointsSpecimen id="fresh" />
        </SpecimenCell>
        <SpecimenCell label="Welcome points: some flows off (Some on)">
          <WelcomePointsSpecimen
            id="mixed"
            usage={{ ...USAGE_ON, errorReports: false }}
            sync={{ ...SYNC_OFF, metadata: true }}
          />
        </SpecimenCell>
        <SpecimenCell label="Welcome points: every usage flow held off by an organization">
          <WelcomePointsSpecimen
            id="locked"
            locks={{
              productAnalytics: ORGANIZATION_LOCK,
              sessionReplay: ORGANIZATION_LOCK,
              errorReports: ORGANIZATION_LOCK,
              activeUseSignal: ORGANIZATION_LOCK,
              featureFlagIdentity: ORGANIZATION_LOCK,
            }}
          />
        </SpecimenCell>
        <SpecimenCell label="Welcome points: switches off while the choices save">
          <WelcomePointsSpecimen id="saving" disabled />
        </SpecimenCell>
        <SpecimenCell label="The dialog on its first step: press Open">
          <DialogSpecimen gate={false} />
        </SpecimenCell>
        <SpecimenCell label="The dialog as the narrow Git gate: press Open">
          <DialogSpecimen gate />
        </SpecimenCell>
      </SpecimenGrid>
    </SpecimenPanel>
  );
}
