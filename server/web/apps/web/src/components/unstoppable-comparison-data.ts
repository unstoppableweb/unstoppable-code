/**
 * Comparison table rows and FAQ copy shared by the homepage sections and the
 * /code and /work landings, so the claims live in exactly one place.
 */
export type ComparisonValue = boolean | 'partial' | 'unknown';
export type ComparisonRow = {
  label: string;
  values: readonly ComparisonValue[];
  /** Rates or other precise comparison data replace boolean glyphs. */
  cellText?: readonly string[];
  /** Qualifications are exposed on each mark, not hidden in maintainer notes. */
  notes?: readonly (string | undefined)[];
  sources?: readonly string[];
};

/**
 * Date the competitor capability claims below were last verified against the
 * competing products' own public documentation.
 *
 * MAINTAINER CONTRACT: `COMPARISON_ROWS` and `WORK_COMPARISON_ROWS` make
 * specific, named comparative advertising claims. Those claims require
 * substantiation and go stale silently as competitors ship. Whenever a row is
 * added or a value flipped, re-verify EVERY row against first-party sources and
 * bump this date in the same change. The date is rendered next to the table so
 * readers can judge how current it is.
 */
export const COMPARISON_VERIFIED_ON = 'October 1, 2026';
/** Most general-work claims retain their earlier audit; affiliate row notes are dated. */
export const WORK_COMPARISON_VERIFIED_ON = 'September 2026';

export const COMPARISON_ROWS: readonly ComparisonRow[] = [
  {
    label: 'Deterministic workflows orchestrating Codex and Claude',
    values: [true, 'unknown', 'partial', 'partial'],
    notes: [
      undefined,
      'Cursor documents automations, but a deterministic workflow across external Codex and Claude CLIs was not verified.',
      'Experimental task dependencies, supervised workers, and decision gates; not a confirmed equivalent workflow builder.',
      'Multiple provider tabs and API orchestration; a deterministic cross-provider workflow builder was not verified.',
    ],
    sources: [
      'https://cursor.com/docs/cloud-agent/automations',
      'https://www.onorca.dev/docs/cli/orchestration',
      'https://www.conductor.build/docs/concepts/agent-modes',
    ],
  },
  {
    label: 'Plugin, skill, & memory sync across providers',
    values: [true, 'partial', 'partial', 'partial'],
    notes: [
      undefined,
      'Imports third-party configuration; ongoing bidirectional sync across providers was not verified.',
      'Supports skills, MCP, and provider memory files; cross-provider memory sync was not verified.',
      'Reuses skills and configures MCP per provider; automatic cross-provider memory sync was not verified.',
    ],
    sources: [
      'https://prod.cursor.com/docs/reference/third-party-hooks',
      'https://www.onorca.dev/docs/agents/hooks-memory',
      'https://www.onorca.dev/docs/cli/skills',
      'https://www.conductor.build/docs/guides/configure-mcp-servers',
      'https://www.conductor.build/docs/concepts/agent-modes',
    ],
  },
  {
    label: 'Multi-repo PR support',
    values: [true, true, 'partial', 'partial'],
    notes: [
      undefined,
      'Multi-repo cloud environments can open PRs in each changed repository.',
      'Groups repositories into folder workspaces with one selected task-source repository; coordinated PR handling across the group was not verified.',
      'Links workspaces for cross-repository edits; a coordinated multi-repo PR workflow was not verified.',
    ],
    sources: [
      'https://cursor.com/docs/cloud-agent/setup',
      'https://www.onorca.dev/docs/model/worktrees',
      'https://www.conductor.build/docs/guides/repositories/linking-multiple-directories',
    ],
  },
  {
    label: 'Remote control and mobile app',
    values: [true, true, true, true],
    notes: [
      undefined,
      'Native iOS app controls local and cloud agents; Android is planned.',
      'Mobile companion connects to local or remote Orca runtimes.',
      'The current homepage links a published iOS app for monitoring and managing workspaces; no Android app was verified.',
    ],
    sources: [
      'https://prod.cursor.com/docs/cloud-agent/mobile',
      'https://www.onorca.dev/docs/mobile',
      'https://apps.apple.com/us/app/conductor-build/id6791228564',
    ],
  },
  {
    label: 'Team cost and usage dashboard',
    values: [true, true, 'partial', 'partial'],
    notes: [
      undefined,
      'Team and Enterprise usage analytics with spending controls.',
      'Per-account usage and rate-limit tracking; a centralized team spending dashboard was not verified.',
      'Centralized team billing; a per-agent team cost and usage dashboard was not verified.',
    ],
    sources: [
      'https://cursor.com/docs/account/teams/analytics',
      'https://prod.cursor.com/help/account-and-billing/spend-limits',
      'https://www.onorca.dev/docs/agents/usage-tracking',
      'https://www.conductor.build/docs/cloud/faq',
    ],
  },
  {
    label: 'Bring your own subscription',
    values: [true, 'unknown', true, true],
    notes: [
      undefined,
      'Bring-your-own API keys are documented; Claude Code or Codex subscription authentication was not publicly verified.',
    ],
    sources: [
      'https://cursor.com/help/models-and-usage/api-keys',
      'https://www.onorca.dev/docs',
      'https://www.conductor.build/docs/reference/harnesses',
    ],
  },
  {
    label: 'macOS and Windows',
    values: [true, true, true, false],
    notes: [
      undefined,
      undefined,
      undefined,
      'The desktop download and local setup target macOS; cloud access is browser-based.',
    ],
    sources: [
      'https://cursor.com/docs/get-started/quickstart',
      'https://www.onorca.dev/docs',
      'https://www.conductor.build/',
    ],
  },
  {
    label: 'Cloud agents',
    values: [true, true, 'partial', true],
    notes: [
      undefined,
      undefined,
      'Runs on SSH machines, self-hosted servers, or cloud accounts you control; not vendor-hosted compute.',
      'Hosted cloud workspaces on eligible paid plans.',
    ],
    sources: [
      'https://cursor.com/docs/cloud-agent',
      'https://www.onorca.dev/docs',
      'https://www.conductor.build/docs/cloud/faq',
    ],
  },
  {
    label: 'Native chat interface',
    values: [true, true, 'partial', true],
    notes: [
      undefined,
      undefined,
      'Experimental structured native chat for eligible local Claude and Codex sessions; remote sessions remain terminal-backed.',
    ],
    sources: [
      'https://cursor.com/docs/get-started/quickstart',
      'https://www.onorca.dev/docs/agents/native-chat',
      'https://www.conductor.build/docs/concepts/workflow',
    ],
  },
] as const;

