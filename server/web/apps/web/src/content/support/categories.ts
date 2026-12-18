import { z } from 'zod';

const SUPPORT_CATEGORY_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const supportCategorySchema = z
  .object({
    title: z.string().trim().min(1),
    description: z.string().trim().min(1).max(160),
    order: z.number().int().nonnegative(),
  })
  .strict();

export interface SupportCategory {
  readonly title: string;
  readonly description: string;
  /** Position of the category's tile on `/support`, lowest first. */
  readonly order: number;
}

/**
 * Category metadata for the support silo. A tile renders on `/support` solely
 * for a category with at least one published article, and tiles follow
 * `order`, roughly the order a new reader meets each topic. A category id is
 * part of every article URL in it, so never rename one; retitle it instead.
 */
export const SUPPORT_CATEGORIES: Readonly<Record<string, SupportCategory>> = {
  'getting-started': {
    title: 'Getting started',
    description:
      'Install the app, log in, find your way around, and see every feature in one place.',
    order: 0,
  },
  'agents-and-models': {
    title: 'Agents and models',
    description:
      'Connect Claude, Codex, AI gateways, and local models, and choose which model does each job.',
    order: 1,
  },
  'accounts-and-billing': {
    title: 'Accounts, usage, and billing',
    description:
      'Log in, AI credits, usage limits, several subscription accounts, and what counts toward each meter.',
    order: 2,
  },
  'privacy-and-security': {
    title: 'Privacy, permissions, and security',
    description:
      'What data goes where, what you share, what agents may do without asking, and how to keep your account safe.',
    order: 3,
  },
  'projects-and-repos': {
    title: 'Projects and repos',
    description:
      'Work in parallel with worktrees, set up multi-repo projects, scripts, environments, and the built-in browser.',
    order: 4,
  },
  'planning-and-review': {
    title: 'Planning and review',
    description:
      'Plan changes with Plan mode, comment on plans, implement them, and review what agents change.',
    order: 5,
  },
  workflows: {
    title: 'Workflows',
    description:
      'Run and schedule workflows, get notified with watchers, and react to events with hooks.',
    order: 6,
  },
  'work-without-code': {
    title: 'Work without code',
    description:
      'Use Work in Unstoppable Code for chats, notes, and connected tools, no code required.',
    order: 7,
  },
  'messaging-and-webhooks': {
    title: 'Messaging apps and webhooks',
    description:
      'Reach the agents on your computer from Slack, Telegram, Discord, or any tool that can send a web request.',
    order: 8,
  },
  'remote-and-teams': {
    title: 'Remote and teams',
    description:
      'Check on agents from a browser or your phone with Remote control, use the command-line tool, and work with your team.',
    order: 9,
  },
  troubleshooting: {
    title: 'Troubleshooting',
    description: 'Fixes for common errors and problems, and how to reach us.',
    order: 10,
  },
};

/**
 * Slugs of the published articles listed under "Start here" on `/support`, in
 * reading order. The generator fails when one is missing or a draft.
 */
export const SUPPORT_START_HERE: readonly string[] = [
  'install-the-app',
  'sign-in-to-your-account',
  'connect-claude-codex-or-a-local-model',
  'start-your-first-project',
  'start-your-first-task',
  'feature-guide',
];

export function validateSupportCategories(
  categories: Readonly<Record<string, SupportCategory>>,
): void {
  const orders = new Map<number, string>();
  for (const [id, category] of Object.entries(categories)) {
    if (!SUPPORT_CATEGORY_ID.test(id)) {
      throw new Error(
        `Support category "${id}" must be a lowercase kebab-case id.`,
      );
    }
    supportCategorySchema.parse(category);
    const sameOrder = orders.get(category.order);
    if (sameOrder !== undefined) {
      throw new Error(
        `Support categories "${sameOrder}" and "${id}" share order ${category.order}.`,
      );
    }
    orders.set(category.order, id);
  }
}
