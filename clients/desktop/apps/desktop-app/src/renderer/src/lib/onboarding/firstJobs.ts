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

export type FirstJobSet = 'developer' | 'general';

export type FirstJobQuestion =
  | { readonly kind: 'none' }
  | { readonly kind: 'project' }
  | {
      readonly kind: 'text';
      readonly label: string;
    };

export interface FirstJob {
  readonly id: FirstJobId;
  readonly label: string;
  readonly line: string;
  readonly question: FirstJobQuestion;
  readonly message: (answer: string) => string;
}

export const FIRST_JOB_REST_LINE = 'What should I start?';

const NO_QUESTION: FirstJobQuestion = { kind: 'none' };
const TOPIC: FirstJobQuestion = { kind: 'text', label: 'Which topic?' };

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
    message: (text) => text,
  },
};

const GENERAL_JOBS: readonly FirstJobId[] = [
  'make_plan',
  'research',
  'general_brief',
  'small_tool',
];

const JOBS_PER_SET = 4;

export interface FirstJobSignals {
  readonly githubSignedIn: boolean;
  readonly repositoryCount: number;
  readonly projectFound: boolean;
}

export interface FirstJobChoice {
  readonly set: FirstJobSet;
  readonly jobs: readonly FirstJob[];
}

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
    if (id === 'general_brief' && picked.includes('developer_brief')) continue;
    picked.push(id);
  }
  const shown: readonly FirstJobId[] = [...picked, 'something_else'];
  return {
    set: developer ? 'developer' : 'general',
    jobs: shown.map((id) => JOBS[id]),
  };
}

export function firstJobAnswered(job: FirstJob, answer: string): boolean {
  return job.question.kind === 'none' || answer.trim() !== '';
}