export const WORK_COMPARISON_ROWS: readonly ComparisonRow[] = [
  {
    label: 'Switch AI providers for the best cost efficiency',
    values: [true, false, false],
  },
  {
    label: 'Have ChatGPT and Claude collaborate on difficult tasks',
    values: [true, false, false],
  },
  {
    label: 'Portable data and workflows without vendor lock-in',
    values: [true, false, false],
  },
  {
    label: 'Price-competitive third-party models',
    values: [true, false, false],
  },
  {
    label: 'Affiliate revenue share',
    values: [true, 'unknown', 'unknown'],
    cellText: ['10% for 1 year', 'No public rate', 'No public rate'],
    notes: [
      'Unstoppable partner terms confirmed by the product owner on October 1, 2026: 10% revenue share for one year.',
      'No public ChatGPT affiliate revenue-share percentage was verified on October 1, 2026. This is not a claim that private partner arrangements do not exist.',
      'Anthropic publishes its Claude Partner Network, but no public Claude Cowork affiliate revenue-share percentage was verified on October 1, 2026.',
    ],
    sources: [
      'https://openai.com/policies/',
      'https://www.anthropic.com/news/claude-partner-network',
    ],
  },
  { label: 'Integrated browser', values: [true, true, false] },
  {
    label: 'Hand off work and get deliverables back',
    values: [true, true, true],
  },
  { label: 'Connect all your tools', values: [true, true, true] },
  { label: 'Cloud and local agents', values: [true, true, true] },
] as const;

/**
 * The cost answer (CAN-3926). Unconditional, like the hero offer: app features
 * are free for signed-in users, so the copy no longer advertises a trial or
 * plan prices. It must still be honest about AI usage, which is never
 * unlimited: agents run on a bring-your-own subscription or on purchased AI
 * credits (CAN-4770).
 */
