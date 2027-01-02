import type { JSX } from 'react';
import { Skeleton } from '@canopy/ui-shared/components';

export function McpAccountBindingSkeleton(): JSX.Element {
  return (
    <Skeleton
      loading
      label="Loading account connections"
      testId="mcp-account-binding-loading"
    >
      <p className="fg-secondary">Account connection: GitHub</p>
    </Skeleton>
  );
}
