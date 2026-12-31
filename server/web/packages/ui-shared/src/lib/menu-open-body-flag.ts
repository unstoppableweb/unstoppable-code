const countsByDocument = new WeakMap<Document, number>();

type DismissalClickGuard = (target: EventTarget | null) => boolean;
const clickGuardsByDocument = new WeakMap<Document, Set<DismissalClickGuard>>();

export function menuDismissalSwallowsClick(
  doc: Document,
  target: EventTarget | null,
): boolean {
  const guards = clickGuardsByDocument.get(doc);
  return guards ? [...guards].some((guard) => guard(target)) : false;
}

export function registerMenuDismissalClickGuard(
  doc: Document,
  guard: DismissalClickGuard,
): () => void {
  let guards = clickGuardsByDocument.get(doc);
  if (!guards) {
    guards = new Set();
    clickGuardsByDocument.set(doc, guards);
  }
  const registered = guards;
  registered.add(guard);
  return (): void => {
    registered.delete(guard);
  };
}

const HOVER_SUPPRESSED_SURFACE_SELECTOR = '.sidebar-resizable-surface';
const SURFACE_MENU_OPEN_ATTRIBUTE = 'data-menu-open';

function markHoverSuppressedSurfaces(doc: Document, open: boolean): void {
  for (const surface of Array.from(
    doc.querySelectorAll(
      open
        ? HOVER_SUPPRESSED_SURFACE_SELECTOR
        : `[${SURFACE_MENU_OPEN_ATTRIBUTE}]`,
    ),
  )) {
    if (open) surface.setAttribute(SURFACE_MENU_OPEN_ATTRIBUTE, '');
    else surface.removeAttribute(SURFACE_MENU_OPEN_ATTRIBUTE);
  }
}

export function isMenuOpen(doc: Document): boolean {
  return (countsByDocument.get(doc) ?? 0) > 0;
}

export function pushMenuOpenBodyFlag(doc: Document): () => void {
  countsByDocument.set(doc, (countsByDocument.get(doc) ?? 0) + 1);
  doc.body.dataset.sidebarMenuOpen = 'true';
  markHoverSuppressedSurfaces(doc, true);
  let released = false;
  return (): void => {
    if (released) {
      return;
    }
    released = true;
    const next = Math.max(0, (countsByDocument.get(doc) ?? 1) - 1);
    countsByDocument.set(doc, next);
    if (next === 0) {
      delete doc.body.dataset.sidebarMenuOpen;
      markHoverSuppressedSurfaces(doc, false);
    }
  };
}
