import { useEffect, useRef } from 'react';

let nextOverlayId = 0;
const escapeEnabledOverlayStacks = new WeakMap<Document, number[]>();
const overlayGenerations = new WeakMap<Document, number>();
const overlayStackListeners = new WeakMap<Document, Set<() => void>>();
const pageLayerOverlays = new WeakMap<Document, Set<number>>();

function getPageLayer(ownerDocument: Document): Set<number> {
  const existing = pageLayerOverlays.get(ownerDocument);
  if (existing) return existing;
  const created = new Set<number>();
  pageLayerOverlays.set(ownerDocument, created);
  return created;
}

function bumpOverlayGeneration(ownerDocument: Document): void {
  overlayGenerations.set(
    ownerDocument,
    (overlayGenerations.get(ownerDocument) ?? 0) + 1,
  );
  const listeners = overlayStackListeners.get(ownerDocument);
  if (!listeners) return;
  for (const listener of Array.from(listeners)) listener();
}

const escapeBoundarySelector = [
  '[data-canopy-escape-boundary="true"]',
  '[role="combobox"][aria-expanded="true"]',
  '[role="listbox"]',
  '[role="menu"]',
  '[role="tree"]',
  '[role="grid"]',
].join(',');

function getOverlayStack(ownerDocument: Document): number[] {
  const existing = escapeEnabledOverlayStacks.get(ownerDocument);
  if (existing) return existing;
  const created: number[] = [];
  escapeEnabledOverlayStacks.set(ownerDocument, created);
  return created;
}

function addOverlayToStack(
  ownerDocument: Document,
  overlayId: number,
  layer: OverlayEscapeLayer,
): void {
  const stack = getOverlayStack(ownerDocument);
  if (layer === 'page') {
    const pages = getPageLayer(ownerDocument);
    pages.add(overlayId);
    const firstOverlay = stack.findIndex((id) => !pages.has(id));
    if (firstOverlay === -1) stack.push(overlayId);
    else stack.splice(firstOverlay, 0, overlayId);
  } else {
    stack.push(overlayId);
  }
  bumpOverlayGeneration(ownerDocument);
}

function removeOverlayFromStack(
  ownerDocument: Document,
  overlayId: number,
): void {
  getPageLayer(ownerDocument).delete(overlayId);
  const stack = getOverlayStack(ownerDocument);
  const index = stack.lastIndexOf(overlayId);
  if (index !== -1) {
    stack.splice(index, 1);
    bumpOverlayGeneration(ownerDocument);
  }
}

function isTopmostEscapeEnabledOverlay(
  ownerDocument: Document,
  overlayId: number,
): boolean {
  const stack = getOverlayStack(ownerDocument);
  return stack[stack.length - 1] === overlayId;
}

export function overlayGeneration(ownerDocument: Document): number {
  return overlayGenerations.get(ownerDocument) ?? 0;
}

export function subscribeOverlayStack(
  ownerDocument: Document,
  listener: () => void,
): () => void {
  let listeners = overlayStackListeners.get(ownerDocument);
  if (!listeners) {
    listeners = new Set();
    overlayStackListeners.set(ownerDocument, listeners);
  }
  const registered = listeners;
  registered.add(listener);
  return (): void => {
    registered.delete(listener);
  };
}

const showingEscapeTooltips = new WeakMap<Document, number>();

export function registerShowingEscapeTooltip(
  ownerDocument: Document,
): () => void {
  showingEscapeTooltips.set(
    ownerDocument,
    (showingEscapeTooltips.get(ownerDocument) ?? 0) + 1,
  );
  let registered = true;
  return (): void => {
    if (!registered) return;
    registered = false;
    showingEscapeTooltips.set(
      ownerDocument,
      Math.max(0, (showingEscapeTooltips.get(ownerDocument) ?? 0) - 1),
    );
  };
}

function hasShowingEscapeTooltip(ownerDocument: Document): boolean {
  return (showingEscapeTooltips.get(ownerDocument) ?? 0) > 0;
}

export function hasEscapeEnabledOverlay(ownerDocument: Document): boolean {
  return getOverlayStack(ownerDocument).length > 0;
}

export function escapeStartedInBoundary(
  target: EventTarget | null,
  ownerDocument: Document,
): boolean {
  const ElementConstructor = ownerDocument.defaultView?.Element;
  return (
    ElementConstructor !== undefined &&
    target instanceof ElementConstructor &&
    target.closest(escapeBoundarySelector) !== null
  );
}

export type OverlayEscapeLayer = 'overlay' | 'page';

export interface OverlayEscapeOptions {
  readonly layer?: OverlayEscapeLayer;
}

export function useOverlayEscape(
  enabled: boolean,
  onClose: () => void,
  ownerDocument?: Document,
  options?: OverlayEscapeOptions,
): void {
  const layer = options?.layer ?? 'overlay';
  const overlayIdRef = useRef<number | null>(null);
  const onCloseRef = useRef(onClose);

  if (overlayIdRef.current === null) {
    nextOverlayId += 1;
    overlayIdRef.current = nextOverlayId;
  }
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!enabled) return;

    const overlayId = overlayIdRef.current;
    if (overlayId === null) return;
    const eventDocument = ownerDocument ?? document;

    addOverlayToStack(eventDocument, overlayId, layer);

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        !isTopmostEscapeEnabledOverlay(eventDocument, overlayId) ||
        escapeStartedInBoundary(event.target, eventDocument) ||
        hasShowingEscapeTooltip(eventDocument)
      ) {
        return;
      }
      event.preventDefault();
      onCloseRef.current();
    };

    eventDocument.addEventListener('keydown', handleKeyDown);
    return (): void => {
      removeOverlayFromStack(eventDocument, overlayId);
      eventDocument.removeEventListener('keydown', handleKeyDown);
    };
  }, [enabled, layer, ownerDocument]);
}
