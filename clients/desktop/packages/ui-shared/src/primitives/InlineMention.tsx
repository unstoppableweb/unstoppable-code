export { INLINE_CHIP_CLASS } from './control-button-shared';
import { CHIP_SHAPE_CLASS } from './control-button-shared';
import { ControlButton } from './Button';
import {
  isValidElement,
  type ComponentType,
  type HTMLAttributes,
  type JSX,
  type MouseEventHandler,
  type ReactElement,
  type ReactNode,
} from 'react';

export type InlineMentionIcon = ComponentType<{
  className?: string;
  exactSize?: boolean;
}>;

export interface InlineMentionProps extends Omit<
  HTMLAttributes<HTMLElement>,
  'className' | 'children' | 'onClick'
> {
  icon: InlineMentionIcon | ReactElement;
  children: ReactNode;
  onClick?: MouseEventHandler<HTMLButtonElement>;
}

export const INLINE_TOKEN_CHIP_CLASS = `${CHIP_SHAPE_CLASS} bg-accent-subtle fg-accent-strong`;

export const INLINE_STATIC_CHIP_CLASS = `${CHIP_SHAPE_CLASS} bg-muted fg-primary`;

export const INLINE_CHIP_ICON_CLASS =
  'mr-[0.333em] inline-block h-[1em] w-[1em] shrink-0 align-[-0.133em]';

export const INLINE_CHIP_GITHUB_ICON_CLASS = `${INLINE_CHIP_ICON_CLASS} scale-[1.125]`;

export function InlineMention({
  icon: Icon,
  children,
  onClick,
  ...rest
}: InlineMentionProps): JSX.Element {
  const content = (
    <>
      {isValidElement(Icon) ? (
        Icon
      ) : (
        <Icon className={INLINE_CHIP_ICON_CLASS} exactSize />
      )}
      {children}
    </>
  );
  if (onClick) {
    return (
      <ControlButton
        type="button"
        presentation="inline-mention"
        onClick={onClick}
        {...rest}
      >
        {content}
      </ControlButton>
    );
  }
  return (
    <span className={INLINE_STATIC_CHIP_CLASS} {...rest}>
      {content}
    </span>
  );
}
