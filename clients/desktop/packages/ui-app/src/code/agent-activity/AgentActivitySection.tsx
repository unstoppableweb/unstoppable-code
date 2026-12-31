'use client';

import { AgentActivityPanel } from '@canopy/ui-shared/components';
import {
  CapabilityTileLayoutProvider,
  Stack,
} from '@canopy/ui-shared/components';
import { StepRow } from '@canopy/ui-shared/components/chat';
import {
  memo,
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { AgentIcon } from '@canopy/ui-shared/icons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

export interface AgentActivitySectionProps {
  readonly artifactItems?: readonly ReactNode[];
  readonly pipelineRunItems?: readonly ReactNode[];
  readonly githubRunItems?: readonly ReactNode[];
  readonly defaultExpanded?: boolean;
}

const EMPTY_ITEMS: readonly ReactNode[] = [];

export const AgentActivitySection = memo(function AgentActivitySection({
  artifactItems = EMPTY_ITEMS,
  pipelineRunItems = EMPTY_ITEMS,
  githubRunItems = EMPTY_ITEMS,
  defaultExpanded = true,
}: AgentActivitySectionProps): JSX.Element | null {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const previousDefaultExpanded = useRef(defaultExpanded);
  useEffect(() => {
    if (previousDefaultExpanded.current === defaultExpanded) return;
    previousDefaultExpanded.current = defaultExpanded;
    setExpanded(defaultExpanded);
  }, [defaultExpanded]);
  const itemCount =
    artifactItems.length + pipelineRunItems.length + githubRunItems.length;
  if (itemCount === 0) return null;
  return (
    <AgentActivityPanel data-testid="agent-activity">
      <StepRow
        icon={<AgentIcon size="sm" />}
        label="Agent activity"
        detail={`· ${String(itemCount)} ${itemCount === 1 ? 'item' : 'items'}`}
        expandable
        chevronAtRest
        isOpen={expanded}
        onToggle={(): void => setExpanded((value) => !value)}
        ariaLabel={`${expanded ? 'Collapse' : 'Expand'} agent activity`}
      />
      {expanded ? (
        <div
          className={`${REPLAY_BLOCK_CLASS} flex flex-col gap-2`}
          data-testid="agent-activity-items"
        >
          {artifactItems.length + githubRunItems.length > 0 ? (
            <div
              className="flex flex-col pl-5.5"
              data-testid="agent-activity-row-items"
            >
              <CapabilityTileLayoutProvider layout="row">
                {artifactItems}
              </CapabilityTileLayoutProvider>
              {githubRunItems}
            </div>
          ) : null}
          {pipelineRunItems.length > 0 ? (
            <Stack gap="inline" data-testid="agent-activity-pipeline-run-items">
              {pipelineRunItems}
            </Stack>
          ) : null}
        </div>
      ) : null}
    </AgentActivityPanel>
  );
});
