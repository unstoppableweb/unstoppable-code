'use client';

import {
  forwardRef,
  useId,
  type JSX,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';

const INTERACTIVE_SELECTOR = [
  'a[href]',
  'button',
  'input',
  'select',
  'textarea',
  'summary',
  'iframe',
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]',
  '[role="button"]',
  '[role="link"]',
  '[role="textbox"]',
  '[role="combobox"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="slider"]',
  '[role="spinbutton"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="option"]',
  '[role="tab"]',
  '[role="dialog"]',
  '[role="grid"]',
  '[role="gridcell"]',
  '[role="listbox"]',
  '[role="searchbox"]',
  '[role="scrollbar"]',
  '[role="menu"]',
  '[role="menubar"]',
  '[role="tree"]',
  '[role="treegrid"]',
  '[role="treeitem"]',
].join(', ');

const EDITING_KEYS = new Set(['Enter', 'Backspace', 'Delete']);

function isElementNode(target: EventTarget | null): target is Element {
  return (
    target !== null &&
    'nodeType' in target &&
    target.nodeType === 1 &&
    'closest' in target &&
    typeof target.closest === 'function'
  );
}

function interactiveDescendant(
  region: HTMLElement,
  target: EventTarget | null,
): boolean {
  if (!isElementNode(target)) return false;
  const match = target.closest(INTERACTIVE_SELECTOR);
  return match !== null && match !== region && region.contains(match);
}

function isPreviewEditingKey(
  event: Pick<
    globalThis.KeyboardEvent,
    | 'key'
    | 'ctrlKey'
    | 'metaKey'
    | 'altKey'
    | 'isComposing'
    | 'repeat'
    | 'defaultPrevented'
  >,
): boolean {
  if (event.defaultPrevented || event.repeat || event.isComposing) return false;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (event.key === ' ' || event.key === 'Dead' || event.key === 'Process')
    return false;
  return EDITING_KEYS.has(event.key) || [...event.key].length === 1;
}

export interface FileRenderedRegionProps {
  readonly label: string;
  readonly description: string;
  readonly onEditAttempt?: (key: string) => void;
  readonly children: ReactNode;
}

export const FileRenderedRegion = forwardRef<
  HTMLDivElement,
  FileRenderedRegionProps
>(function FileRenderedRegion(
  { label, description, onEditAttempt, children },
  ref,
): JSX.Element {
  const descriptionId = useId();

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!onEditAttempt) return;
    if (interactiveDescendant(event.currentTarget, event.target)) return;
    if (!isPreviewEditingKey(event.nativeEvent)) return;
    event.preventDefault();
    onEditAttempt(event.key);
  };

  const onClick = (event: MouseEvent<HTMLDivElement>): void => {
    const region = event.currentTarget;
    if (interactiveDescendant(region, event.target)) return;
    const active = region.ownerDocument.activeElement;
    if (active === region) return;
    if (active !== null && region.contains(active)) return;
    region.focus({ preventScroll: true });
  };

  return (
    <div
      ref={ref}
      role="region"
      tabIndex={0}
      aria-label={label}
      aria-describedby={descriptionId}
      data-testid="file-rendered-region"
      onKeyDown={onKeyDown}
      onClick={onClick}
      className="flex min-h-0 flex-1 flex-col outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-line-accent"
    >
      <span id={descriptionId} hidden>
        {description}
      </span>
      {children}
    </div>
  );
});
