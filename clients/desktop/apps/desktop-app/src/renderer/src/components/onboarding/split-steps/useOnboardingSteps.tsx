import { useId, useRef, useState, type JSX, type ReactNode } from 'react';
import { BOT_NAME_MAX_LENGTH } from '@canopy/protocol/canopy-core/core';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol/ui-labels';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { PreferencesSavePatch } from '@canopy/desktop-shared/types';
import type { ProfileRoleId } from '@canopy/protocol/plugin-catalog';
import {
  Button,
  FieldError,
  OnboardingBotIdentity,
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
import { brand } from '@/lib/brand';
import { generateDesktopBotAvatar } from '@/lib/bots/desktop-bots-client';
import {
  FIRST_JOB_REST_LINE,
  type FirstJobId,
} from '@/lib/onboarding/firstJobs';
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

/** Every step the flow has, in order. */
const ALL_ONBOARDING_STEPS = [
  'welcome',
  'role',
  'agents',
  'bot',
  'job',
  'projects',
] as const;
export type OnboardingStepId = (typeof ALL_ONBOARDING_STEPS)[number];

/**
 * The role step ("Choose your role") is left out for now: the flow goes from
 * the welcome step to the agents. Its screen and its save are kept; set this
 * to true to show it again.
 */
const SHOW_ROLE_STEP: boolean = false;

/**
 * Every step the flow can show, in order. The bot steps ("Make it yours",
 * CAN-10443, and the first job, CAN-10444) show only when the account step
 * decides they do (`onboardingSteps`).
 */
export const ONBOARDING_STEPS: readonly OnboardingStepId[] =
  ALL_ONBOARDING_STEPS.filter((id) => SHOW_ROLE_STEP || id !== 'role');

/**
 * The steps this run shows: today's three, ending with the projects, or the
 * bot steps, where the first job takes the projects' place.
 */
export function onboardingSteps(
  botSteps: boolean,
): readonly OnboardingStepId[] {
  return ONBOARDING_STEPS.filter((id) =>
    botSteps ? id !== 'projects' : id !== 'bot' && id !== 'job',
  );
}

/**
 * The first-job step's bubbles: livelier than the picker's own idle (the
 * bubbles wander about 10 to 20 px/s and the group turns slowly), and they
 * bloom out of the middle one after another over about three seconds. The
 * numbers are the storyboard sketch's
 * (`docs/planning/2026-12-17-bot-first-onboarding/storyboard.html`).
 */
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

/**
 * Whether the stored data choices are known yet: `loading` while they are
 * read, `unknown` when they could not be read at all.
 */
export type OnboardingDataChoicesState = 'loading' | 'ready' | 'unknown';

/**
 * The role step's bubbles: one short word each, so a label stays on one
 * line. The product's own names (`PROFILE_ROLE_LABELS`) are too long for a
 * bubble.
 */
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

/** The steps' titles and lines: a verb and what it acts on. */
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
    // Says why an agent matters and what each way of paying gets you; the
    // shared intro (agentConnectionsIntro) stays on the other surfaces.
    description:
      'Agents read your code, make changes and run commands for you. Use a Claude or Codex subscription you already pay for at no extra cost, or pay as you go with AI Credits.',
  },
  bot: {
    title: ORCHESTRATOR_LABEL,
    // The bot's own words: it says what it is for and asks for a name.
    description: 'Hi. I run things for you here. What should I go by?',
  },
  job: {
    title: ORCHESTRATOR_LABEL,
    description: FIRST_JOB_REST_LINE,
  },
  projects: {
    title: 'Import your projects',
    description: 'Folders stay where they are, and nothing runs until you ask.',
  },
};

/**
 * The account step's copy when the bot step follows it (CAN-10443): "agent"
 * beside the bot on the next screen would read as two names for one thing,
 * and the step is about how the bot and chats are paid for. Without the bot
 * step it keeps today's copy (`STEP_COPY.agents`).
 */
const ACCOUNT_STEP_COPY = {
  title: 'Connect an account',
  description:
    'Your bot and your chats run on an AI account. Use a Claude or Codex subscription you already pay for at no extra cost, or pay as you go with AI Credits.',
} as const;

/** What the account step's Next waits for: the gateway's models, or the bot. */
export type OnboardingAccountWait = 'gateway' | 'bot';

