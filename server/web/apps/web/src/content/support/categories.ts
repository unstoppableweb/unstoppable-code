import { z } from 'zod';

const SUPPORT_CATEGORY_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const supportCategorySchema = z
  .object({
    title: z.string().trim().min(1),
    description: z.string().trim().min(1).max(160),
  })
  .strict();

export interface SupportCategory {
  readonly title: string;
  readonly description: string;
}

/**
 * Category metadata for the support silo. The registry only supplies titles
 * and descriptions: a tile renders on `/support` solely for a category with at
 * least one published article, and tiles are ordered by category id.
 */
export const SUPPORT_CATEGORIES: Readonly<Record<string, SupportCategory>> = {
  'accounts-and-billing': {
    title: 'Accounts and billing',
    description: 'Log in, AI credits, and usage limits.',
  },
  'agents-and-models': {
    title: 'Agents and models',
    description: 'Connect your AI models and control what agents can do.',
  },
  'getting-started': {
    title: 'Getting started',
    description: 'Install the app, log in, and set up your first project.',
  },
  'messaging-and-webhooks': {
    title: 'Messaging apps and webhooks',
    description:
      'Reach the agents on your computer from Slack, Telegram, Discord, or any tool that can send a web request.',
  },
  'planning-and-review': {
    title: 'Planning and review',
    description:
      'Plan changes with Plan mode, comment on plans, implement them, and review what agents change.',
  },
  'projects-and-repos': {
    title: 'Projects and repos',
    description:
      'Work in parallel with worktrees, set up multi-repo projects, scripts, environments, and the built-in browser.',
  },
  'remote-and-teams': {
    title: 'Remote and teams',
    description:
      'Check on agents from anywhere with Remote control and mobile, use the command-line tool, and review activity.',
  },
  troubleshooting: {
    title: 'Troubleshooting',
    description: 'Fixes for common problems, and how to reach us.',
  },
  'work-without-code': {
    title: 'Work without code',
    description:
      'Use Work in Unstoppable Code for chats, notes, and connected tools, no code required.',
  },
  workflows: {
    title: 'Workflows',
    description:
      'Run pipelines, schedule automations, get notified with watchers, and react to events with hooks.',
  },
};

export function validateSupportCategories(
  categories: Readonly<Record<string, SupportCategory>>,
): void {
  for (const [id, category] of Object.entries(categories)) {
    if (!SUPPORT_CATEGORY_ID.test(id)) {
      throw new Error(
        `Support category "${id}" must be a lowercase kebab-case id.`,
      );
    }
    supportCategorySchema.parse(category);
  }
}
