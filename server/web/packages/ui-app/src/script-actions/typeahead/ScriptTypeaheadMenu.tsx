'use client';

import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type RefObject,
} from 'react';
import {
  ComposerActionList,
  ComposerSuggestionMenu,
  type ComposerActionRow,
} from '@canopy/ui-shared';
import { TaskIcon, TerminalIcon } from '@canopy/ui-shared/icons/AppIcons';
import { reviewScriptsLabel } from './script-suggestions';
import type { ScriptTypeaheadController } from './use-script-typeahead';

export const SCRIPT_REVIEW_GROUP = 'Not yet approved';

const REVIEW_ROW_ID = 'script-actions:review';
const ROW_SELECTOR = '[data-action-row]:not(:disabled)';

export interface ScriptTypeaheadMenuProps {
  readonly typeahead: ScriptTypeaheadController;
  readonly anchorRef: RefObject<HTMLElement | null>;
  readonly boundaryRef?: RefObject<HTMLElement | null>;
  readonly composerRef?: RefObject<HTMLElement | null>;
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
  readonly dataTestIdPrefix?: string;
}

export function ScriptTypeaheadMenu({
  typeahead,
  anchorRef,
  boundaryRef,
  composerRef,
  returnFocusRef,
  dataTestIdPrefix = 'script-typeahead',
}: ScriptTypeaheadMenuProps): JSX.Element {
  const listRef = useRef<HTMLDivElement | null>(null);
  const { suggestions, reviewCount, select, openReview } = typeahead;
  const rows = useMemo((): ComposerActionRow[] => {
    const next: ComposerActionRow[] = suggestions.map((suggestion) => ({
      id: suggestion.action.id,
      label: suggestion.action.name,
      description: suggestion.preview,
      ...(suggestion.detail === null ? {} : { value: suggestion.detail }),
      icon: <TerminalIcon aria-hidden />,
      group: suggestion.group,
      completion: true,
      dataTestId: `${dataTestIdPrefix}-row`,
      onSelect: () => select(suggestion),
    }));
    if (reviewCount > 0)
      next.push({
        id: REVIEW_ROW_ID,
        label: reviewScriptsLabel(reviewCount),
        icon: <TaskIcon aria-hidden />,
        group: SCRIPT_REVIEW_GROUP,
        popupRole: 'dialog',
        dataTestId: `${dataTestIdPrefix}-review`,
        onSelect: openReview,
      });
    return next;
  }, [dataTestIdPrefix, openReview, reviewCount, select, suggestions]);

  const [activeDomId, setActiveDomId] = useState<string | null>(null);
  const { activeIndex, open } = typeahead;
  useLayoutEffect(() => {
    const buttons =
      listRef.current?.querySelectorAll<HTMLButtonElement>(ROW_SELECTOR);
    const button = open && activeIndex >= 0 ? buttons?.[activeIndex] : null;
    setActiveDomId(button?.id ?? null);
    button?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, open, rows]);

  const indexOf = useCallback((id: string | null): number | null => {
    if (id === null) return null;
    const buttons = Array.from(
      listRef.current?.querySelectorAll<HTMLButtonElement>(ROW_SELECTOR) ?? [],
    );
    const index = buttons.findIndex((button) => button.id === id);
    return index < 0 ? null : index;
  }, []);

  const { setActiveIndex, setHoveredIndex, dismiss } = typeahead;
  return (
    <ComposerSuggestionMenu
      open={open}
      onDismiss={dismiss}
      anchorRef={anchorRef}
      {...(boundaryRef ? { boundaryRef } : {})}
      {...(composerRef ? { composerRef } : {})}
      {...(returnFocusRef ? { returnFocusRef } : {})}
      aria-label="Scripts"
      data-testid={`${dataTestIdPrefix}-menu`}
    >
      <ComposerActionList
        rows={rows}
        menuRef={listRef}
        activeId={activeDomId}
        onActiveIdChange={(id) => setActiveIndex(indexOf(id) ?? -1)}
        onHoveredIdChange={(id) => setHoveredIndex(indexOf(id))}
        dataTestIdPrefix={dataTestIdPrefix}
        blockRowsFromReplay
      />
    </ComposerSuggestionMenu>
  );
}