/** Why a wait failed: what it waited for, or the account changed under it. */
export type OnboardingAccountFailure = OnboardingAccountWait | 'account';

/** The account step's foot while Next waits. */
const ACCOUNT_WAITING_COPY: Readonly<Record<OnboardingAccountWait, string>> = {
  gateway: 'Loading your gateway’s models…',
  bot: 'Getting your bot ready…',
};

/** The account step's foot when the wait failed. */
const ACCOUNT_FAILED_COPY: Readonly<Record<OnboardingAccountFailure, string>> =
  {
    gateway: 'Couldn’t load your gateway’s models.',
    bot: 'Couldn’t get your bot ready.',
    account: 'Your account changed while this was loading.',
  };

/**
 * The account step's Next past the gateway's save, owned by the host: it
 * decides the bot steps once their facts are in (`SplitStepOnboardingHost`).
 * `waiting` keeps the step with Next off; `failed` says the facts didn't
 * come, with Try again and a way on without the bot.
 */
export interface OnboardingAccountNext {
  readonly status:
    | { readonly kind: 'idle' }
    | { readonly kind: 'waiting'; readonly waitingFor: OnboardingAccountWait }
    | { readonly kind: 'failed'; readonly reason: OnboardingAccountFailure };
  /** Decide and move on; `gatewaySaved` when this press saved a gateway. */
  readonly run: (gatewaySaved: boolean) => void;
  /** Go on to the projects, without the bot steps. */
  readonly skip: () => void;
}

/** An action in the account step's foot, in a link's look. */
function footAction(label: string, run: () => void): ReactNode {
  return (
    <Button variant="link" onClick={run}>
      {label}
    </Button>
  );
}

/** Save the chosen role as Settings does (`ProfileRoleSection`). */
async function saveRole(role: ProfileRoleId, detail: string): Promise<void> {
  await window.api.savePreferences({
    profileRole: role,
    profileRoles: [role],
    profileRoleDetail: role === 'other' ? detail.trim() : '',
  });
}

