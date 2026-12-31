type InputModality = 'keyboard' | 'pointer';

const POINTER_EVENTS = ['pointerdown', 'mousedown', 'touchstart'] as const;

const modalityByDocument = new WeakMap<Document, InputModality | null>();

const unpaintedRows = new WeakSet<HTMLElement>();

interface FocusVisibleOptions extends FocusOptions {
  readonly focusVisible?: boolean;
}

const MENU_CONTAINER_SELECTOR = '[role="menu"], [role="listbox"]';

function paintRow(row: HTMLElement, container: HTMLElement): void {
  unpaintedRows.delete(row);
  const lentTabIndex = !container.hasAttribute('tabindex');
  if (lentTabIndex) container.tabIndex = -1;
  container.focus({ preventScroll: true });
  row.focus({ preventScroll: true });
  if (lentTabIndex) container.removeAttribute('tabindex');
}

function isHtmlElementOf(doc: Document, value: unknown): value is HTMLElement {
  const view = doc.defaultView;
  return view !== null && value instanceof view.HTMLElement;
}

function handleUnpaintedRowKeyDown(doc: Document, event: KeyboardEvent): void {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  const row = doc.activeElement;
  if (!isHtmlElementOf(doc, row) || !unpaintedRows.has(row)) return;
  const container = row.parentElement?.closest<HTMLElement>(
    MENU_CONTAINER_SELECTOR,
  );
  if (!container) {
    unpaintedRows.delete(row);
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  paintRow(row, container);
}

const touchPointerByDocument = new WeakMap<Document, boolean>();

export function trackInputModality(doc: Document): void {
  if (modalityByDocument.has(doc)) return;
  modalityByDocument.set(doc, null);
  doc.addEventListener(
    'keydown',
    (event: KeyboardEvent): void => handleUnpaintedRowKeyDown(doc, event),
    true,
  );
  doc.addEventListener(
    'focusout',
    (event: FocusEvent): void => {
      if (isHtmlElementOf(doc, event.target))
        unpaintedRows.delete(event.target);
    },
    true,
  );
  doc.addEventListener(
    'keydown',
    (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      modalityByDocument.set(doc, 'keyboard');
    },
    true,
  );
  for (const type of ['pointerdown', 'pointermove'] as const) {
    doc.addEventListener(
      type,
      (event: PointerEvent): void => {
        touchPointerByDocument.set(doc, event.pointerType === 'touch');
      },
      true,
    );
  }
  for (const type of POINTER_EVENTS) {
    doc.addEventListener(
      type,
      (): void => {
        modalityByDocument.set(doc, 'pointer');
      },
      true,
    );
  }
}

export function lastPointerWasTouch(doc: Document | undefined): boolean {
  return doc !== undefined && touchPointerByDocument.get(doc) === true;
}

export function wasFocusVisible(target: Element): boolean {
  const doc = target.ownerDocument;
  trackInputModality(doc);
  return modalityByDocument.get(doc) === 'keyboard';
}

export function wasPointerInput(target: Element): boolean {
  const doc = target.ownerDocument;
  trackInputModality(doc);
  return modalityByDocument.get(doc) === 'pointer';
}

export function focusMenuRow(
  row: HTMLElement,
  options: FocusOptions = {},
): void {
  trackInputModality(row.ownerDocument);
  const pointer = wasPointerInput(row);
  const focusOptions: FocusVisibleOptions = pointer
    ? { ...options, focusVisible: false }
    : options;
  row.focus(focusOptions);
  if (pointer && row.ownerDocument.activeElement === row) {
    unpaintedRows.add(row);
  }
}

if (
  typeof document !== 'undefined' &&
  typeof document.addEventListener === 'function'
) {
  trackInputModality(document);
}
