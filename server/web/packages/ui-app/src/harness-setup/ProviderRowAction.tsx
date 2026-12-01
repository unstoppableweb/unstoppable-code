import type { ButtonHTMLAttributes, JSX } from 'react';
import { Button } from '@canopy/ui-shared/components';
import { QuietSecondaryButtons } from '@canopy/ui-shared/primitives/Button';

/**
 * A provider row's own action (Change account, Sign in, Manage providers):
 * the filled capsule, where a row's other actions are quiet text, at one
 * width on every row. The capsules then line up down the list as a column,
 * whatever each one says, instead of each being as wide as its own label
 * (Daniil, 2026-11-26). The width fits the longest of them and is a
 * minimum, so a longer label still shows whole.
 */
export function ProviderRowAction(
  props: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className'>,
): JSX.Element {
  return (
    <QuietSecondaryButtons value={false}>
      <Button
        {...props}
        size="compact"
        variant="secondary"
        className="min-w-36"
      />
    </QuietSecondaryButtons>
  );
}
