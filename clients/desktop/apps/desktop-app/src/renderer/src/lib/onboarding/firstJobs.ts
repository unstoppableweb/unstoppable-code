/**
 * The first-run job step's jobs (CAN-10444): what each bubble says, what it
 * asks, and the message it hands to the Orchestrator. Every message asks the
 * bot to start the work somewhere else (a chat, a project task, a schedule,
 * a bot proposal) and report back, which is what its prompt is tuned for, so
 * the wording is sent exactly as written in the spec
 * (`docs/planning/2026-12-17-bot-first-onboarding/README.md`, Handoff).
 */

/**
 * Stable job ids, recorded in telemetry. They predate the current labels
 * (`tour_project` is Find quick wins), so rename a label, never an id.
 */
export type FirstJobId =
  | 'tour_project'
  | 'pull_requests'
  | 'developer_brief'
  | 'new_bot'
  | 'make_plan'
  | 'research'
  | 'general_brief'
  | 'small_tool'
  | 'something_else';

/** Which set the step showed: chosen once, when it opens. */
export type FirstJobSet = 'developer' | 'general';

/** The one thing a job asks before Start. */
export type FirstJobQuestion =
  | { readonly kind: 'none' }
  /** A project the scan found, or one chosen with Other…. */
  | { readonly kind: 'project' }
  /** A topic or a few words, in a one-line field. */
  | {
      readonly kind: 'text';
      /** The field's accessible name and placeholder. */
      readonly label: string;
    };

export interface FirstJob {
  readonly id: FirstJobId;
  /**
   * The bubble's label: a short request in the person's voice, verb first
   * ("Triage my PRs"), never a topic name. It must fit on one line in its
   * 130px bubble (the longest, "Research a topic", takes about 79% of it):
   * measure in the app before lengthening one.
   */
  readonly label: string;
  /** The bot's line on the card once the job is picked. */
  readonly line: string;
  readonly question: FirstJobQuestion;
  /**
   * The message the job sends, from the question's answer (the project's
   * name, the topic or the words; ignored by a job that asks nothing).
   */
  readonly message: (answer: string) => string;
}

/** The bot's line on the card before a job is picked. */
export const FIRST_JOB_REST_LINE = 'What should I start?';

const NO_QUESTION: FirstJobQuestion = { kind: 'none' };
const TOPIC: FirstJobQuestion = { kind: 'text', label: 'Which topic?' };

/**
 * An answer set inside a sentence: one line, with no end punctuation of its
 * own, so "Make me a bot for my inbox." never ends in two periods.
 */
function inSentence(answer: string): string {
  return answer
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?]+$/, '');
}

