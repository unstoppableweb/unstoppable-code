import { Stack } from '../primitives/Stack';
import { useId, type JSX, type ReactNode } from 'react';
import { PluginDetailSectionHeading } from './PluginDetailSectionHeading';
import { Divider } from '../primitives/Surface';

export interface PluginConnectionRouteSectionProps {
  title: string;
  description: string;
  children: ReactNode;
  dataTestId?: string;
}

export function PluginConnectionRouteSection({
  title,
  description,
  children,
  dataTestId,
}: PluginConnectionRouteSectionProps): JSX.Element {
  const headingId = useId();
  return (
    <section
      aria-labelledby={headingId}
      data-testid={dataTestId}
      className="flex min-w-0 flex-col gap-4"
    >
      <Divider />
      <Stack gap="tight" className="min-w-0 max-w-2xl">
        <PluginDetailSectionHeading id={headingId}>
          {title}
        </PluginDetailSectionHeading>
        <p className="text-pretty text-xs fg-secondary">{description}</p>
      </Stack>
      <div className="flex min-w-0 max-w-2xl flex-col gap-4">{children}</div>
    </section>
  );
}
