import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  Fragment,
  useId,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol/ui-labels';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { PreferencesSavePatch } from '@canopy/desktop-shared/types';
import type { ProfileRoleId } from '@canopy/protocol/plugin-catalog';
import {
  Button,
  FieldError,
  OnboardingDataChoices,
  OnboardingProjectList,
  OnboardingWelcomeScene,
  RoleBubbles,
  Select,
  ShimmerCopies,
  TextInput,
  type BubbleTuning,
  type OnboardingDirection,
  type OnboardingStepView,
} from '@canopy/ui-shared/components';
import {
  AgentIcon,
  BarChart4BarsIcon,
  BulletListIcon,
  CodeIcon,
  GitPullRequestIcon,
  KanbanIcon,
  MapIcon,
  MoreHorizontalIcon,
  PencilIcon,
  RocketLaunchIcon,
  ScheduleIcon,
  SearchIcon,
  TargetIcon,
  WrenchIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { BotGlyph } from '@canopy/ui-shared/components/bots';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { brand } from '@/lib/brand';
import type { FirstJobId } from '@/lib/onboarding/firstJobs';
import {
  useConsentDataChoices,
  type ConsentDataChoicesSeed,
} from '../useConsentDataChoices';
import { OnboardingAgents } from './OnboardingAgents';
import { useOnboardingGatewayDraftStore } from './onboardingGatewayDraft';
import { OnboardingTerms, OnboardingWelcomePoints } from './OnboardingTerms';
import type { OnboardingBotIdentity as BotIdentity } from './useOnboardingBotIdentity';
import {
  OTHER_PROJECT,
  type OnboardingFirstJob,
} from './useOnboardingFirstJob';
import type { OnboardingProjects } from './useOnboardingProjects';

const ALL_ONBOARDING_STEPS = [
  'welcome',
  'role',
  'agents',
  'job',
  'projects',
] as const;
export type OnboardingStepId = (typeof ALL_ONBOARDING_STEPS)[number];

const SHOW_ROLE_STEP: boolean = false;

export const ONBOARDING_STEPS: readonly OnboardingStepId[] =
  ALL_ONBOARDING_STEPS.filter((id) => SHOW_ROLE_STEP || id !== 'role');

export function onboardingSteps(
  botSteps: boolean,
): readonly OnboardingStepId[] {
  return ONBOARDING_STEPS.filter((id) =>
    botSteps ? id !== 'projects' : id !== 'job',
  );
}

const FIRST_JOB_BUBBLES: Partial<BubbleTuning> = {
  drift: 26,
  swirl: 0.16,
  entranceGrow: 2.4,
  entranceStagger: 0.28,
};

const FIRST_JOB_ICONS: Readonly<
  Record<FirstJobId, (props: { size?: number }) => JSX.Element>
> = {
  tour_project: MapIcon,
  pull_requests: GitPullRequestIcon,
  developer_brief: ScheduleIcon,
  new_bot: AgentIcon,
  make_plan: BulletListIcon,
  research: SearchIcon,
  general_brief: ScheduleIcon,
  small_tool: WrenchIcon,
  something_else: MoreHorizontalIcon,
};

export type OnboardingDataChoicesState = 'loading' | 'ready' | 'unknown';

const ROLE_BUBBLES: readonly {
  readonly id: ProfileRoleId;
  readonly label: string;
  readonly icon: (props: { size?: number }) => JSX.Element;
}[] = [
  { id: 'software-engineer', label: 'Engineering', icon: CodeIcon },
  { id: 'product-manager', label: 'Product', icon: KanbanIcon },
  { id: 'designer', label: 'Design', icon: PencilIcon },
  { id: 'data-analytics', label: 'Data', icon: BarChart4BarsIcon },
  { id: 'marketing', label: 'Marketing', icon: TargetIcon },
  { id: 'operations', label: 'Operations', icon: WrenchIcon },
  { id: 'founder', label: 'Founder', icon: RocketLaunchIcon },
  { id: 'other', label: 'Other', icon: MoreHorizontalIcon },
];

const STEP_COPY: Readonly<
  Record<
    OnboardingStepId,
    { readonly title: string; readonly description: string }
  >
> = {
  welcome: {
    title: `Welcome to ${brand.displayName}`,
    description: '',
  },
  role: {
    title: 'Choose your role',
    description:
      'Pick the one closest to your work. This sets how the app starts, and you can change it in Settings.',
  },
  agents: {
    title: 'Connect an agent',
    description:
      'Agents read your code, make changes and run commands for you. Use a Claude or Codex subscription you already pay for at no extra cost, or pay as you go with AI Credits.',
  },
  job: {
    title: ORCHESTRATOR_LABEL,
    description: '',
  },
  projects: {
    title: 'Import your projects',
    description: 'Folders stay where they are, and nothing runs until you ask.',
  },
};

const ACCOUNT_STEP_COPY = {
  title: 'Connect an account',
  description:
    'Your bot and your chats run on an AI account. Use a Claude or Codex subscription you already pay for at no extra cost, or pay as you go with AI Credits.',
} as const;

export type OnboardingAccountWait = 'gateway' | 'bot';

export type OnboardingAccountFailure = OnboardingAccountWait | 'account';

const ACCOUNT_WAITING_COPY: Readonly<Record<OnboardingAccountWait, string>> = {
  gateway: 'Loading your gateway’s models…',
  bot: 'Getting your bot ready…',
};

const ACCOUNT_FAILED_COPY: Readonly<Record<OnboardingAccountFailure, string>> =
  {
    gateway: 'Couldn’t load your gateway’s models.',
    bot: 'Couldn’t get your bot ready.',
    account: 'Your account changed while this was loading.',
  };

export interface OnboardingAccountNext {
  readonly status:
    | { readonly kind: 'idle' }
    | { readonly kind: 'waiting'; readonly waitingFor: OnboardingAccountWait }
    | { readonly kind: 'failed'; readonly reason: OnboardingAccountFailure };
  readonly run: (gatewaySaved: boolean) => void;
  readonly skip: () => void;
}

function footAction(label: string, run: () => void): ReactNode {
  return (
    <Button variant="link" onClick={run}>
      {label}
    </Button>
  );
}

async function saveRole(role: ProfileRoleId, detail: string): Promise<void> {
  await window.api.savePreferences({
    profileRole: role,
    profileRoles: [role],
    profileRoleDetail: role === 'other' ? detail.trim() : '',
  });
}

export function useOnboardingSteps({
  step,
  steps,
  accountNext,
  bot,
  firstJob,
  go,
  finish,
  projects,
  acceptTerms,
  dataChoicesSeed,
  dataChoicesState,
  showDataChoices,
  mark,
}: {
  readonly step: OnboardingStepId;
  readonly steps: readonly OnboardingStepId[];
  readonly accountNext: OnboardingAccountNext;
  readonly bot: BotIdentity;
  readonly firstJob: OnboardingFirstJob;
  readonly go: (next: OnboardingStepId, way: OnboardingDirection) => void;
  readonly finish: () => void;
  readonly projects: OnboardingProjects;
  readonly acceptTerms: ((patch: PreferencesSavePatch) => Promise<void>) | null;
  readonly dataChoicesSeed: ConsentDataChoicesSeed | null;
  readonly dataChoicesState: OnboardingDataChoicesState;
  readonly showDataChoices: boolean;
  readonly mark: ReactNode;
}): OnboardingStepView {
  const botsOn = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const dataChoices = useConsentDataChoices(dataChoicesSeed);
  const choicesShown =
    showDataChoices &&
    dataChoices.sharingAvailable &&
    dataChoicesState !== 'unknown';
  const choicesLoading = choicesShown && dataChoicesState === 'loading';
  const [role, setRole] = useState<ProfileRoleId | null>(null);
  const [roleDetail, setRoleDetail] = useState('');
  const [termsError, setTermsError] = useState<string | null>(null);
  const savingTerms = useRef(false);
  const [termsSaving, setTermsSaving] = useState(false);
  const roleErrorId = useId();
  const accountErrorId = useId();
  const [gatewaySaving, setGatewaySaving] = useState(false);
  const [roleSave, setRoleSave] = useState<'idle' | 'saving' | 'failed'>(
    'idle',
  );
  const index = steps.indexOf(step);
  const current = useRef(step);
  current.current = step;
  const draft = useRef({ role, roleDetail });
  draft.current = { role, roleDetail };
  const forward = (): void => {
    const next = steps[steps.indexOf(step) + 1];
    if (next) go(next, 'forward');
  };
  const back = (): void => {
    const previous = steps[index - 1];
    if (previous) go(previous, 'back');
  };
  const base = {
    key: step,
    index: Math.max(index - 1, 0),
    count: steps.length - 1,
    mark,
    ...(step === 'agents' && steps.includes('job')
      ? ACCOUNT_STEP_COPY
      : STEP_COPY[step]),
    back: index > 0 ? { label: 'Back', run: back } : undefined,
  };
  if (step === 'welcome')
    return {
      ...base,
      detail: choicesShown ? (
        <div className="-mr-8">
          <OnboardingWelcomePoints>
            <OnboardingDataChoices
              rows={dataChoices.choices.rows}
              value={dataChoices.choices.value}
              locks={dataChoices.choices.locks}
              onChange={dataChoices.choices.onChange}
              activity={dataChoices.choices.activity}
              disabled={termsSaving || choicesLoading}
              idPrefix="onboarding-welcome"
            />
          </OnboardingWelcomePoints>
        </div>
      ) : (
        <OnboardingWelcomePoints />
      ),
      foot: <OnboardingTerms error={termsError} />,
      parts: {
        bleed: true,
        intro: true,
        primary: {
          label: 'Get started',
          disabled: termsSaving || choicesLoading,
          run: (): void => {
            if (savingTerms.current || choicesLoading) return;
            savingTerms.current = true;
            setTermsSaving(true);
            void (async (): Promise<void> => {
              try {
                const now = new Date().toISOString();
                try {
                  if (acceptTerms !== null) {
                    await acceptTerms(
                      dataChoicesState === 'ready'
                        ? dataChoices.acceptancePatch(now)
                        : dataChoices.termsPatch(now),
                    );
                  } else if (choicesShown) {
                    const patch = dataChoices.changedPatch(now);
                    if (patch !== null) await window.api.savePreferences(patch);
                  }
                  dataChoices.markSaved();
                  setTermsError(null);
                } catch (error: unknown) {
                  reportClientAppError(error);
                  setTermsError(
                    acceptTerms !== null
                      ? 'Could not save your acceptance. Please try again.'
                      : 'Couldn’t save your choices. Try again.',
                  );
                  return;
                }
                if (current.current === 'welcome') forward();
              } finally {
                savingTerms.current = false;
                setTermsSaving(false);
              }
            })();
          },
        },
        content: <OnboardingWelcomeScene />,
      },
    };
  if (step === 'role')
    return {
      ...base,
      foot:
        roleSave === 'failed' ? (
          <FieldError
            id={roleErrorId}
            announce
            data-testid="onboarding-role-error"
          >
            Couldn’t save your role. Try again.
          </FieldError>
        ) : undefined,
      parts: {
        bleed: true,
        primary: {
          label: role === null ? 'Skip' : 'Next',
          quiet: role === null,
          disabled: roleSave === 'saving',
          run: (): void => {
            if (role === null) {
              setRoleSave('idle');
              forward();
              return;
            }
            setRoleSave('saving');
            void saveRole(role, roleDetail).then(
              (): void => {
                setRoleSave('idle');
                const changed =
                  draft.current.role !== role ||
                  draft.current.roleDetail !== roleDetail;
                if (current.current === 'role' && !changed) forward();
              },
              (error: unknown): void => {
                reportClientAppError(error);
                setRoleSave('failed');
              },
            );
          },
        },
        field:
          role === 'other' ? (
            <TextInput
              autoFocus
              aria-label="Other kind of work"
              value={roleDetail}
              onChange={(event): void => setRoleDetail(event.target.value)}
              placeholder="What kind of work?"
            />
          ) : undefined,
        content: (
          <RoleBubbles
            aria-label="Kind of work"
            items={ROLE_BUBBLES}
            selectedId={role}
            onChoose={(id): void =>
              setRole(ROLE_BUBBLES.find((entry) => entry.id === id)?.id ?? null)
            }
          />
        ),
      },
    };
  if (step === 'agents') {
    const next = (): void => {
      if (gatewaySaving || accountNext.status.kind === 'waiting') return;
      const save = useOnboardingGatewayDraftStore.getState().save;
      if (save === null) {
        accountNext.run(false);
        return;
      }
      setGatewaySaving(true);
      void save().then(
        (saved): void => {
          setGatewaySaving(false);
          if (saved && current.current === 'agents') accountNext.run(true);
        },
        (error: unknown): void => {
          reportClientAppError(error);
          setGatewaySaving(false);
        },
      );
    };
    return {
      ...base,
      foot:
        accountNext.status.kind === 'waiting' ? (
          <span
            role="status"
            data-testid="onboarding-account-waiting"
            className="canopy-text-shimmer-strong text-s"
          >
            {ACCOUNT_WAITING_COPY[accountNext.status.waitingFor]}
            <ShimmerCopies>
              {ACCOUNT_WAITING_COPY[accountNext.status.waitingFor]}
            </ShimmerCopies>
          </span>
        ) : accountNext.status.kind === 'failed' ? (
          <FieldError
            id={accountErrorId}
            announce
            data-testid="onboarding-account-error"
            action={
              <span className="inline-flex gap-2">
                {footAction('Try again', next)}
                {footAction('Continue without your bot', accountNext.skip)}
              </span>
            }
          >
            {ACCOUNT_FAILED_COPY[accountNext.status.reason]}
          </FieldError>
        ) : undefined,
      parts: {
        primary: {
          label: 'Next',
          disabled: gatewaySaving || accountNext.status.kind === 'waiting',
          run: next,
        },
        content: <OnboardingAgents />,
      },
    };
  }
  if (step === 'job') {
    const { choice, picked } = firstJob;
    const question = picked?.question ?? { kind: 'none' };
    return {
      ...base,
      mark: <BotGlyph value={bot.glyph} size="lg" />,
      title: bot.shownName,
      privateTitle: true,
      subtitle: `Your ${botsOn ? 'Bot' : ORCHESTRATOR_LABEL}`,
      ...(picked ? { asked: picked.label } : {}),
      speech: picked
        ? [<p key="line">{picked.line}</p>]
        : [
            <Fragment key="intro">
              <p>
                Hi, {"I'm "}
                <span className={REPLAY_MASK_CLASS}>{bot.shownName}</span>. I
                coordinate tasks across your projects and tell you when they're
                done.
              </p>
              <p>
                You can customize me any time, or ask me to create new bots for
                other jobs.
              </p>
            </Fragment>,
            <p key="ask">What should I start working on?</p>,
          ],
      parts: {
        bleed: true,
        primary: {
          label: picked === null ? 'Skip' : 'Start',
          quiet: picked === null,
          disabled: picked !== null && !firstJob.ready,
          run: finish,
        },
        field:
          question.kind === 'project' ? (
            <Select
              aria-label="Project"
              data-testid="onboarding-first-job-project"
              options={[
                ...projects.importable.map((candidate) => ({
                  value: candidate.id,
                  label: candidate.displayName,
                  maskInReplay: true,
                })),
                ...(projects.folderLimitReached
                  ? []
                  : [{ value: OTHER_PROJECT, label: 'Other…' }]),
              ]}
              value={firstJob.projectId}
              onValueChange={firstJob.chooseProject}
              disabled={projects.choosing}
            />
          ) : question.kind === 'text' ? (
            <TextInput
              autoFocus
              aria-label={question.label}
              data-testid="onboarding-first-job-answer"
              value={firstJob.answer}
              onChange={(event): void => firstJob.setAnswer(event.target.value)}
              placeholder={question.label}
            />
          ) : undefined,
        content: (
          <div
            data-testid="onboarding-first-job"
            data-job-set={choice?.set}
            className="flex min-h-0 flex-1 flex-col"
          >
            {choice !== null && (
              <RoleBubbles
                aria-label="First job"
                items={choice.jobs.map((job) => ({
                  id: job.id,
                  label: job.label,
                  icon: FIRST_JOB_ICONS[job.id],
                }))}
                selectedId={picked?.id ?? null}
                onChoose={firstJob.pick}
                tuning={FIRST_JOB_BUBBLES}
              />
            )}
          </div>
        ),
      },
    };
  }
  const chosen = projects.picked.size > 0;
  return {
    ...base,
    parts: {
      primary: {
        label: chosen ? 'Done' : 'Skip',
        quiet: !chosen,
        disabled: projects.choosing,
        run: finish,
      },
      content: (
        <OnboardingProjectList
          scan={projects.scan}
          projects={projects.projects}
          picked={projects.picked}
          adding={projects.adding}
          fresh={projects.fresh}
          onToggle={projects.toggle}
          allPicked={projects.allPicked}
          onToggleAll={projects.toggleAll}
          onRetry={projects.retry}
          onChooseFolder={(): void => void projects.chooseFolder()}
          folderLimitReached={projects.folderLimitReached}
        />
      ),
    },
  };
}
