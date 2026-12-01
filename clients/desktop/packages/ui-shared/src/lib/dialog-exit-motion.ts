/**
 * Dialog close motion (`DialogModal`).
 *
 * A dialog nearly always leaves by being unmounted, so it cannot animate
 * itself out: its owner removes it in one frame. Instead, as it unmounts, a
 * copy of what it last showed is drawn where it was, and that copy fades and
 * settles away in 150ms, then is removed. Every dialog gets the same exit
 * without its owner keeping it mounted.
 *
 * The copy is a picture, not a dialog. It lives in a closed shadow root, so
 * no query, test, or assistive technology sees it, and nothing in it can be
 * pressed or focused (`inert`, no pointer events). It takes the document's
 * styles through one adopted sheet, built once at idle and rebuilt only when
 * the document's stylesheets change. Where a part is missing (shadow roots,
 * adoptable sheets, or Web Animations, as in tests' DOMs), there is no copy:
 * the dialog closes at once, as before.
 */

/** How long the copy takes to go. Exits are quicker than entrances. */
const EXIT_MS = 150;
/** The card settles to this size as it fades (it rises from 96% on open). */
const EXIT_SCALE = 0.97;
/** The app's entrance curve (`--ease-drawer`), when the token can't be read. */
const FALLBACK_EASE = 'cubic-bezier(0.32, 0.72, 0, 1)';

interface StyleCacheEntry {
  readonly key: string;
  readonly sheet: CSSStyleSheet;
}

const styleCache = new WeakMap<Document, StyleCacheEntry>();
const stillSheets = new WeakMap<Document, CSSStyleSheet>();

/**
 * Turns transitions off in the copy. Its elements are new to the page, so
 * without this their entrance (`@starting-style`) would play again, and the
 * card would fade in while the copy fades out.
 */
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

/** Changes when a stylesheet is added, removed, or gains or loses rules. */
function styleKey(doc: Document): string {
  let rules = 0;
  for (const sheet of Array.from(doc.styleSheets)) {
    try {
      rules += sheet.cssRules.length;
    } catch {
      // A cross-origin sheet's rules can't be read; it has none to copy.
    }
  }
  return `${String(doc.styleSheets.length)}:${String(rules)}`;
}

/** Every rule the document applies, as one sheet a shadow root can adopt. */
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
      // An adopted sheet may not import; the imported rules are listed by
      // their own sheet anyway.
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

/**
 * Build the styles a dialog's exit copy needs while the browser is idle, so
 * the first close does not pay for it.
 */
export function prepareDialogExitStyles(doc: Document): void {
  const view = doc.defaultView;
  if (!view || typeof view.requestIdleCallback !== 'function') return;
  view.requestIdleCallback(() => documentSheet(doc), { timeout: 2000 });
}

/**
 * A computed `scale` as one number: `none`, `0.96`, `0.96 0.96` or `96% 96%`
 * (the card scales evenly), 1 when it can't be read.
 */
function scaleOf(value: string): number {
  const first = value.trim().split(/\s+/)[0] ?? '';
  if (first === '' || first === 'none') return 1;
  const parsed = first.endsWith('%')
    ? Number(first.slice(0, -1)) / 100
    : Number(first);
  return Number.isFinite(parsed) ? parsed : 1;
}

/** A copy of a dialog as it stood at its last frame, ready to be drawn. */
export interface DialogExitSnapshot {
  readonly copy: HTMLElement;
  /** Scroll offsets to restore once the copy is in the document. */
  readonly scrolls: readonly (readonly [Element, number, number])[];
  /**
   * Where the entrance stood, so a dialog closed while still opening leaves
   * from there instead of jumping to full size first.
   */
  readonly start: {
    readonly opacity: string;
    readonly cardOpacity: string;
    readonly cardScale: number;
  };
  /**
   * Where the overlay sat in its parent (computed `position`, `top`, `left`,
   * `width`, `height`): a dialog contained in one pane covers only that pane.
   */
  readonly bounds: {
    readonly position: string;
    readonly top: string;
    readonly left: string;
    readonly width: string;
    readonly height: string;
  };
}

/**
 * Copy the dialog while it is still on screen: its markup, and what markup
 * does not hold (scroll offsets, field values, drawn canvases). Media and
 * embedded documents are left out: they would load again.
 */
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
    // Under reduced motion the app's transitions run at once, so the dialog
    // goes at once too: no copy.
    view.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
    return null;
  const shown = view.getComputedStyle(overlay);
  const liveCard = overlay.querySelector('[data-dialog-card]');
  const cardShown = liveCard ? view.getComputedStyle(liveCard) : null;
  const start = {
    opacity: shown.opacity,
    cardOpacity: cardShown?.opacity ?? '1',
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
      } catch {
        // A canvas that can't be read (another context type) stays blank.
      }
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

/**
 * Draw the copy in `parent` (where the dialog was) and let it go: the scrim
 * and card fade out together while the card settles to 97%.
 */
export function playDialogExit(
  snapshot: DialogExitSnapshot,
  parent: Node,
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
  // The copy's rules that depend on the page (`.dark …`, theme attributes)
  // look for an ancestor inside the shadow root: this one carries the
  // root element's classes and data attributes.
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
  // The copy is inert and hidden from assistive technology, so the desktop
  // Browser pane's overlay check (which skips such elements and can't see
  // into the shadow root) would draw the live page over it. This empty,
  // click-through stand-in keeps the pane covered until the copy is gone.
  // It sits where the dialog's overlay sat, in the same parent, so panes
  // outside a contained dialog stay live.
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
  const easing =
    view
      .getComputedStyle(doc.documentElement)
      .getPropertyValue('--ease-drawer')
      .trim() || FALLBACK_EASE;
  const remove = (): void => {
    host.remove();
    cover.remove();
  };
  const fade = copy.animate([{ opacity: start.opacity }, { opacity: 0 }], {
    duration: EXIT_MS,
    easing,
    fill: 'forwards',
  });
  const card = copy.querySelector('[data-dialog-card]');
  if (card)
    card.animate(
      [
        { opacity: start.cardOpacity, scale: String(start.cardScale) },
        {
          opacity: start.cardOpacity,
          // Never grows: a card caught small settles from where it was.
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
  // Never left behind, even if the animation is cancelled or never runs.
  view.setTimeout(remove, EXIT_MS * 4);
}
