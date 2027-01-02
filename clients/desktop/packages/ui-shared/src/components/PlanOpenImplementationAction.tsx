import type { JSX } from 'react';
import { ChatIcon, PipelineIcon } from '../icons/AppIcons';
import { Button } from '../primitives/Button';
import { Tooltip } from '../primitives/Tooltip';

export interface PlanOpenImplementationActionProps {
  venue: 'chat' | 'pipeline';
  onOpen: () => void;
  compact?: boolean;
  emphasis?: 'primary' | 'secondary';
  dataTestIdPrefix: string;
}

export function PlanOpenImplementationAction({
  venue,
  onOpen,
  compact = false,
  emphasis = 'secondary',
  dataTestIdPrefix,
}: PlanOpenImplementationActionProps): JSX.Element {
  const accessibleName = venue === 'chat' ? 'Open chat' : 'Open run';
  const Icon = venue === 'chat' ? ChatIcon : PipelineIcon;
  return (
    <Tooltip label={accessibleName} suppressed={!compact}>
      {compact ? (
        <Button
          size="compact"
          variant={emphasis}
          iconOnly
          aria-label={accessibleName}
          onClick={onOpen}
          data-testid={`${dataTestIdPrefix}-open`}
        >
          <Icon size="md" aria-hidden />
        </Button>
      ) : (
        <Button
          size="compact"
          variant={emphasis}
          aria-label={accessibleName}
          onClick={onOpen}
          data-testid={`${dataTestIdPrefix}-open`}
        >
          <Icon size="md" aria-hidden />
          Open
        </Button>
      )}
    </Tooltip>
  );
}
