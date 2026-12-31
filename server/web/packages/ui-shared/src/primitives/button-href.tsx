import { forwardRef, type AnchorHTMLAttributes, type JSX } from 'react';
import { buttonClassName, type ButtonSize, type ButtonVariant } from './Button';
import { opensInNewTab } from '../lib/link-target';

type ButtonLinkShape =
  | {
      iconOnly: true;
      'aria-label': string;
      leadingIcon?: undefined;
    }
  | {
      iconOnly?: false;
      'aria-label'?: string;
      leadingIcon?: boolean;
    };

export type ButtonLinkProps = Omit<
  AnchorHTMLAttributes<HTMLAnchorElement>,
  'aria-label'
> &
  ButtonLinkShape & {
    href: string;
    variant?: ButtonVariant;
    size?: ButtonSize;
    multiline?: boolean;
    disabled?: boolean;
    disabledAppearance?: 'dimmed';
    iconGap?: 'roomy';
    className?: string;
  };

export const ButtonHrefAnchor = forwardRef<HTMLAnchorElement, ButtonLinkProps>(
  function ButtonHrefAnchor(
    {
      href,
      variant = 'secondary',
      size = 'md',
      multiline = false,
      iconOnly = false,
      leadingIcon = false,
      disabled = false,
      disabledAppearance,
      iconGap,
      className = '',
      onClick,
      ...props
    },
    ref,
  ): JSX.Element {
    const external = !disabled && opensInNewTab(href);
    return (
      <a
        ref={ref}
        href={disabled ? undefined : href}
        role={disabled ? 'link' : undefined}
        aria-disabled={disabled || undefined}
        target={external ? '_blank' : undefined}
        rel={external ? 'noopener noreferrer' : undefined}
        onClick={disabled ? undefined : onClick}
        {...props}
        className={buttonClassName({
          variant,
          size,
          multiline,
          iconOnly,
          leadingIcon,
          className: [
            iconGap === 'roomy' && 'gap-2',
            disabled &&
              disabledAppearance === 'dimmed' &&
              'pointer-events-none opacity-50',
            className,
          ]
            .filter(Boolean)
            .join(' '),
        })}
      />
    );
  },
);
