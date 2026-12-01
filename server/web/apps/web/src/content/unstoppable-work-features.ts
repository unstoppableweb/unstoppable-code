import type { HomeFeatureId } from './unstoppable-home-feature-order';

/** Audience-specific copy; layout, artwork, and reading-position behavior stay shared. */
export const WORK_FRONTIER_COPY = [
  {
    title: 'Bring your own agents & tools',
    body: 'Bring Claude and ChatGPT together with the tools your team already uses. Connect your files, messages, and business apps so agents have the context to get to work.',
  },
  {
    title: 'Parallelize with ease',
    body: 'Delegate research, analysis, writing, and follow-up to agents working side by side. Each task keeps its own conversation, files, and browser tabs so you stay organized.',
  },
  {
    title: 'Automate your everyday work',
    body: 'Turn recurring research, reports, and reviews into repeatable workflows. Chain together prompts and schedule agents to handle the routine steps for you.',
  },
  {
    title: 'Optimize costs, skills, & reliability',
    body: 'Give your team shared instructions and reusable skills. Set access to agents and connected tools, monitor usage, and review results in one workspace.',
  },
] as const;

export const WORK_FEATURE_COPY = {
  tools: {
    headline: ['Let agents handle the busywork on the web'],
    body: 'Give agents websites to research, details to collect, and forms to fill in, using context from your other tasks and connected tools. The browser is built into your workspace, so you can follow their actions without interrupting your own work.',
  },
  review: {
    headline: ['Multi-agent workflows for research, reports & more'],
    body: 'Have Claude and ChatGPT draft, review, and refine work together. Build repeatable workflows for research, analysis, writing, and follow-up with schedules, prompts, and shared instructions.',
  },
  import: {
    headline: ['Keep your memory, tools, & history together'],
    body: 'Keep preferences, connected tools, and past work in one workspace. Move between Claude and ChatGPT without rebuilding the context you have gathered for each task.',
  },
  memory: {
    headline: ['Continuously improve with shared team memory'],
    body: 'Keep plans, reports, summaries, and key decisions in one durable project context that every agent and teammate can access. Give new tasks the background they need without explaining everything again.',
  },
} as const;

export const WORK_DELIVERABLE_FEATURES = {
  'sheets-slides': {
    headline: ['Build polished sheets and slides'],
    body: 'Use productivity tools to turn a brief or connected data into analyses, charts, and presentations. Refine formulas, layouts, speaker notes, and source links in one workspace.',
    graphic: 'sheets',
  },
  'talk-to-data': {
    headline: ['Turn questions into answers from your business data'],
    body: 'Use AI for business analysis by connecting spreadsheets, databases, and the tools your team relies on. Trace answers back to their sources and turn findings into a report.',
    graphic: 'data',
  },
} as const;

type WorkFeatureId =
  | Exclude<HomeFeatureId, 'ship'>
  | keyof typeof WORK_DELIVERABLE_FEATURES;
export const WORK_FEATURE_ORDER = [
  'tools',
  'talk-to-data',
  'sheets-slides',
  'mobile',
  'review',
  'import',
  'memory',
  'privacy',
] as const satisfies readonly WorkFeatureId[];

export const WORK_MOBILE_BODY =
  'Check progress, answer your agents’ questions, and review finished work from your phone. Remote Control keeps your tasks moving while your computer stays online.';
