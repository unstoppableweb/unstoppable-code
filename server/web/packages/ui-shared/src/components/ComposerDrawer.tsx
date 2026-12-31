import type { ComponentProps, HTMLAttributes, JSX, ReactNode } from 'react';
import { ComposerTraySlot } from './ComposerTray';

export type ComposerDrawerEdge = 'top' | 'bottom';

const EDGE_CLASS_NAMES: Record<ComposerDrawerEdge, string> = {
  top: '-mb-4 rounded-t-drawer pb-5',
  bottom: 'rounded-b-2xl',
};

export interface ComposerDrawerProps extends Omit<
  HTMLAttributes<HTMLElement>,
  'children'
> {
  readonly edge: ComposerDrawerEdge;
  readonly as?: 'div' | 'section';
  readonly children: ReactNode;
}

export function ComposerDrawer({
  edge,
  as: Element = 'div',
  className = '',
  children,
  ...props
}: ComposerDrawerProps): JSX.Element {
  return (
    <>
      {edge === 'top' ? <ComposerTraySlot /> : null}
      <div className="px-4 [&:not(:has([data-composer-drawer-section]))]:contents">
        <Element
          {...props}
          data-composer-drawer={edge}
          className={`relative bg-depth p-1 shadow-2xs [&:not(:has([data-composer-drawer-section]))]:contents ${EDGE_CLASS_NAMES[edge]} ${className}`}
        >
          {children}
        </Element>
      </div>
    </>
  );
}

export function ComposerDrawerSection({
  className = '',
  children,
  ...props
}: ComponentProps<'div'>): JSX.Element {
  return (
    <div
      {...props}
      data-composer-drawer-section=""
      className={`[[data-composer-drawer-section]~&]:pt-2 [[data-composer-drawer-section]~&]:before:pointer-events-none [[data-composer-drawer-section]~&]:before:absolute [[data-composer-drawer-section]~&]:before:inset-x-0 [[data-composer-drawer-section]~&]:before:top-1 [[data-composer-drawer-section]~&]:before:h-[var(--border-hairline)] [[data-composer-drawer-section]~&]:before:bg-line-base relative ${className}`}
    >
      {children}
    </div>
  );
}