const JOBS: Readonly<Record<FirstJobId, FirstJob>> = {
  tour_project: {
    id: 'tour_project',
    label: 'Find quick wins',
    line: 'Which project? I’ll start a task there and tell you what I find.',
    question: { kind: 'project' },
    message: (project) =>
      `Tour ${inSentence(project)} and find three quick wins. Start it as a task in that project, tell me when it's done, then ask me once whether to repeat it every weekday at 9.`,
  },
  pull_requests: {
    id: 'pull_requests',
    label: 'Triage my PRs',
    line: 'I’ll go through them in a chat and tell you which need you first.',
    question: NO_QUESTION,
    message: () =>
      "Review my open pull requests on GitHub and tell me which need me first. Start it as a chat in Chats and tell me when it's done.",
  },
  developer_brief: {
    id: 'developer_brief',
    label: 'Brief me daily',
    line: 'I’ll set a schedule for every weekday at 9.',
    question: NO_QUESTION,
    message: () =>
      'Set up a schedule that briefs me on my GitHub pull requests, reviews and failing checks every weekday at 9.',
  },
  new_bot: {
    id: 'new_bot',
    label: 'Make me a bot',
    line: 'Tell me what it’s for and I’ll draft one for you to accept.',
    question: { kind: 'text', label: 'What is it for?' },
    message: (words) => `Make me a bot for ${inSentence(words)}.`,
  },
  make_plan: {
    id: 'make_plan',
    label: 'Plan from notes',
    line: 'I’ll open a chat for it. Paste your notes there.',
    question: NO_QUESTION,
    message: () =>
      'Start a chat in Chats that turns my notes into a plan, and open it so I can paste them in.',
  },
  research: {
    id: 'research',
    label: 'Research a topic',
    line: 'I’ll research it in a chat and tell you when it’s done. Which topic?',
    question: TOPIC,
    message: (topic) =>
      `Research ${inSentence(topic)} and write up what matters. Start it as a chat in Chats and tell me when it's done.`,
  },
  general_brief: {
    id: 'general_brief',
    label: 'Brief me daily',
    line: 'I’ll set a schedule for every weekday at 9. Which topic?',
    question: TOPIC,
    message: (topic) =>
      `Every weekday at 9, research ${inSentence(topic)} and send me a short brief.`,
  },
  small_tool: {
    id: 'small_tool',
    label: 'Build me a tool',
    line: 'I’ll start a new project and build it there. What should it do?',
    question: { kind: 'text', label: 'What should it do?' },
    message: (words) =>
      `Start a new project and build this small tool in it: ${inSentence(words)}. Tell me when it's done.`,
  },
  something_else: {
    id: 'something_else',
    label: 'Ask anything',
    line: 'Tell me in your own words.',
    question: { kind: 'text', label: 'What should I start?' },
    // The person's own words, sent as typed.
    message: (text) => text,
  },
};

/** The general set, in order: also what fills a short developer set. */
const GENERAL_JOBS: readonly FirstJobId[] = [
  'make_plan',
  'research',
  'general_brief',
  'small_tool',
];

/** How many jobs a set shows before Ask anything. */
const JOBS_PER_SET = 4;

/** What the machine says about the person, read when the step opens. */
export interface FirstJobSignals {
  /** The GitHub CLI is signed in. */
  readonly githubSignedIn: boolean;
  /** Repositories (`git` candidates) the first-run scan found. */
  readonly repositoryCount: number;
  /** The scan found a project the tour can be started in. */
  readonly projectFound: boolean;
}

export interface FirstJobChoice {
  readonly set: FirstJobSet;
  /** Four jobs, then Ask anything. */
  readonly jobs: readonly FirstJob[];
}

/**
 * The jobs the step offers. A developer (the GitHub CLI signed in, or a
 * repository found) gets the developer set: Find quick wins when a project
 * was found, Triage my PRs and Brief me daily when the GitHub CLI is signed
 * in, and Make me a bot. A developer set left with fewer than four is filled
 * from the general set, in its order. Everyone else gets the general set.
 */
export function chooseFirstJobs(signals: FirstJobSignals): FirstJobChoice {
  const developer = signals.githubSignedIn || signals.repositoryCount > 0;
  const picked: FirstJobId[] = developer
    ? [
        ...(signals.projectFound ? (['tour_project'] as const) : []),
        ...(signals.githubSignedIn
          ? (['pull_requests', 'developer_brief'] as const)
          : []),
        'new_bot',
      ]
    : [];
  for (const id of GENERAL_JOBS) {
    if (picked.length >= JOBS_PER_SET) break;
    // One daily brief: the developer's, when it is there.
    if (id === 'general_brief' && picked.includes('developer_brief')) continue;
    picked.push(id);
  }
  const shown: readonly FirstJobId[] = [...picked, 'something_else'];
  return {
    set: developer ? 'developer' : 'general',
    jobs: shown.map((id) => JOBS[id]),
  };
}

/** The answer a job's question needs before Start; none needs nothing. */
export function firstJobAnswered(job: FirstJob, answer: string): boolean {
  return job.question.kind === 'none' || answer.trim() !== '';
}
