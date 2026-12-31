'use client';

import { useEffect, useId, type JSX, type RefObject } from 'react';
import { PaneSheet } from '../primitives/Sheet';
import {
  ChangeDiagramIcon,
  ChatIcon,
  FileIcon,
  GlobeIcon,
  PlanModeIcon,
  TerminalIcon,
} from '../icons/AppIcons';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { HeaderActionButton } from './HeaderActionButton';
import { FindBar } from './FindBar';
import { ErrorBanner } from '../primitives/StatusBlocks';

export type FindSurfaceMode =
  | 'chat'
  | 'browser'
  | 'file'
  | 'plan'
  | 'diagram'
  | 'terminal';

export const FIND_SURFACE_PLACEHOLDERS: Readonly<
  Record<FindSurfaceMode, string>
> = {
  chat: 'Search the chat history.',
  browser: 'Search the browser tab.',
  file: 'Search the file.',
  plan: 'Search the plan.',
  diagram: 'Search the diagram.',
  terminal: 'Search the terminal.',
};

const MODE_LABELS: Readonly<Record<FindSurfaceMode, string>> = {
  chat: 'Search chat',
  browser: 'Search browser tab',
  file: 'Search file',
  plan: 'Search plan',
  diagram: 'Search diagram',
  terminal: 'Search terminal',
};

const SCOPE_LABELS: Readonly<Record<FindSurfaceMode, string>> = {
  chat: 'Chat',
  browser: 'Browser tab',
  file: 'File',
  plan: 'Plan',
  diagram: 'Diagram',
  terminal: 'Terminal',
};

const MODE_ORDER: readonly FindSurfaceMode[] = [
  'chat',
  'browser',
  'file',
  'plan',
  'diagram',
  'terminal',
];

const MODE_GLYPHS: Readonly<Record<FindSurfaceMode, JSX.Element>> = {
  chat: <ChatIcon size="sm" ariaHidden />,
  browser: <GlobeIcon size="sm" ariaHidden />,
  file: <FileIcon size="sm" ariaHidden />,
  plan: <PlanModeIcon size="sm" ariaHidden />,
  diagram: <ChangeDiagramIcon size="sm" ariaHidden />,
  terminal: <TerminalIcon size="sm" ariaHidden />,
};

export interface FindInSurfaceBarError {
  message: string;
  onRetry?: () => void;
}

export interface FindScopeOption {
  key: string;
  title: string;
}

export interface FindInSurfaceBarProps {
  mode: FindSurfaceMode;
  availableModes: readonly FindSurfaceMode[];
  scopes?: Partial<Record<FindSurfaceMode, readonly FindScopeOption[]>>;
  activeScopeKey?: string;
  onModeChange: (mode: FindSurfaceMode, scopeKey?: string) => void;
  query: string;
  onQueryChange: (query: string) => void;
  currentIndex: number;
  totalCount: number;
  error?: FindInSurfaceBarError | null;
  onNext: () => void;
  onPrevious: () => void;
  onClose: () => void;
  inputRef: RefObject<HTMLInputElement | null>;
  focusNonce: number;
  portalContainer?: HTMLElement;
}

function ScopeToggle({
  mode,
  index,
  option,
  active,
  onPick,
}: {
  mode: FindSurfaceMode;
  index: number;
  option: FindScopeOption;
  active: boolean;
  onPick: (scopeKey: string) => void;
}): JSX.Element {
  const labelId = useId();
  const masked =
    mode === 'chat' ||
    mode === 'plan' ||
    mode === 'diagram' ||
    mode === 'terminal';
  const name = `${MODE_LABELS[mode]} ${index}: `;
  return (
    <>
      {masked && (
        <span id={labelId} hidden>
          {name}
          <span className={REPLAY_MASK_CLASS}>{option.title}</span>
        </span>
      )}
      <HeaderActionButton
        tone="neutral"
        stateStyle="toolbar"
        {...(masked
          ? { 'aria-labelledby': labelId }
          : { 'aria-label': `${name}${option.title}` })}
        tooltipLabel={
          <>
            {SCOPE_LABELS[mode]} {index}:{' '}
            <span className={masked ? REPLAY_MASK_CLASS : undefined}>
              {option.title}
            </span>
          </>
        }
        aria-pressed={active}
        data-testid={`surface-find-scope-${mode}-${option.key}`}
        onClick={(): void => onPick(option.key)}
      >
        {MODE_GLYPHS[mode]}
        <span className="text-xs tabular-nums">{index}</span>
      </HeaderActionButton>
    </>
  );
}

export function FindInSurfaceBar({
  mode,
  availableModes,
  scopes,
  activeScopeKey,
  onModeChange,
  query,
  onQueryChange,
  currentIndex,
  totalCount,
  error,
  onNext,
  onPrevious,
  onClose,
  inputRef,
  focusNonce,
  portalContainer,
}: FindInSurfaceBarProps): JSX.Element {
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [mode, focusNonce, inputRef]);

  const modes = MODE_ORDER.filter((entry) => availableModes.includes(entry));
  const scopesFor = (entry: FindSurfaceMode): readonly FindScopeOption[] =>
    scopes?.[entry] ?? [];
  const showModeRow =
    modes.length > 1 || modes.some((entry) => scopesFor(entry).length > 1);
  const placeholder = FIND_SURFACE_PLACEHOLDERS[mode];

  return (
    <PaneSheet
      placement="window-top"
      padding="toolbar"
      portalContainer={portalContainer}
      role="search"
      aria-label={placeholder}
      data-testid="surface-find-bar"
      data-find-mode={mode}
      data-canopy-browser-native-overlay="false"
      onKeyDown={(event): void => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-1">
          {showModeRow ? (
            <div className="flex shrink-0 flex-wrap items-center gap-0.5">
              {modes.map((entry) =>
                scopesFor(entry).length > 1 ? (
                  scopesFor(entry).map((option, position) => (
                    <ScopeToggle
                      key={`${entry}:${option.key}`}
                      mode={entry}
                      index={position + 1}
                      option={option}
                      active={entry === mode && option.key === activeScopeKey}
                      onPick={(scopeKey): void => onModeChange(entry, scopeKey)}
                    />
                  ))
                ) : (
                  <HeaderActionButton
                    key={entry}
                    iconOnly
                    tone="neutral"
                    stateStyle="toolbar"
                    aria-label={MODE_LABELS[entry]}
                    aria-pressed={entry === mode}
                    data-testid={`surface-find-mode-${entry}`}
                    onClick={() => onModeChange(entry)}
                  >
                    {MODE_GLYPHS[entry]}
                  </HeaderActionButton>
                ),
              )}
            </div>
          ) : null}
          <FindBar
            className="min-w-56 flex-1"
            query={query}
            onQueryChange={onQueryChange}
            currentIndex={currentIndex}
            totalCount={totalCount}
            onNext={onNext}
            onPrevious={onPrevious}
            onClose={onClose}
            inputRef={inputRef}
            label={placeholder}
            placeholder={placeholder}
          />
        </div>
        {error ? (
          <div className="px-1 pb-1 empty:hidden">
            <ErrorBanner
              errorSource="surface-find-error"
              className=""
              error={error.message}
              onRetry={error.onRetry}
              testId="surface-find-error"
            />
          </div>
        ) : null}
      </div>
    </PaneSheet>
  );
}
