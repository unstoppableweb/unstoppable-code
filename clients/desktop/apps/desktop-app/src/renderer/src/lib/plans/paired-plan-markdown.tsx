import type { JSX, ReactNode } from 'react';
import {
  PLAN_MARKDOWN_COMPONENTS,
  PLAN_MARKDOWN_OPTIONS,
} from '@canopy/ui-app/plan-markdown';
import { markdownOptions } from '@canopy/ui-shared/components/Markdown';
import { CodeBlock } from '@canopy/ui-shared/primitives/CodeBlock';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';

const altText = ({ alt }: { alt?: string }): JSX.Element => <span>{alt}</span>;
const PAIRED_PLAN_MARKDOWN_OPTIONS = markdownOptions({
  ...PLAN_MARKDOWN_COMPONENTS,
  img: altText,
});

const PAIRED_PLAN_CARD_MARKDOWN_OPTIONS = markdownOptions(
  {
    ...PLAN_MARKDOWN_COMPONENTS,
    img: altText,
    pre: ({ children }: { children?: ReactNode }): JSX.Element => (
      <CodeBlock variant="bare" size="inherit" overflow="visible">
        {children}
      </CodeBlock>
    ),
  },
  { richBlocks: false },
);

export function planCardMarkdownOptions(
  projectId: string,
): typeof PLAN_MARKDOWN_OPTIONS {
  return isPairedComputerId(projectId)
    ? PAIRED_PLAN_CARD_MARKDOWN_OPTIONS
    : PLAN_MARKDOWN_OPTIONS;
}

export function planMarkdownOptions(
  projectId: string,
): typeof PLAN_MARKDOWN_OPTIONS {
  return isPairedComputerId(projectId)
    ? PAIRED_PLAN_MARKDOWN_OPTIONS
    : PLAN_MARKDOWN_OPTIONS;
}
