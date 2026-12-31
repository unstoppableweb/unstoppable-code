import { forwardRef, type ButtonHTMLAttributes, type JSX } from 'react';
import { Button } from '../primitives/Button';

export interface DrawerInspectorActionProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'className' | 'style'
> {
  alignment?: 'leading' | 'trailing' | 'inline';
}

export const DrawerInspectorAction = forwardRef<
  HTMLButtonElement,
  DrawerInspectorActionProps
>(function DrawerInspectorAction(
  { alignment = 'trailing', ...props },
  ref,
): JSX.Element {
  return (
    <Button
      {...props}
      ref={ref}
      variant="ghost"
      size="compact"
      className={
        alignment === 'trailing'
          ? '-mr-3'
          : alignment === 'leading'
            ? '-ml-3'
            : undefined
      }
    />
  );
});
