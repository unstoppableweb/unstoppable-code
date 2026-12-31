const EXIT_MS = 150;
const EXIT_SCALE = 0.97;
const FALLBACK_EASE = 'cubic-bezier(0.32, 0.72, 0, 1)';

const SHEET_OFFSCREEN = '0 calc(50dvh + 50% + 1.5rem)';
const SHEET_ENTER_MS = 400;
const SHEET_EXIT_MS = 300;
const leavingSheets = new WeakMap<
  HTMLElement,
  { card: Element; slide: Animation }
>();

function drawerEase(doc: Document): string {
  return (
    doc.defaultView
      ?.getComputedStyle(doc.documentElement)
      .getPropertyValue('--ease-drawer')
      .trim() || FALLBACK_EASE
  );
}

export function enterDialogSheet(
  card: HTMLElement,
  base: HTMLElement,
  entered: () => void,
): void {
  const view = card.ownerDocument.defaultView;
  if (!view || typeof card.animate !== 'function') {
    entered();
    return;
  }
  const previous = leavingSheets.get(base);
  const from = previous
    ? view.getComputedStyle(previous.card).translate
    : SHEET_OFFSCREEN;
  previous?.slide.cancel();
  if (view.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    entered();
    return;
  }
  const slide = card.animate([{ translate: from }, { translate: '0 0' }], {
    duration: SHEET_ENTER_MS,
    easing: drawerEase(card.ownerDocument),
  });
  slide.finished.then(entered, entered);
  view.setTimeout(entered, SHEET_ENTER_MS * 4);
}

interface StyleCacheEntry {
  readonly key: string;
  readonly sheet: CSSStyleSheet;
}

const styleCache = new WeakMap<Document, StyleCacheEntry>();
const stillSheets = new WeakMap<Document, CSSStyleSheet>();

function stillSheet(
  doc: Document,
  view: Window & typeof globalThis,
): CSSStyleSheet | null {
  const cached = stillSheets.get(doc);
  if (cached) return cached;
  const sheet = new view.CSSStyleSheet();
  try {
    sheet.replaceSync('* { transition: none !important; }');
  } catch {
    return null;
  }
  stillSheets.set(doc, sheet);
  return sheet;
}

function styleKey(doc: Document): string {
  let rules = 0;
  for (const sheet of Array.from(doc.styleSheets)) {
    try {
      rules += sheet.cssRules.length;
    } catch {}
  }
  return `${String(doc.styleSheets.length)}:${String(rules)}`;
}

function documentSheet(doc: Document): CSSStyleSheet | null {
  const view = doc.defaultView;
  if (!view || typeof view.CSSStyleSheet !== 'function') return null;
  const key = styleKey(doc);
  const cached = styleCache.get(doc);
  if (cached && cached.key === key) return cached.sheet;
  const text: string[] = [];
  const sources: CSSStyleSheet[] = [
    ...Array.from(doc.styleSheets),
    ...doc.adoptedStyleSheets,
  ];
  for (const source of sources) {
    let rules: CSSRuleList;
    try {
      rules = source.cssRules;
    } catch {
      continue;
    }
    for (const rule of Array.from(rules)) {
      if (rule instanceof view.CSSImportRule) continue;
      text.push(rule.cssText);
    }
  }
  const sheet = new view.CSSStyleSheet();
  try {
    sheet.replaceSync(text.join('\n'));
  } catch {
    return null;
  }
  styleCache.set(doc, { key, sheet });
  return sheet;
}

export function prepareDialogExitStyles(doc: Document): void {
  const view = doc.defaultView;
  if (!view || typeof view.requestIdleCallback !== 'function') return;
  view.requestIdleCallback(() => documentSheet(doc), { timeout: 2000 });
}

function scaleOf(value: string): number {
  const first = value.trim().split(/\s+/)[0] ?? '';
  if (first === '' || first === 'none') return 1;
  const parsed = first.endsWith('%')
    ? Number(first.slice(0, -1)) / 100
    : Number(first);
  return Number.isFinite(parsed) ? parsed : 1;
}

export interface DialogExitSnapshot {
  readonly copy: HTMLElement;
  readonly scrolls: readonly (readonly [Element, number, number])[];
  readonly start: {
    readonly opacity: string;
    readonly cardOpacity: string;
    readonly cardScale: number;
    readonly cardTranslate: string;
  };
  readonly bounds: {
    readonly position: string;
    readonly top: string;
    readonly left: string;
    readonly width: string;
    readonly height: string;
  };
}

