import type { ButtonHTMLAttributes, JSX } from 'react';
import { Button, QuietSecondaryButtons } from '../../primitives/Button';

/**
 * A provider row's own action (Change account, Sign in, Manage): the
 * filled capsule, where a row's other actions are quiet text, at one width
 * on every row. The capsules then line up down the list as a column,
 * whatever each one says, instead of each being as wide as its own label
 * (Daniil, 2026-11-26). The width is just "Change account" with the
 * capsule's padding (120px; it was 144px, which left slack around the
 * label; Daniil, 2026-11-30). It is a minimum, so a longer label still
 * shows whole.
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
        className="min-w-30"
      />
    </QuietSecondaryButtons>
  );
}
