'use client';

import type { JSX, KeyboardEvent, ReactNode } from 'react';
import { ChevronLeftMediumIcon, CloseLargeIcon } from '../../icons/AppIcons';
import { ComposerIconButton } from './ComposerIconButton';
import {
  COMPOSER_PROMPT_HEADER_CLASS,
  COMPOSER_PROMPT_HEADER_WITH_GLYPH_CLASS,
} from './ComposerPrompt';
import { QuestionProgress } from './QuestionProgress';

export interface ComposerPromptHeaderProps {
  readonly children: ReactNode;
  readonly align?: 'start' | 'center';
  readonly back?: {
    readonly label: string;
    readonly onBack: () => void;
    readonly disabled?: boolean;
    readonly testId: string;
  };
  readonly progress?: { readonly step: number; readonly count: number };
  readonly actions?: ReactNode;
  readonly close?: { readonly onClose: () => void; readonly testId: string };
}

export function ComposerPromptHeader({
  children,
  align = 'start',
  back,
  progress,
  actions,
  close,
}: ComposerPromptHeaderProps): JSX.Element {
  const rowClass = back
    ? COMPOSER_PROMPT_HEADER_WITH_GLYPH_CLASS
    : COMPOSER_PROMPT_HEADER_CLASS;
  const dots =
    progress !== undefined && progress.count > 1 ? progress : undefined;
  const hasActions =
    actions !== undefined && actions !== null && actions !== false;
  const hasControls = dots !== undefined || hasActions || close !== undefined;
  return (
    <div
      className={`${rowClass} ${align === 'center' ? 'items-center' : 'items-start'}`}
    >
      {back && (
        <ComposerIconButton
          tone="strong"
          aria-label={back.label}
          onClick={back.onBack}
          disabled={back.disabled}
          data-testid={back.testId}
        >
          <ChevronLeftMediumIcon size={16} />
        </ComposerIconButton>
      )}
      {children}
      {hasControls && (
        <div className="flex shrink-0 items-center gap-2">
          {dots && (
            <QuestionProgress
              count={dots.count}
              step={dots.step}
              density="compact"
            />
          )}
          {actions}
          {close && (
            <ComposerIconButton
              tone="strong"
              aria-label="Close"
              onClick={close.onClose}
              data-testid={close.testId}
            >
              <CloseLargeIcon size={16} />
            </ComposerIconButton>
          )}
        </div>
      )}
    </div>
  );
}

export function closeComposerPromptOnEscape(
  event: KeyboardEvent<HTMLElement>,
  onClose: () => void,
): void {
  if (event.key !== 'Escape' || event.defaultPrevented) return;
  const view = event.currentTarget.ownerDocument.defaultView;
  if (
    view !== null &&
    event.target instanceof view.Node &&
    !event.currentTarget.contains(event.target)
  )
    return;
  event.preventDefault();
  onClose();
}
