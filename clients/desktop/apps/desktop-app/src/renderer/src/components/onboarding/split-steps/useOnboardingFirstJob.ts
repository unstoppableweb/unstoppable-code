import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  startClientOperation,
  succeedClientOperation,
} from '@canopy/desktop-instrumentation/client';
import { useGitHubCliStatus } from '@/hooks/useGitHubCliStatus';
import {
  chooseFirstJobs,
  firstJobAnswered,
  type FirstJob,
  type FirstJobChoice,
  type FirstJobId,
} from '@/lib/onboarding/firstJobs';
import type { FirstJobHandoff } from './firstJobHandoff';
import type { OnboardingProjects } from './useOnboardingProjects';

const VIEW = 'canopy.onboarding_first_job_view';
const SUBMIT = 'canopy.onboarding_first_job_submit';

/**
 * How long the step waits, once open, for the GitHub CLI and the project
 * search to answer before it chooses its jobs with what it knows. The search
 * usually answered long before; the bubbles' entrance hides the wait.
 */
const SIGNALS_WAIT_MS = 1500;

/** The project question's choice that opens the folder chooser. */
export const OTHER_PROJECT = 'other';

export interface OnboardingFirstJob {
  /** The jobs the step shows, or `null` until they are chosen. */
  readonly choice: FirstJobChoice | null;
  readonly picked: FirstJob | null;
  readonly pick: (id: string | null) => void;
  /** The picked job's text answer (a topic, a few words, the request). */
  readonly answer: string;
  readonly setAnswer: (text: string) => void;
  /** The tour's project: one the search found, or one chosen with Other…. */
  readonly projectId: string | null;
  readonly chooseProject: (id: string) => void;
  /** Start can be pressed: the picked job's question is answered. */
  readonly ready: boolean;
  /**
   * What the app does once the dialog closes, from the step as it is: the
   * picked job, or Skip with nothing picked. Sends the submit event.
   */
  readonly submit: () => FirstJobHandoff;
}

/**
 * The first-job step's state (CAN-10444). Its jobs are chosen once, when it
 * first opens, from the GitHub CLI's sign-in and the first-run project
 * search, so a late answer never swaps the bubbles under the person.
 *
 * @param enabled The bot steps show: the GitHub CLI is asked from then on,
 *   so it has answered by the time the step opens.
 * @param showing The step is on screen.
 */
export function useOnboardingFirstJob(
  enabled: boolean,
  showing: boolean,
  projects: OnboardingProjects,
): OnboardingFirstJob {
  const github = useGitHubCliStatus(0, enabled);
  const [choice, setChoice] = useState<FirstJobChoice | null>(null);
  const [pickedId, setPickedId] = useState<FirstJobId | null>(null);
  const [answers, setAnswers] = useState<
    Readonly<Partial<Record<FirstJobId, string>>>
  >({});
  const [chosenProject, setChosenProject] = useState<string | null>(null);
  const githubSignedIn = github?.authenticated === true;
  const signals = {
    githubSignedIn,
    repositoryCount: projects.repositoryCount,
    projectFound: projects.importable.length > 0,
  };
  // Read by the choice below when it is made, from an effect or a timer.
  const latestSignals = useRef(signals);
  useLayoutEffect(() => {
    latestSignals.current = signals;
  });
  const signalsKnown = github !== null && projects.searched;

  useEffect(() => {
    if (!showing || choice !== null) return undefined;
    if (signalsKnown) {
      setChoice(chooseFirstJobs(latestSignals.current));
      return undefined;
    }
    const timer = window.setTimeout((): void => {
      setChoice(chooseFirstJobs(latestSignals.current));
    }, SIGNALS_WAIT_MS);
    return (): void => window.clearTimeout(timer);
  }, [showing, choice, signalsKnown]);

  // Each time the step opens with its jobs.
  const jobSet = choice?.set ?? null;
  useEffect(() => {
    if (!showing || jobSet === null) return;
    const { githubSignedIn: signedIn, repositoryCount } = latestSignals.current;
    const context = {
      job_set: jobSet,
      is_github_authenticated: signedIn,
      repository_count: repositoryCount,
    };
    startClientOperation(VIEW, { context });
    succeedClientOperation(VIEW, { context });
  }, [showing, jobSet]);

  const picked = choice?.jobs.find((job) => job.id === pickedId) ?? null;
  // The project question starts on the most recent project found. A project
  // the person chose stays chosen; if a later search drops it, nothing is
  // chosen and Start waits, rather than the tour moving to another project.
  const projectId =
    chosenProject === null
      ? (projects.importable[0]?.id ?? null)
      : (projects.importable.find((candidate) => candidate.id === chosenProject)
          ?.id ?? null);
  const projectName =
    projects.importable.find((candidate) => candidate.id === projectId)
      ?.displayName ?? '';
  const answer =
    picked === null
      ? ''
      : picked.question.kind === 'project'
        ? projectName
        : (answers[picked.id] ?? '');
  const ready =
    picked !== null &&
    firstJobAnswered(picked, answer) &&
    // Not while a folder chosen with Other… is searched.
    !(picked.question.kind === 'project' && projects.choosing);

  return {
    choice,
    picked,
    pick: (id): void => {
      setPickedId(choice?.jobs.find((job) => job.id === id)?.id ?? null);
    },
    answer,
    setAnswer: (text): void => {
      if (picked === null || picked.question.kind !== 'text') return;
      const id = picked.id;
      setAnswers((current) => ({ ...current, [id]: text }));
    },
    projectId,
    chooseProject: (id): void => {
      if (id !== OTHER_PROJECT) {
        setChosenProject(id);
        return;
      }
      void projects.chooseFolder().then((chosen): void => {
        if (chosen !== null) setChosenProject(chosen);
      });
    },
    ready,
    submit: (): FirstJobHandoff => {
      const set = choice?.set ?? 'general';
      const job = ready ? picked : null;
      const context = {
        ...(job === null ? {} : { job_id: job.id }),
        job_set: set,
        has_custom_text: job?.question.kind === 'text',
        is_skipped: job === null,
      };
      startClientOperation(SUBMIT, { context });
      succeedClientOperation(SUBMIT, { context });
      const tour = job?.question.kind === 'project' ? projectId : null;
      return {
        jobId: job?.id ?? null,
        jobSet: set,
        message: job === null ? '' : job.message(answer),
        finish: projects.finish(tour),
      };
    },
  };
}
