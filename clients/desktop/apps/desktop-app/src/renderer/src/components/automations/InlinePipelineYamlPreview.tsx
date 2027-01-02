import type { JSX } from 'react';
import { CodeBlock } from '@canopy/ui-shared/components';

interface InlinePipelineYamlPreviewProps {
  rawPipeline: string;
  testId: string;
  tall?: boolean;
}

export function InlinePipelineYamlPreview({
  rawPipeline,
  testId,
  tall = false,
}: InlinePipelineYamlPreviewProps): JSX.Element {
  return (
    <CodeBlock
      data-testid={testId}
      variant="tint"
      wrap="none"
      tone="primary"
      className={tall ? 'max-h-80' : 'max-h-56'}
    >
      {rawPipeline}
    </CodeBlock>
  );
}
