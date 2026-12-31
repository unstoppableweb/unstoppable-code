import { useEffect, type RefObject } from 'react';
import {
  PANEL_CONTENT_ADOPTED_EVENT,
  PANEL_CONTENT_HOST_ATTRIBUTE,
} from '@canopy/ui-shared/panels';

export interface TypeToComposerTarget {
  readonly getElement: () => HTMLElement | null;
  readonly focus: () => void;
}

export type ComposerTypingKeyEvent = Pick<
  KeyboardEvent,
  | 'key'
  | 'code'
  | 'keyCode'
  | 'metaKey'
  | 'ctrlKey'
  | 'altKey'
  | 'repeat'
  | 'isComposing'
  | 'getModifierState'
>;

interface RegisteredComposer {
  readonly target: TypeToComposerTarget;
  focusOrder: number;
}

interface DocumentRegistry {
  readonly composers: Set<RegisteredComposer>;
  focusCount: number;
  readonly dispose: () => void;
}

const KEY_OWNER_SELECTOR = [
  'input',
  'textarea',
  'select',
  'iframe',
  'webview',
  'embed',
  'object',
  '[contenteditable]:not([contenteditable="false"])',
  '.monaco-editor',
  '.xterm',
  '[role="textbox"]',
  '[role="searchbox"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="menu"]',
  '[role="menubar"]',
  '[role="tree"]',
  '[role="treegrid"]',
  '[role="grid"]',
  '[role="slider"]',
  '[role="spinbutton"]',
].join(', ');

const OVERLAY_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"], [role="listbox"]';

const ACTIVE_PANEL_GROUP_SELECTOR = '.canopy-panel-group[data-active="true"]';

export function isComposerTypingKey(event: ComposerTypingKeyEvent): boolean {
  if (event.isComposing || event.repeat || event.metaKey) return false;
  if ((event.ctrlKey || event.altKey) && !event.getModifierState('AltGraph')) {
    return false;
  }
  if (event.key === ' ' || event.code === 'Space') return false;
  if (event.key === 'Process' || event.key === 'Dead') return true;
  if (event.keyCode === 229) return true;
  return Array.from(event.key).length === 1;
}

function hasClosest(target: EventTarget | null): target is Element {
  return target !== null && 'closest' in target;
}

function isShown(element: Element): boolean {
  const view = element.ownerDocument.defaultView;
  return (
    element.getClientRects().length > 0 &&
    view?.getComputedStyle(element).visibility !== 'hidden' &&
    element.closest('[inert], [aria-hidden="true"]') === null
  );
}

function hasOpenOverlay(doc: Document): boolean {
  return Array.from(doc.querySelectorAll(OVERLAY_SELECTOR)).some(isShown);
}

function hasTextSelection(doc: Document): boolean {
  const selection = doc.getSelection();
  return selection !== null && !selection.isCollapsed;
}

function pickComposer(
  composers: ReadonlySet<RegisteredComposer>,
  doc: Document,
): {
  readonly composer: RegisteredComposer;
  readonly element: HTMLElement;
} | null {
  const shown = Array.from(composers).flatMap((composer) => {
    const element = composer.target.getElement();
    return element !== null && element.ownerDocument === doc && isShown(element)
      ? [{ composer, element }]
      : [];
  });
  const activeGroup =
    Array.from(doc.querySelectorAll(ACTIVE_PANEL_GROUP_SELECTOR)).find(
      isShown,
    ) ?? null;
  const inActiveGroup = shown.filter((entry) =>
    activeGroup?.contains(entry.element),
  );
  const pool = activeGroup === null ? shown : inActiveGroup;
  return pool.reduce<(typeof pool)[number] | null>(
    (best, entry) =>
      best === null || entry.composer.focusOrder >= best.composer.focusOrder
        ? entry
        : best,
    null,
  );
}

function routeTypingToComposer(
  event: KeyboardEvent,
  registry: DocumentRegistry,
  doc: Document,
): void {
  if (event.defaultPrevented || !isComposerTypingKey(event)) return;
  if (hasClosest(event.target) && event.target.closest(KEY_OWNER_SELECTOR)) {
    return;
  }
  if (hasOpenOverlay(doc) || hasTextSelection(doc)) return;
  const picked = pickComposer(registry.composers, doc);
  if (picked === null || !picked.element.isContentEditable) return;
  picked.composer.target.focus();
}

const registries = new WeakMap<Document, DocumentRegistry>();

function createRegistry(doc: Document, view: Window): DocumentRegistry {
  const registry: DocumentRegistry = {
    composers: new Set(),
    focusCount: 0,
    dispose: (): void => {
      view.removeEventListener('keydown', onKeyDown);
      doc.removeEventListener('focusin', onFocusIn);
      registries.delete(doc);
    },
  };
  function onKeyDown(event: KeyboardEvent): void {
    routeTypingToComposer(event, registry, doc);
  }
  function onFocusIn(event: FocusEvent): void {
    if (!hasClosest(event.target)) return;
    for (const composer of registry.composers) {
      if (composer.target.getElement()?.contains(event.target)) {
        registry.focusCount += 1;
        composer.focusOrder = registry.focusCount;
        return;
      }
    }
  }
  view.addEventListener('keydown', onKeyDown);
  doc.addEventListener('focusin', onFocusIn);
  return registry;
}

export function registerTypeToComposerTarget(
  doc: Document,
  target: TypeToComposerTarget,
): () => void {
  const view = doc.defaultView;
  if (view === null) return (): void => undefined;
  const registry = registries.get(doc) ?? createRegistry(doc, view);
  registries.set(doc, registry);
  const composer: RegisteredComposer = { target, focusOrder: 0 };
  registry.composers.add(composer);
  return (): void => {
    registry.composers.delete(composer);
    if (registry.composers.size === 0) registry.dispose();
  };
}

export function useTypeToComposer(
  containerRef: RefObject<HTMLElement | null>,
  focus: () => void,
  enabled: boolean,
): void {
  useEffect(() => {
    const container = containerRef.current;
    if (!enabled || container === null) return undefined;
    let doc = container.ownerDocument;
    const target: TypeToComposerTarget = {
      getElement: () =>
        container.querySelector<HTMLElement>('[data-chat-textarea]'),
      focus,
    };
    let dispose = registerTypeToComposerTarget(doc, target);
    const host = container.closest(`[${PANEL_CONTENT_HOST_ATTRIBUTE}]`);
    const onAdopted = (): void => {
      if (container.ownerDocument === doc) return;
      dispose();
      doc = container.ownerDocument;
      dispose = registerTypeToComposerTarget(doc, target);
    };
    host?.addEventListener(PANEL_CONTENT_ADOPTED_EVENT, onAdopted);
    return (): void => {
      host?.removeEventListener(PANEL_CONTENT_ADOPTED_EVENT, onAdopted);
      dispose();
    };
  }, [containerRef, enabled, focus]);
}
