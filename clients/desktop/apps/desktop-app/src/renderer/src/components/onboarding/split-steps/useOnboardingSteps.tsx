import { useId, useRef, useState, type JSX, type ReactNode } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { PreferencesSavePatch } from '@canopy/desktop-shared/types';
import type { ProfileRoleId } from '@canopy/protocol/plugin-catalog';
import {
  FieldError,
  OnboardingDataChoices,
  OnboardingProjectList,
  OnboardingWelcomeScene,
  RoleBubbles,
  TextInput,
  type OnboardingDirection,
  type OnboardingStepView,
} from '@canopy/ui-shared/components';
import {
  BarChart4BarsIcon,
  CodeIcon,
  KanbanIcon,
  MoreHorizontalIcon,
  PencilIcon,
  RocketLaunchIcon,
  TargetIcon,
  WrenchIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { brand } from '@/lib/brand';
import {
  useConsentDataChoices,
  type ConsentDataChoicesSeed,
} from '../useConsentDataChoices';
import { OnboardingAgents } from './OnboardingAgents';
import { useOnboardingGatewayDraftStore } from './onboardingGatewayDraft';
import { OnboardingTerms, OnboardingWelcomePoints } from './OnboardingTerms';
import type { OnboardingProjects } from './useOnboardingProjects';

/** Every step the flow has, in order. */
const ALL_ONBOARDING_STEPS = ['welcome', 'role', 'agents', 'projects'] as const;
export type OnboardingStepId = (typeof ALL_ONBOARDING_STEPS)[number];

/**
 * The role step ("Choose your role") is left out for now: the flow goes from
 * the welcome step to the agents. Its screen and its save are kept; set this
 * to true to show it again.
 */
const SHOW_ROLE_STEP: boolean = false;

/** The steps the flow shows, in order. */
export const ONBOARDING_STEPS: readonly OnboardingStepId[] =
  ALL_ONBOARDING_STEPS.filter((id) => SHOW_ROLE_STEP || id !== 'role');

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
  projects: {
    title: 'Import your projects',
    description: 'Folders stay where they are, and nothing runs until you ask.',
  },
};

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
  readonly go: (next: OnboardingStepId, way: OnboardingDirection) => void;
  /** Close the flow; the picked projects are added after it closes. */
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
  const [gatewaySaving, setGatewaySaving] = useState(false);
  const [roleSave, setRoleSave] = useState<'idle' | 'saving' | 'failed'>(
    'idle',
  );
  const index = ONBOARDING_STEPS.indexOf(step);
  // The step on screen now, for work that finishes later (the role save):
  // it moves on only if the person is still where it started.
  const current = useRef(step);
  current.current = step;
  // The role on screen now, so a save that finishes after it changed keeps
  // the step for the person to press Next again.
  const draft = useRef({ role, roleDetail });
  draft.current = { role, roleDetail };
  const forward = (): void => {
    const next = ONBOARDING_STEPS[index + 1];
    if (next) go(next, 'forward');
  };
  const back = (): void => {
    const previous = ONBOARDING_STEPS[index - 1];
    if (previous) go(previous, 'back');
  };
  const base = {
    key: step,
    // The dots count the steps after the welcome, which shows none: the
    // first one after it is the first dot.
    index: Math.max(index - 1, 0),
    count: ONBOARDING_STEPS.length - 1,
    mark,
    ...STEP_COPY[step],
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
  if (step === 'agents')
    return {
      ...base,
      parts: {
        primary: {
          label: 'Next',
          disabled: gatewaySaving,
          // A gateway connected with models chosen is saved first, as its
          // own Save would; a failed save keeps the step, with the setup's
          // error, for Next to try again.
          run: (): void => {
            const save = useOnboardingGatewayDraftStore.getState().save;
            if (save === null) {
              forward();
              return;
            }
            setGatewaySaving(true);
            void save().then(
              (saved): void => {
                setGatewaySaving(false);
                if (saved && current.current === 'agents') forward();
              },
              (error: unknown): void => {
                reportClientAppError(error);
                setGatewaySaving(false);
              },
            );
          },
        },
        content: <OnboardingAgents />,
      },
    };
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
          onChooseFolder={projects.chooseFolder}
          folderLimitReached={projects.folderLimitReached}
        />
      ),
    },
  };
}