export function snapshotDialog(
  overlay: HTMLElement,
): DialogExitSnapshot | null {
  const doc = overlay.ownerDocument;
  const view = doc.defaultView;
  if (
    !view ||
    typeof overlay.animate !== 'function' ||
    typeof overlay.attachShadow !== 'function' ||
    typeof view.matchMedia !== 'function' ||
    !('adoptedStyleSheets' in view.ShadowRoot.prototype) ||
    view.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
    return null;
  const shown = view.getComputedStyle(overlay);
  const liveCard = overlay.querySelector('[data-dialog-card]');
  const cardShown = liveCard ? view.getComputedStyle(liveCard) : null;
  const start = {
    opacity: shown.opacity,
    cardOpacity: cardShown?.opacity ?? '1',
    cardTranslate: cardShown?.translate ?? 'none',
    cardScale: cardShown ? scaleOf(cardShown.scale) : 1,
  };
  const copy = overlay.cloneNode(true);
  if (!(copy instanceof view.HTMLElement)) return null;
  const scrolls: (readonly [Element, number, number])[] = [];
  const from = doc.createTreeWalker(overlay, view.NodeFilter.SHOW_ELEMENT);
  const to = doc.createTreeWalker(copy, view.NodeFilter.SHOW_ELEMENT);
  for (
    let a: Node | null = from.currentNode, b: Node | null = to.currentNode;
    a && b;
    a = from.nextNode(), b = to.nextNode()
  ) {
    if (!(a instanceof view.Element) || !(b instanceof view.Element)) continue;
    if (a.scrollTop !== 0 || a.scrollLeft !== 0)
      scrolls.push([b, a.scrollTop, a.scrollLeft]);
    if (
      a instanceof view.HTMLInputElement &&
      b instanceof view.HTMLInputElement
    ) {
      b.value = a.value;
      b.checked = a.checked;
    } else if (
      a instanceof view.HTMLTextAreaElement &&
      b instanceof view.HTMLTextAreaElement
    ) {
      b.value = a.value;
    } else if (
      a instanceof view.HTMLSelectElement &&
      b instanceof view.HTMLSelectElement
    ) {
      b.selectedIndex = a.selectedIndex;
    } else if (
      a instanceof view.HTMLCanvasElement &&
      b instanceof view.HTMLCanvasElement &&
      a.width > 0 &&
      a.height > 0
    ) {
      try {
        b.getContext('2d')?.drawImage(a, 0, 0);
      } catch {}
    }
  }
  for (const embedded of Array.from(
    copy.querySelectorAll('iframe, webview, video, audio, object, embed'),
  ))
    embedded.remove();
  for (const element of Array.from(copy.querySelectorAll('[autofocus]')))
    element.removeAttribute('autofocus');
  const bounds = {
    position: shown.position,
    top: shown.top,
    left: shown.left,
    width: shown.width,
    height: shown.height,
  };
  return { copy, scrolls, start, bounds };
}

export function playDialogExit(
  snapshot: DialogExitSnapshot,
  parent: Node,
  stackBase?: HTMLElement | null,
): void {
  const doc = parent.ownerDocument;
  const view = doc?.defaultView;
  if (!doc || !view || !parent.isConnected) return;
  const sheet = documentSheet(doc);
  const still = stillSheet(doc, view);
  if (!sheet || !still) return;
  const { copy, scrolls, start, bounds } = snapshot;
  copy.style.pointerEvents = 'none';
  const host = doc.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.inert = true;
  host.style.display = 'contents';
  const root = host.attachShadow({ mode: 'closed' });
  root.adoptedStyleSheets = [sheet, still];
  const scope = doc.createElement('div');
  scope.style.display = 'contents';
  scope.className = doc.documentElement.className;
  for (const attribute of Array.from(doc.documentElement.attributes)) {
    if (attribute.name.startsWith('data-'))
      scope.setAttribute(attribute.name, attribute.value);
  }
  scope.append(copy);
  root.append(scope);
  parent.appendChild(host);
  const cover = doc.createElement('div');
  cover.setAttribute('data-canopy-browser-native-overlay', 'true');
  cover.style.position = bounds.position;
  cover.style.top = bounds.top;
  cover.style.left = bounds.left;
  cover.style.width = bounds.width;
  cover.style.height = bounds.height;
  cover.style.pointerEvents = 'none';
  parent.appendChild(cover);
  for (const [element, top, left] of scrolls) {
    element.scrollTop = top;
    element.scrollLeft = left;
  }
  const easing = drawerEase(doc);
  const card = copy.querySelector('[data-dialog-card]');
  const remove = (): void => {
    if (stackBase && leavingSheets.get(stackBase)?.card === card) {
      leavingSheets.delete(stackBase);
    }
    host.remove();
    cover.remove();
  };
  if (card && stackBase) {
    const slide = card.animate(
      [{ translate: start.cardTranslate }, { translate: SHEET_OFFSCREEN }],
      { duration: SHEET_EXIT_MS, easing, fill: 'forwards' },
    );
    leavingSheets.set(stackBase, { card, slide });
    slide.finished.then(remove, remove);
    view.setTimeout(remove, SHEET_EXIT_MS * 4);
    return;
  }
  const fade = copy.animate([{ opacity: start.opacity }, { opacity: 0 }], {
    duration: EXIT_MS,
    easing,
    fill: 'forwards',
  });
  if (card)
    card.animate(
      [
        { opacity: start.cardOpacity, scale: String(start.cardScale) },
        {
          opacity: start.cardOpacity,
          scale: String(Math.min(start.cardScale, EXIT_SCALE)),
        },
      ],
      {
        duration: EXIT_MS,
        easing,
        fill: 'forwards',
      },
    );
  fade.finished.then(remove, remove);
  view.setTimeout(remove, EXIT_MS * 4);
}
