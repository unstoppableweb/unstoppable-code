'use client';

import type { HTMLAttributes, JSX, Ref } from 'react';
import { ComposerTrayBoundary, ComposerTraySlot } from './ComposerTray';
import {
  ONE_LINE_COMPOSER_BOX_STYLE,
  ONE_LINE_COMPOSER_CLASS_NAMES,
} from './composerLayoutClasses';

export const CHAT_COMPOSER_SHELL_CLASS =
  'relative rounded-2xl bg-[var(--bg-composer,var(--bg-tertiary))] shadow-lg transition-colors data-[voice-only]:has-[[data-voice-one-line]]:rounded-full';

export const CHAT_COMPOSER_SHELL_DRAG_CLASS =
  'relative rounded-2xl bg-accent-subtle shadow-lg ring-2 ring-line-accent transition-colors';

export interface ChatComposerShellProps extends HTMLAttributes<HTMLDivElement> {
  readonly layout?: 'one-line' | 'full' | 'question' | 'plan-approval';
  readonly shellRef?: Ref<HTMLDivElement>;
  readonly tapTarget?: 'compact' | 'touch';
  readonly dragActive?: boolean;
  readonly dataTestId?: string;
  readonly voiceOnly?: boolean;
}

export function ChatComposerShell({
  dragActive = false,
  dataTestId,
  layout,
  voiceOnly = false,
  shellRef,
  tapTarget = 'compact',
  className,
  style,
  children,
  ...rest
}: ChatComposerShellProps): JSX.Element {
  const shell = dragActive
    ? CHAT_COMPOSER_SHELL_DRAG_CLASS
    : CHAT_COMPOSER_SHELL_CLASS;
  const layoutClass =
    layout === 'one-line'
      ? ONE_LINE_COMPOSER_CLASS_NAMES.box
      : layout === 'full'
        ? ONE_LINE_COMPOSER_CLASS_NAMES.expandedBox
        : '';
  const touchClass =
    tapTarget === 'touch'
      ? ' [--composer-control-size:2.75rem] lg:[--composer-control-size:2rem]'
      : '';
  return (
    <>
      <ComposerTraySlot />
      <div
        ref={shellRef}
        data-testid={dataTestId}
        data-composer-layout={layout}
        data-voice-only={voiceOnly ? '' : undefined}
        className={`${className ? `${shell} ${className}` : shell}${layoutClass ? ` ${layoutClass}` : ''}${touchClass}`}
        style={
          layout === 'one-line'
            ? {
                ...ONE_LINE_COMPOSER_BOX_STYLE,
                ...(tapTarget === 'touch'
                  ? {
                      borderRadius:
                        'calc(var(--composer-control-size) / 2 + 0.5rem)',
                    }
                  : {}),
                ...style,
              }
            : style
        }
        {...rest}
      >
        <ComposerTrayBoundary>{children}</ComposerTrayBoundary>
      </div>
    </>
  );
}
