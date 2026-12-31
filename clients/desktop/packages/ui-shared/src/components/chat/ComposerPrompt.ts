export { COMPOSER_PROMPT_ROW_CLASS } from '../../primitives/control-button-shared';

export const COMPOSER_PROMPT_ROW_GLYPH_CLASS =
  'flex size-8 shrink-0 items-center justify-center rounded-full inset-ring-[length:var(--border-hairline)] inset-ring-line-secondary text-xs tabular-nums fg-secondary';

export const COMPOSER_PROMPT_ROWS_CLASS = 'flex flex-col gap-1';

export const COMPOSER_PROMPT_BOX_CLASS = 'flex flex-col p-1';

export const COMPOSER_PROMPT_TEXT_ROW_CLASS =
  'flex items-end gap-2 pt-2 pr-1 pb-1 pl-2';

export const COMPOSER_PROMPT_TEXT_ROW_WITH_GLYPH_CLASS =
  'flex items-end gap-2 pt-2 pr-1 pb-1 pl-1';

export const COMPOSER_PROMPT_HEADER_CLASS = 'flex gap-2 pt-1 pr-1 pb-1 pl-3';

export const COMPOSER_PROMPT_HEADER_WITH_GLYPH_CLASS =
  'flex gap-3 pt-1 pr-1 pb-1 pl-1';

export const COMPOSER_PROMPT_EDITOR_CONTAINER_CLASS =
  'max-h-30 min-h-8 cursor-text overflow-y-auto px-1 py-1.5';

export function isTypingOutside(root: Element | null): boolean {
  const doc = root?.ownerDocument ?? document;
  const active = doc.activeElement;
  if (active === null || active === doc.body || root?.contains(active)) {
    return false;
  }
  if (
    active.tagName === 'INPUT' ||
    active.tagName === 'TEXTAREA' ||
    active.tagName === 'SELECT'
  ) {
    return true;
  }
  return (
    active.closest('[contenteditable]:not([contenteditable="false"])') !== null
  );
}
