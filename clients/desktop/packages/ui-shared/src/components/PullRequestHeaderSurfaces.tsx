import type { ComponentPropsWithRef, JSX } from 'react';
import { Button } from '../primitives/Button';
import type { ButtonLinkProps } from '../primitives/button-href';

const STATUS_FRAME =
  'electron-no-drag inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-xs font-normal';

export function PullRequestHeaderStatus({
  intent = 'default',
  hover = false,
  ...props
}: Omit<ComponentPropsWithRef<'span'>, 'className'> & {
  readonly intent?: 'default' | 'queued';
  readonly hover?: boolean;
}): JSX.Element {
  const presentation =
    intent === 'queued' ? 'fg-warning' : 'fg-primary transition-colors';
  return (
    <span
      {...props}
      className={`${STATUS_FRAME} ${presentation}${hover ? ' hover:bg-subtle' : ''}`}
    />
  );
}

/** The pull request link in a header: a compact ghost button that opens it. */
export function PullRequestHeaderLink(
  props: Omit<
    ButtonLinkProps,
    'className' | 'variant' | 'size' | 'iconOnly' | 'leadingIcon'
  >,
): JSX.Element {
  return (
    <Button
      {...props}
      variant="ghost"
      size="compact"
      leadingIcon
      className="electron-no-drag shrink-0"
    />
  );
}
