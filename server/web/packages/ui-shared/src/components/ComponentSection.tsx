import type { JSX, ReactNode } from 'react';
import { PluginDetailSectionHeading } from './PluginDetailSectionHeading';
import { Disclosure } from '../primitives/Disclosure';
import { Inline } from '../primitives/Stack';

export function ComponentSection({
  title,
  children,
  collapsible = false,
  action,
  testId,
}: {
  title: string;
  children: ReactNode;
  collapsible?: boolean;
  action?: ReactNode;
  testId?: string;
}): JSX.Element {
  if (collapsible) {
    return (
      <Disclosure
        variant="box"
        label={
          <PluginDetailSectionHeading as="span">
            {title}
          </PluginDetailSectionHeading>
        }
        dataTestId="component-section"
      >
        <div className="min-w-0 overflow-x-auto">{children}</div>
      </Disclosure>
    );
  }
  return (
    <section className="flex min-w-0 flex-col gap-2" data-testid={testId}>
      {action ? (
        <Inline gap="inline" align="end" justify="between">
          <PluginDetailSectionHeading>{title}</PluginDetailSectionHeading>
          {action}
        </Inline>
      ) : (
        <PluginDetailSectionHeading>{title}</PluginDetailSectionHeading>
      )}
      {children}
    </section>
  );
}
