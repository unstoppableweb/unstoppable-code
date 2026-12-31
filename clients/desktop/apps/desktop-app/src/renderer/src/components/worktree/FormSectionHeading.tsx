import type { JSX, ReactNode } from 'react';
import { Heading } from '@canopy/ui-shared/components';

interface FormSectionHeadingProps {
  readonly title: ReactNode;
  readonly subtitle?: ReactNode;
  readonly id?: string;
}

export function FormSectionHeading({
  title,
  subtitle,
  id,
}: FormSectionHeadingProps): JSX.Element {
  return (
    <div>
      <Heading level={3} variant="title" id={id}>
        {title}
      </Heading>
      {subtitle !== undefined && (
        <p className="mt-0.5 text-xs fg-secondary">{subtitle}</p>
      )}
    </div>
  );
}
