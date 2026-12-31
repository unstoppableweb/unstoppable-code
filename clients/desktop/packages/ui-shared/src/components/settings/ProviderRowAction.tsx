import type { ButtonHTMLAttributes, JSX } from 'react';
import { Button, QuietSecondaryButtons } from '../../primitives/Button';

export function ProviderRowAction(
  props: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className'>,
): JSX.Element {
  return (
    <QuietSecondaryButtons value={false}>
      <Button
        {...props}
        size="compact"
        variant="secondary"
        className="min-w-30"
      />
    </QuietSecondaryButtons>
  );
}
