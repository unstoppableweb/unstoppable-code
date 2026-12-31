import { Stack } from '@canopy/ui-shared/components';
import type { JSX, ReactElement } from 'react';
import {
  HoverCard,
  type HoverCardTriggerProps,
} from '@canopy/ui-shared/components';

interface EnvironmentUsageRichTooltipProps {
  title: string;
  items: ReadonlyArray<string>;
  children: ReactElement<HoverCardTriggerProps>;
  dataTestId?: string;
}

export function EnvironmentUsageRichTooltip({
  title,
  items,
  children,
  dataTestId,
}: EnvironmentUsageRichTooltipProps): JSX.Element {
  return (
    <HoverCard
      dataTestId={dataTestId}
      surfaceClassName="min-w-40 max-w-70"
      surfacePadding="card"
      content={
        <Stack gap="tight">
          <span className="block text-3xs font-medium fg-secondary">
            {title}
          </span>
          <ul className="flex flex-col gap-0.5">
            {items.map((item, index) => (
              <li key={`${item}-${index}`} className="truncate">
                {item}
              </li>
            ))}
          </ul>
        </Stack>
      }
    >
      {children}
    </HoverCard>
  );
}