const COST_ANSWER =
  'Every app feature is free when you sign in, with no subscription required. Bring your own Claude or ChatGPT subscription to run agents on a plan you already have, or buy AI credits whenever you need them.';

/**
 * FAQ copy, parameterized on the hosting brand's product name (CLAUDE.md
 * forbids a literal one in shared surfaces).
 */
export function faqItems(
  productName: string,
  {
    includePricing = true,
  }: {
    /** Whether to include the cost question. */
    includePricing?: boolean;
  } = {},
): readonly { question: string; answer: string }[] {
  const pricing = includePricing
    ? [
        {
          question: `How much does ${productName} cost?`,
          answer: COST_ANSWER,
        },
      ]
    : [];
  return [
    {
      question: 'Do I lose my terminal setup?',
      answer: `No. Use the chat view, or switch a Claude chat to terminal mode, which runs Claude Code's own TUI with your settings and hooks. Pick whichever suits how you work; you can also open a terminal in any worktree.`,
    },
    {
      question: 'What happens to my sessions when I quit or restart?',
      answer: `Your chats and history come back when you reopen the app. A local agent that was mid-task stops when you quit; reopen the app and resume it with one click. Use web agents for work that has to keep going.`,
    },
    {
      question: 'Do I have to use your agent or can I bring my own?',
      answer: `You can bring your own. Run Codex, Claude Code, Cursor, or another coding CLI side by side. Connect your existing agent subscription in the desktop app and choose the agent for each task; you don't have to replace the tools you already pay for.`,
    },
    {
      // The FAQ has no brand access, so "MIT" is a literal here rather than
      // the brand's `web.marketing.sourceRepository.license`. Update both
      // together if the client license ever changes.
      question: `Is ${productName} open source?`,
      answer: `Yes. The desktop and mobile apps are open source under the MIT license, and the code is on GitHub. Builds from source connect to our hosted services out of the box, and you can change that config when you build. Our hosted services aren't open source. You're free to fork it.`,
    },
    {
      question: `How do I keep multiple AI coding agents from overwriting each other's changes?`,
      answer: `Give each agent its own isolated worktree instead of having them share one. ${productName} runs every agent in its own worktree inside one workspace, so parallel agents can work on different parts of a project without colliding, and you review each plan before it merges back in.`,
    },
    {
      question: `How is ${productName} different from a code editor or terminal?`,
      answer: `Editors and terminals give you the tools and leave the keeping track to you. ${productName} does the keeping track. Every task has its place, you can see what's working and what's done, and you step in only when an agent needs you.`,
    },
    {
      question: 'Which platforms do you support?',
      answer: `The desktop app is available for macOS and Windows, with separate Apple Silicon and Intel Mac downloads. The mobile app is available for iOS and Android, and web agents run in your browser. Use the download menu for your platform and the release notes for updates.`,
    },
    {
      question: 'Can agents keep working while I am away from my computer?',
      answer: `Yes. There are two modes. Remote Control lets you follow and unblock agents in your desktop app from your phone or browser; that computer must stay online. Web agents work in the cloud independently of your desktop, so choose that mode when you need hosted execution.`,
    },
    {
      question: 'Can one task span multiple repositories and pull requests?',
      answer: `Yes. Use a multi-repo project when a change spans related repositories. Agents can work across those repositories while you track their separate GitHub pull requests, review the changes, and merge each PR when it is ready.`,
    },
    {
      question: 'Can I bring my existing memory, plugins, and chat history?',
      answer: `Import your agent's memory, plugins, and history from Claude, Codex, and Cursor. Manage plugins and skills across agents in one place, keep useful context when you switch providers, and avoid starting from scratch.`,
    },
    {
      question: 'Where do agents run, and what can they access?',
      answer: `Local agents work in the folders and worktrees you choose. Web agents run in hosted cloud environments. Model requests go to the selected provider, and connected plugins can access the accounts and tools you authorize. Review provider and plugin permissions before connecting sensitive data.`,
    },
    ...pricing,
    {
      question: `Can I track my token usage, spend, and other AI coding costs?`,
      answer: `Yes. ${productName} tracks token usage, spend, and activity across every session, model, and agent, then rolls it up into one dashboard so you can compare week to week, catch your most expensive runs, and right-size usage before it turns into a surprise bill.`,
    },
  ];
}
