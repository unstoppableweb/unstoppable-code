import {
  forwardRef,
  type ButtonHTMLAttributes,
  type JSX,
  type ReactNode,
} from 'react';
import { Button } from '../primitives/Button';

export interface MobileTopBarButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly 'aria-label': string;
  readonly children?: ReactNode;
}

export const MobileTopBarButton = forwardRef<
  HTMLButtonElement,
  MobileTopBarButtonProps
>(function MobileTopBarButton(
  { className = '', children, ...rest },
  ref,
): JSX.Element {
  return (
    <Button
      {...rest}
      ref={ref}
      variant="ghost"
      size="lg"
      iconOnly
      className={className}
    >
      {children}
    </Button>
  );
});
