import type { JSX, ReactNode } from 'react';
import {
  PLAN_MARKDOWN_COMPONENTS,
  PLAN_MARKDOWN_OPTIONS,
} from '@canopy/ui-app/plan-markdown';
import { markdownOptions } from '@canopy/ui-shared/components/Markdown';
import { CodeBlock } from '@canopy/ui-shared/primitives/CodeBlock';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';

/**
 * A plan from another computer loads nothing it names here (CAN-7777): an
 * image shows as its alt text. Its links render as text, as every plan's do.
 */
const altText = ({ alt }: { alt?: string }): JSX.Element => <span>{alt}</span>;
const PAIRED_PLAN_MARKDOWN_OPTIONS = markdownOptions({
  ...PLAN_MARKDOWN_COMPONENTS,
  img: altText,
});

/**
 * A paired plan card's excerpt also shows its math and diagrams as written,
 * with no renderer or Copy and Save controls (CAN-9209).
 */
const PAIRED_PLAN_CARD_MARKDOWN_OPTIONS = markdownOptions(
  {
    ...PLAN_MARKDOWN_COMPONENTS,
    img: altText,
    // The card clips its excerpt, so its code is static: no Copy button or
    // focusable block to reach by keyboard where it can't be seen.
    pre: ({ children }: { children?: ReactNode }): JSX.Element => (
      <CodeBlock variant="bare" size="inherit" overflow="visible">
        {children}
      </CodeBlock>
    ),
  },
  { richBlocks: false },
);

/** The Markdown options for a plan card's excerpt, by its task. */
export function planCardMarkdownOptions(
  projectId: string,
): typeof PLAN_MARKDOWN_OPTIONS {
  return isPairedComputerId(projectId)
    ? PAIRED_PLAN_CARD_MARKDOWN_OPTIONS
    : PLAN_MARKDOWN_OPTIONS;
}

/** The Markdown options for a plan document, by the task it belongs to. */
export function planMarkdownOptions(
  projectId: string,
): typeof PLAN_MARKDOWN_OPTIONS {
  return isPairedComputerId(projectId)
    ? PAIRED_PLAN_MARKDOWN_OPTIONS
    : PLAN_MARKDOWN_OPTIONS;
}