/**
 * The view of the step that is open: its copy, its content and its
 * actions. Step 2 lists the agents, each connecting in its own row; step 3
 * the projects found, to pick from.
 */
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
  /** The steps this run shows (`onboardingSteps`). */
  readonly steps: readonly OnboardingStepId[];
  /**
   * Decides, once the account step's Next is pressed and the bot steps'
   * facts are in, whether the bot step follows, and moves on.
   */
  readonly accountNext: OnboardingAccountNext;
  /** The bot step's name and avatar (`useOnboardingBotIdentity`). */
  readonly bot: BotIdentity;
  /** The first-job step's jobs and answer (`useOnboardingFirstJob`). */
  readonly firstJob: OnboardingFirstJob;
  readonly go: (next: OnboardingStepId, way: OnboardingDirection) => void;
  /**
   * Close the flow; the picked projects are added, or the first job handed
   * to the bot, after it closes.
   */
  readonly finish: () => void;
  readonly projects: OnboardingProjects;
  /**
   * Records agreement to the terms, with the data choices in the same save,
   * while it is still owed: the first step's button is the agreement, so it
   * runs before the flow moves on.
   */
  readonly acceptTerms: ((patch: PreferencesSavePatch) => Promise<void>) | null;
  /** The stored data choices the first step's switches start from. */
  readonly dataChoicesSeed: ConsentDataChoicesSeed | null;
  /**
   * The switches and Get started wait for the stored choices, so a default
   * is never saved over a stored opt-out. Choices that could not be read
   * are not asked and not saved: the terms are recorded alone.
   */
  readonly dataChoicesState: OnboardingDataChoicesState;
  /**
   * The first step asks the sharing choices: false when a screen before the
   * flow already took them with the terms.
   */
  readonly showDataChoices: boolean;
  readonly mark: ReactNode;
}): OnboardingStepView {
  // Kept for the whole flow, so Back to the first step finds them as left.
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
  // The step on screen now, for work that finishes later (the role save):
  // it moves on only if the person is still where it started.
  const current = useRef(step);
  current.current = step;
  // The role on screen now, so a save that finishes after it changed keeps
  // the step for the person to press Next again.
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
    // The dots count the steps after the welcome, which shows none: the
    // first one after it is the first dot.
    index: Math.max(index - 1, 0),
    count: steps.length - 1,
    mark,
    ...(step === 'agents' && steps.includes('bot')
      ? ACCOUNT_STEP_COPY
      : STEP_COPY[step]),
    back: index > 0 ? { label: 'Back', run: back } : undefined,
  };
  if (step === 'welcome')
    return {
      ...base,
      detail: choicesShown ? (
        // "What you share" (the Welcome gate's card) as two more points of
        // the same list, each with its switch, saved with the terms when Get
        // started is pressed. Names only: what each covers, flow by flow, is
        // in Settings → Privacy. The list runs to the card's 32px inset,
        // past the title's column, so the switches sit where the card's
        // other edges do.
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
      // The terms sit at the foot of the first step's card (they were a
      // screen of their own); its button is the agreement.
      foot: <OnboardingTerms error={termsError} />,
      parts: {
        bleed: true,
        intro: true,
        primary: {
          label: 'Get started',
          // One save at a time: a second press while it runs does nothing.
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
                    // Terms already recorded (back on this step, or a
                    // replay): only a group changed here is saved, so one
                    // left alone keeps what is stored now, which Settings
                    // may have changed since.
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
                // Only from the welcome step, if the person is still there.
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
      // A role that couldn't be saved keeps the step, with Next to try again.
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
        // The bubbles have no card to hold Other's detail, so it sits in
        // the actions' row.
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
      // While Next waits for the bot steps' facts, and if they don't come.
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
          // A gateway connected with models chosen is saved first, as its
          // own Save would; a failed save keeps the step, with the setup's
          // error, for Next to try again. The host then decides the bot
          // step once, when the facts it needs are in, so a gateway
          // connected on this step counts.
          run: next,
        },
        content: <OnboardingAgents />,
      },
    };
  }
  if (step === 'bot')
    return {
      ...base,
      // The bot's avatar is the mark, its name the title, and its line the
      // description. The name is typed by the person: replay masks it.
      mark: <BotGlyph value={bot.glyph} size="lg" />,
      title: bot.shownName,
      privateTitle: true,
      subtitle: `Your ${ORCHESTRATOR_LABEL}`,
      parts: {
        // A failed save keeps the step, with its error under the field, for
        // Next to try again.
        primary: {
          label: 'Next',
          disabled: bot.busy,
          run: (): void => {
            if (bot.busy) return;
            void bot.submit().then(
              (saved): void => {
                if (saved && current.current === 'bot') forward();
              },
              (error: unknown): void => {
                reportClientAppError(error);
              },
            );
          },
        },
        content: (
          <OnboardingBotIdentity
            rootRef={bot.rootRef}
            theme={bot.theme}
            name={bot.field}
            onNameChange={bot.setName}
            nameMaxLength={BOT_NAME_MAX_LENGTH}
            error={bot.error}
            suggestions={bot.suggestions}
            tileSeeds={bot.tileSeeds}
            selectedTile={bot.selectedTile}
            onSelectTile={bot.selectTile}
            onShuffle={bot.shuffle}
            generateAvatar={generateDesktopBotAvatar}
            onUseGenerated={bot.applyGenerated}
            disabled={bot.saving}
          />
        ),
      },
    };
  if (step === 'job') {
    const { choice, picked } = firstJob;
    const question = picked?.question ?? { kind: 'none' };
    return {
      ...base,
      // The card is the bot's, as on the step before: its line says where
      // the picked job will land.
      mark: <BotGlyph value={bot.glyph} size="lg" />,
      title: bot.shownName,
      privateTitle: true,
      subtitle: `Your ${ORCHESTRATOR_LABEL}`,
      description: picked?.line ?? FIRST_JOB_REST_LINE,
      parts: {
        bleed: true,
        // Skip finishes with nothing sent; Start waits for the answer.
        primary: {
          label: picked === null ? 'Skip' : 'Start',
          quiet: picked === null,
          disabled: picked !== null && !firstJob.ready,
          run: finish,
        },
        // The job's one question, beside the action.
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
                // Not once as many folders are chosen as a search checks.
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
      // Done closes the dialog at once; the projects are added in the app,
      // each an "Adding…" row in the sidebar until its own row arrives.
      primary: {
        label: chosen ? 'Done' : 'Skip',
        quiet: !chosen,
        // Not while a folder is chosen or checked: it would be left out.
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
