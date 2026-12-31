const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button',
  'input',
  'select',
  'textarea',
  'audio[controls]',
  'video[controls]',
  '[tabindex]',
].join(',');

export function isFocusReturnTarget(
  target: Element | null,
): target is Element & Pick<HTMLElement, 'focus'> {
  return (
    target !== null && 'focus' in target && typeof target.focus === 'function'
  );
}

export function focusableWithin(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
    .filter((item) => item !== root)
    .filter((item) => item.getAttribute('tabindex') !== '-1')
    .filter(
      (item) =>
        !item.hasAttribute('disabled') &&
        item.getAttribute('aria-disabled') !== 'true',
    )
    .filter((item) => !isHiddenWithin(item, root));
}

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

function isTextEntry(item: HTMLElement): boolean {
  if (item.tagName === 'TEXTAREA') return true;
  if (item.tagName === 'INPUT') {
    return !NON_TEXT_INPUT_TYPES.has(
      (item.getAttribute('type') ?? 'text').toLowerCase(),
    );
  }
  return item.isContentEditable;
}

export function openingFocusTarget(
  preferred: HTMLElement | undefined,
  focusables: readonly HTMLElement[],
): HTMLElement | undefined {
  if (preferred === undefined || !isTextEntry(preferred)) return preferred;
  if (!isCoarsePointer(preferred.ownerDocument)) return preferred;
  return focusables.find((item) => !isTextEntry(item)) ?? preferred;
}

export function isCoarsePointer(doc: Document | undefined): boolean {
  const view = (doc ?? globalThis.document)?.defaultView;
  return (
    typeof view?.matchMedia === 'function' &&
    view.matchMedia('(pointer: coarse)').matches
  );
}

function isHiddenWithin(item: HTMLElement, root: HTMLElement): boolean {
  const hiding = item.closest('[hidden],[inert]');
  if (hiding !== null && hiding !== root && root.contains(hiding)) return true;
  if (typeof item.checkVisibility === 'function') {
    return !item.checkVisibility({ visibilityProperty: true });
  }
  return false;
}
