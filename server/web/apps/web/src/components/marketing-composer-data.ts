import type { ComponentType } from 'react';
export type MarketingComposerPrompt = {
  title: string;
  placeholder: string;
  description?: string;
  Icon?: ComponentType<{ 'aria-hidden'?: boolean; size?: number }>;
  integration?: 'drive' | 'gmail' | 'notion' | 'linear';
};

export const WORK_PLUGIN_PROMPTS: readonly MarketingComposerPrompt[] = [
  {
    title: 'Search my Google Docs',
    placeholder:
      'Search my connected Google Drive for Google Docs about our current projects. Summarize the key decisions and link to each source.',
    integration: 'drive',
  },
  {
    title: 'Review my Gmail',
    placeholder:
      'Review my connected Gmail and summarize the messages that need my attention. Draft replies for me to review without sending anything.',
    integration: 'gmail',
  },
  {
    title: 'Edit a Notion doc',
    placeholder:
      'Find our project brief in connected Notion, suggest clear next steps, and help me update the document after I review the changes.',
    integration: 'notion',
  },
  {
    title: 'Create a Linear ticket',
    placeholder:
      'Search connected Linear for an existing issue before creating a ticket. Help me write a clear title, description, and acceptance criteria for the next task.',
    integration: 'linear',
  },
];
