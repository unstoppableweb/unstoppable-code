'use client';

/**
 * The spacing guide of the landing pages' development panel (Daniil,
 * 2026-12-02: "show me with colored boxes the paddings presets we have on
 * the page in a dev mode"). The space between stacked blocks draws as a
 * tinted box with its value, one colour per spacing preset, so the
 * 240 / 120 / 96 / 64 rhythm can be read at a glance. Development only:
 * `LandingGridDevTools` mounts it, and production bundles never carry it.
 */
import { useEffect, useState, type JSX } from 'react';
import { createPortal } from 'react-dom';
import styles from './landing-spacing-guide.module.css';

interface SpacingBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly value: number;
  readonly kind: 'gap' | 'between' | 'inset';
  /** Placed against the window, not the page: a pinned panel's spaces. */
  readonly pinned?: boolean;
}

/** The presets, largest first: each value takes the first bucket it reaches. */
const BUCKETS: readonly {
  readonly min: number;
  readonly className: string;
  readonly label: string;
}[] = [
  { min: 200, className: styles.s240 ?? '', label: '240' },
  { min: 112, className: styles.s120 ?? '', label: '120' },
  { min: 80, className: styles.s96 ?? '', label: '96' },
  { min: 56, className: styles.s64 ?? '', label: '64' },
  { min: 40, className: styles.s48 ?? '', label: '40–48' },
  { min: 24, className: styles.s32 ?? '', label: '24–32' },
];

const SMALLEST = { min: 0, className: styles.sSmall ?? '', label: '≤ 20' };

function bucketFor(value: number): (typeof BUCKETS)[number] {
  return BUCKETS.find((bucket) => value >= bucket.min) ?? SMALLEST;
}

/** Spaces under this are text-level detail, not layout. */
const MIN_SPACE = 8;
const OWN_ATTRIBUTE = 'data-landing-dev';
/** On an element the guide reads as one block; see `collect`. */
const ONE_BLOCK_ATTRIBUTE = 'data-landing-guide-block';
/** A row whose divider is its own bottom edge, drawn as a background (an
 * FAQ question): its text and that edge are measured, so the padding
 * between two dividers shows (Daniil, 2026-12-03: "show me paddings between
 * dividers"). */
const LINED_ROW_ATTRIBUTE = 'data-landing-guide-row';

/** A screen over the page (the phone menu): while one is open the guide
 * measures it, not the page under it (Daniil, 2026-12-03: "properly show
 * paddings and gaps when screen opened"). */
const OVERLAY_ATTRIBUTE = 'data-landing-guide-overlay';

/** A panel pinned over the page (the cookie banner's card): the guide shows
 * the true paddings inside it, from its edges to its text and buttons, and
 * the gaps between those (Daniil, 2026-12-04: "give me on spacing mode true
 * paddings in the dialog"). */
const PANEL_SELECTOR =
  '[data-landing-guide-panel], [data-testid="cookie-consent-banner"] > *';
/** Paddings are small: anything from 2px shows. */
const MIN_INSET = 2;
/** The widest space between two pieces side by side that is a set gap. */
const MAX_PIECE_GAP = 48;

function px(value: string): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

interface Bounds {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
}

const DRAWN_TAGS = new Set([
  'IMG',
  'SVG',
  'VIDEO',
  'CANVAS',
  'IFRAME',
  'INPUT',
  'TEXTAREA',
  'SELECT',
  'BUTTON',
  'PICTURE',
]);

function transparent(color: string): boolean {
  return (
    color === 'transparent' ||
    /rgba?\([^)]*,\s*0\)$/.test(color) ||
    /\/\s*0\)$/.test(color)
  );
}

/** Something the eye sees as a block: text, media, a fill, an edge. */
function isDrawn(element: Element, style: CSSStyleDeclaration): boolean {
  // A full-width band's fill, or a full-width canvas of background lines, is
  // the page's ground, not a block: its sections' spacing shows inside it.
  // Cards, tiles and windows are narrower.
  const fullBleed =
    element.getBoundingClientRect().width >=
    document.documentElement.clientWidth - 2;
  if (fullBleed) {
    for (const node of element.childNodes) {
      if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim())
        return true;
    }
    return false;
  }
  if (DRAWN_TAGS.has(element.tagName.toUpperCase())) return true;
  if (element.shadowRoot) return true;
  if (!transparent(style.backgroundColor) || style.backgroundImage !== 'none')
    return true;
  if (
    px(style.borderTopWidth) > 0 ||
    px(style.borderBottomWidth) > 0 ||
    style.boxShadow !== 'none'
  )
    return true;
  for (const node of element.childNodes) {
    if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim())
      return true;
  }
  return false;
}

/** Shown in the page's flow; an absolutely placed window still counts. */
function inFlow(style: CSSStyleDeclaration): boolean {
  return (
    style.display !== 'none' &&
    style.display !== 'contents' &&
    style.position !== 'fixed' &&
    style.visibility !== 'hidden' &&
    // Hidden until wanted, like a demo's Replay: not on the page yet.
    style.opacity !== '0'
  );
}

/** The page's header when it stays on screen: fixed, or sticky. */
function pinnedHeader(element: Element, style: CSSStyleDeclaration): boolean {
  return (
    element.tagName === 'HEADER' &&
    (style.position === 'fixed' || style.position === 'sticky')
  );
}

/**
 * The hairline dividers the landing pages draw as ::before/::after (a
 * section's top rule, the rule between feature rows). They are where a
 * section ends, so gaps run to them (Daniil, 2026-12-02: "I'd like to see
 * real gap/padding to the end of the section").
 */
function dividersOf(element: Element): Bounds[] {
  const out: Bounds[] = [];
  const rect = element.getBoundingClientRect();
  for (const pseudo of ['::before', '::after'] as const) {
    const style = getComputedStyle(element, pseudo);
    if (style.content === 'none' || style.content === 'normal') continue;
    if (style.display === 'none') continue;
    const height = px(style.height);
    const width = px(style.width);
    if (height <= 0 || height > 1.5 || width < 200) continue;
    const top =
      style.top !== 'auto'
        ? rect.top + px(style.top)
        : rect.bottom - px(style.bottom) - height;
    const left = rect.left + (rect.width - width) / 2;
    out.push({ top, bottom: top + height, left, right: left + width });
  }
  return out;
}

/**
 * Only the space between things (Daniil, 2026-12-02: "mainly show gaps, not
 * paddings inside elements"). The page is reduced to the blocks the eye sees
 * (text, media, fills, edges, dividers; a drawn block's inside is not
 * searched, so a card's or button's inner padding never shows). Then, per
 * column: for every block, each block above it that shares part of its width
 * with nothing in between marks the gap over that shared width. So a left
 * column's title shows its distance to the section's divider even when the
 * right column's art runs up to that divider.
 */
function measure(root: Element): SpacingBox[] {
  const blocks: Bounds[] = [];

  /** The part of a box its clipping ancestors leave on screen. */
  const clipTo = (box: Bounds, clip: Bounds | null): Bounds | null => {
    if (!clip) return box;
    const top = Math.max(box.top, clip.top);
    const bottom = Math.min(box.bottom, clip.bottom);
    const left = Math.max(box.left, clip.left);
    const right = Math.min(box.right, clip.right);
    return bottom > top && right > left ? { top, bottom, left, right } : null;
  };

  const collect = (element: Element, clip: Bounds | null): void => {
    if (element.closest(`[${OWN_ATTRIBUTE}]`)) return;
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    if (!inFlow(style) || rect.width < 1 || rect.height <= 0) return;
    // A sticky header rides over the page; it is measured once, at the
    // page's top, after the walk (see below).
    if (pinnedHeader(element, style)) return;
    // Decorative art (hidden from assistive tech and not interactive, like
    // the logo grid's moving tiles) is not part of the layout's spacing.
    if (
      element.getAttribute('aria-hidden') === 'true' &&
      style.pointerEvents === 'none'
    )
      return;
    // A positioned piece reaching out of its parent (a demo's Replay on the
    // window's edge) takes no room, so it splits no gap.
    const parentRect = element.parentElement?.getBoundingClientRect();
    if (
      style.position === 'absolute' &&
      parentRect !== undefined &&
      (rect.bottom > parentRect.bottom + 1 || rect.top < parentRect.top - 1)
    )
      return;
    for (const divider of dividersOf(element)) {
      const shown = clipTo(divider, clip);
      if (shown) blocks.push(shown);
    }
    // A picture made of many small pieces (the schedule's calendar) is one
    // block, ending where its drawing ends: its content box, without the
    // padding its lines fade out into. So the space from its last line to
    // the next block shows, and nothing between its pieces does (Daniil,
    // 2026-12-03: "I need to see this gap, not the ones you show").
    if (element.hasAttribute(LINED_ROW_ATTRIBUTE)) {
      for (const text of element.querySelectorAll('summary, p')) {
        // A closed answer still has a box, under its question; it is not
        // on the page.
        const details = text.closest('details');
        if (text.tagName === 'P' && details && !details.open) continue;
        const box = text.getBoundingClientRect();
        if (box.height <= 0) continue;
        const own = getComputedStyle(text);
        const shown = clipTo(
          {
            top: box.top + px(own.paddingTop),
            bottom: box.bottom - px(own.paddingBottom),
            left: box.left,
            right: box.right,
          },
          clip,
        );
        if (shown) blocks.push(shown);
      }
      if (style.backgroundImage !== 'none') {
        const line = 1 / window.devicePixelRatio;
        const shown = clipTo(
          {
            top: rect.bottom - line,
            bottom: rect.bottom,
            left: rect.left,
            right: rect.right,
          },
          clip,
        );
        if (shown) blocks.push(shown);
      }
      return;
    }
    if (element.hasAttribute(ONE_BLOCK_ATTRIBUTE)) {
      const shown = clipTo(
        {
          top: rect.top + px(style.paddingTop),
          bottom: rect.bottom - px(style.paddingBottom),
          left: rect.left + px(style.paddingLeft),
          right: rect.right - px(style.paddingRight),
        },
        clip,
      );
      if (shown) blocks.push(shown);
      return;
    }
    if (isDrawn(element, style)) {
      // Inline text (a link in a list) is measured by its line, as block
      // text is, not by its glyphs' box a few pixels shorter.
      const parent = element.parentElement?.getBoundingClientRect();
      const box =
        style.display === 'inline' && parent
          ? {
              top: parent.top,
              bottom: parent.bottom,
              left: rect.left,
              right: rect.right,
            }
          : rect;
      const shown = clipTo(box, clip);
      if (shown) blocks.push(shown);
      return;
    }
    // A box that clips its content (the logo grid's moving tiles) cuts what
    // its children show.
    const clips =
      style.overflowX !== 'visible' || style.overflowY !== 'visible';
    const inner = clips ? clipTo(rect, clip) : clip;
    if (clips && !inner) return;
    for (const child of element.children) collect(child, inner);
  };
  const overlay = root.querySelector(`[${OVERLAY_ATTRIBUTE}]`);
  if (overlay) {
    // The screen's own blocks, between its top edge (the header's foot) and
    // its bottom edge.
    const frame = overlay.getBoundingClientRect();
    const clip = {
      top: frame.top,
      bottom: frame.bottom,
      left: frame.left,
      right: frame.right,
    };
    for (const child of overlay.children) collect(child, clip);
    blocks.push({ ...clip, bottom: clip.top }, { ...clip, top: clip.bottom });
  } else {
    collect(root, null);
    // A fixed header (the home page's) stands at the page's top with room
    // left for it in the flow, and a sticky one (the download page's)
    // starts there: the first block's space is measured from the header's
    // bottom edge at the page's top, not from the top of the page or from
    // the header's logo (Daniil, 2026-12-03).
    const header = root.querySelector('header');
    if (header && pinnedHeader(header, getComputedStyle(header))) {
      const rect = header.getBoundingClientRect();
      const top = -window.scrollY;
      blocks.push({
        top,
        bottom: top + rect.height,
        left: rect.left,
        right: rect.right,
      });
    }
    // The page's top and end are edges too, so the space above the first
    // block (the header's top) and under the last one show.
    const pageWidth = document.documentElement.clientWidth;
    const start = -window.scrollY;
    const end = document.documentElement.scrollHeight - window.scrollY;
    blocks.push(
      { top: start, bottom: start, left: 0, right: pageWidth },
      { top: end, bottom: end, left: 0, right: pageWidth },
    );
  }

  const sx = window.scrollX;
  const sy = window.scrollY;
  const boxes: SpacingBox[] = [];
  const seen = new Set<string>();
  const byBottom = [...blocks].sort((a, b) => b.bottom - a.bottom);
  for (const below of blocks) {
    // Each block above, nearest first; a span stays open until a nearer
    // block above has covered it.
    let open: { left: number; right: number }[] = [
      { left: below.left, right: below.right },
    ];
    for (const above of byBottom) {
      if (open.length === 0) break;
      if (above === below || above.bottom > below.top + 0.5) continue;
      const next: { left: number; right: number }[] = [];
      for (const span of open) {
        const left = Math.max(span.left, above.left);
        const right = Math.min(span.right, above.right);
        if (right - left < 1) {
          next.push(span);
          continue;
        }
        const space = below.top - above.bottom;
        // A real gap is shared by most of the narrower block's width, not a
        // sliver beside a short line.
        const narrower = Math.min(
          below.right - below.left,
          above.right - above.left,
        );
        const shared = right - left >= narrower * 0.6;
        const key = `${Math.round(left)}:${Math.round(above.bottom)}:${Math.round(right)}`;
        if (
          shared &&
          space >= MIN_SPACE &&
          right - left >= MIN_SPACE &&
          !seen.has(key)
        ) {
          seen.add(key);
          boxes.push({
            left: left + sx,
            top: above.bottom + sy,
            width: right - left,
            height: space,
            value: space,
            kind: 'gap',
          });
        }
        if (left - span.left >= 1) next.push({ left: span.left, right: left });
        if (span.right - right >= 1)
          next.push({ left: right, right: span.right });
      }
      open = next;
    }
  }
  // Where two sections are staggered, their one gap stands for the column
  // gaps that run past it from the same edges (a text column's foot down to
  // the next card, a card's foot down to the next text): those are larger
  // and say less (Daniil, 2026-12-03: "remove these 608 and 260, just 240").
  const between = staggered(blocks, sx, sy);
  const columns = smallestPerEdge(mergeRows(boxes)).filter(
    (box) =>
      !between.some(
        (gap) =>
          box.height > gap.height + 1 &&
          box.left < gap.left + gap.width - 1 &&
          box.left + box.width > gap.left + 1 &&
          (Math.abs(box.top - gap.top) <= 1 ||
            Math.abs(box.top + box.height - (gap.top + gap.height)) <= 1),
      ),
  );
  return [...columns, ...between];
}

/** A panel's pieces: its lines of text and its controls. */
function panelPieces(panel: Element): Bounds[] {
  const pieces: Bounds[] = [];
  const walk = (element: Element): void => {
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    // Screen-reader-only text keeps a 1px box.
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      rect.width < 2 ||
      rect.height < 2
    )
      return;
    const ownText = [...element.childNodes].some(
      (node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim(),
    );
    if (DRAWN_TAGS.has(element.tagName.toUpperCase()) || ownText) {
      pieces.push({
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
      });
      return;
    }
    for (const child of element.children) walk(child);
  };
  for (const child of panel.children) walk(child);
  return pieces;
}

/**
 * The spaces inside a pinned panel. For each piece: the space above it and
 * to its left, up to the nearest piece or the panel's edge, and the space
 * to the panel's bottom and right edges where nothing stands between.
 * Spaces above or below that share an edge join into one band.
 */
function measurePanel(panel: Element): SpacingBox[] {
  const frame = panel.getBoundingClientRect();
  const pieces = panelPieces(panel);
  const out: SpacingBox[] = [];
  /** The spaces above and below a piece; the rest are beside one. */
  const upright = new Set<SpacingBox>();
  const add = (
    left: number,
    top: number,
    right: number,
    bottom: number,
    value: number,
    stacked: boolean,
  ): void => {
    if (value < MIN_INSET) return;
    const box: SpacingBox = {
      left,
      top,
      width: right - left,
      height: bottom - top,
      value,
      kind: 'inset',
      pinned: true,
    };
    out.push(box);
    if (stacked) upright.add(box);
  };
  const sharesWidth = (a: Bounds, b: Bounds): boolean =>
    Math.min(a.right, b.right) - Math.max(a.left, b.left) >= 1;
  const sharesHeight = (a: Bounds, b: Bounds): boolean =>
    Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) >= 1;
  for (const piece of pieces) {
    const others = pieces.filter((other) => other !== piece);
    const above = others.filter(
      (other) => other.bottom <= piece.top + 0.5 && sharesWidth(other, piece),
    );
    const below = others.filter(
      (other) => other.top >= piece.bottom - 0.5 && sharesWidth(other, piece),
    );
    const before = others.filter(
      (other) => other.right <= piece.left + 0.5 && sharesHeight(other, piece),
    );
    const after = others.filter(
      (other) => other.left >= piece.right - 0.5 && sharesHeight(other, piece),
    );
    const ceiling = Math.max(frame.top, ...above.map((other) => other.bottom));
    add(piece.left, ceiling, piece.right, piece.top, piece.top - ceiling, true);
    if (below.length === 0)
      add(
        piece.left,
        piece.bottom,
        piece.right,
        frame.bottom,
        frame.bottom - piece.bottom,
        true,
      );
    const wall = Math.max(frame.left, ...before.map((other) => other.right));
    // The stretch that pushes two groups of buttons apart is leftover room,
    // not a spacing value.
    if (before.length === 0 || piece.left - wall <= MAX_PIECE_GAP)
      add(wall, piece.top, piece.left, piece.bottom, piece.left - wall, false);
    if (after.length === 0)
      add(
        piece.right,
        piece.top,
        frame.right,
        piece.bottom,
        frame.right - piece.right,
        false,
      );
  }
  // One band for the spaces that stand on the same two edges (the three
  // buttons' space under the text; their space over the panel's foot).
  const bands: SpacingBox[] = [];
  for (const box of out) {
    const twin = upright.has(box)
      ? bands.findIndex(
          (other) =>
            upright.has(other) &&
            Math.abs(other.top - box.top) <= 0.5 &&
            Math.abs(other.height - box.height) <= 0.5,
        )
      : -1;
    const other = twin >= 0 ? bands[twin] : undefined;
    if (!other) {
      bands.push(box);
      continue;
    }
    const left = Math.min(other.left, box.left);
    const right = Math.max(other.left + other.width, box.left + box.width);
    const band = { ...other, left, width: right - left };
    upright.add(band);
    bands[twin] = band;
  }
  return bands;
}

/** How far apart sideways two staggered blocks may be: a column gutter. */
const STAGGER_GUTTER = 200;
/** Staggered blocks are layout pieces (a card, a text column), not details. */
const STAGGER_MIN_WIDTH = 200;
const STAGGER_MIN_HEIGHT = 160;

/**
 * The least space between two sections whose blocks do not share a column
 * (Daniil, 2026-12-03: "show the min spacing between section"): a card on
 * the right ends, and the next row's card on the left starts lower down.
 * Nothing is above the lower one in its own column, so the column pass
 * misses the pair. It shows when the two sit side by side across a gutter
 * and nothing else stands in the band between them: then the upper one's
 * foot is the end of its row and the lower one's head the start of the
 * next. Drawn across the width of both.
 */
function staggered(
  blocks: readonly Bounds[],
  sx: number,
  sy: number,
): SpacingBox[] {
  const out: SpacingBox[] = [];
  const seen = new Set<string>();
  const wide = blocks.filter(
    (block) =>
      block.right - block.left >= STAGGER_MIN_WIDTH &&
      block.bottom - block.top >= STAGGER_MIN_HEIGHT,
  );
  for (const below of wide) {
    for (const above of wide) {
      if (above === below) continue;
      const space = below.top - above.bottom;
      if (space < MIN_SPACE) continue;
      // Side by side: no shared width, and no more than a gutter apart.
      const apart =
        above.left >= below.right
          ? above.left - below.right
          : below.left >= above.right
            ? below.left - above.right
            : -1;
      if (apart < 0 || apart > STAGGER_GUTTER) continue;
      const left = Math.min(above.left, below.left);
      const right = Math.max(above.right, below.right);
      const clear = blocks.every(
        (other) =>
          other === above ||
          other === below ||
          other.right <= left + 1 ||
          other.left >= right - 1 ||
          other.bottom <= above.bottom + 0.5 ||
          // A hairline standing on the lower block's head (a row's rule,
          // a pixel over its card) is that block's edge, not a third thing.
          other.top >= below.top - 2,
      );
      if (!clear) continue;
      const key = `${Math.round(left)}:${Math.round(above.bottom)}:${Math.round(below.top)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        left: left + sx,
        top: above.bottom + sy,
        width: right - left,
        height: space,
        value: space,
        kind: 'between',
      });
    }
  }
  return out;
}

/**
 * Gaps from one edge to several blocks below it (a divider over a title and
 * a subtitle) read as that edge's spacing: only the smallest shows, over
 * their whole span (Daniil, 2026-12-02: "in such cases, show smaller
 * padding/gap from two").
 */
function smallestPerEdge(boxes: SpacingBox[]): SpacingBox[] {
  const groups: SpacingBox[][] = [];
  for (const box of boxes) {
    const group = groups.find((members) =>
      members.some((other) => Math.abs(other.top - box.top) <= 1),
    );
    if (group) group.push(box);
    else groups.push([box]);
  }
  return groups.map((members) => {
    const smallest = members.reduce((a, b) => (b.height < a.height ? b : a));
    const left = Math.min(...members.map((box) => box.left));
    const right = Math.max(...members.map((box) => box.left + box.width));
    return { ...smallest, left, width: right - left };
  });
}

/**
 * Gaps that end on the same edge and start within a few pixels (a row of
 * logos above one divider) read as one gap: the smaller, over their union.
 */
function mergeRows(boxes: SpacingBox[]): SpacingBox[] {
  const merged: SpacingBox[] = [];
  const sorted = [...boxes].sort(
    (a, b) => a.top + a.height - (b.top + b.height) || a.left - b.left,
  );
  for (const box of sorted) {
    const bottom = box.top + box.height;
    const index = merged.findIndex(
      (other) =>
        Math.abs(other.top + other.height - bottom) <= 1 &&
        Math.abs(other.top - box.top) <= 4,
    );
    const other = index >= 0 ? merged[index] : undefined;
    if (!other) {
      merged.push(box);
      continue;
    }
    // The smaller of the two, as everywhere in the guide.
    const top = Math.max(other.top, box.top);
    const left = Math.min(other.left, box.left);
    const right = Math.max(other.left + other.width, box.left + box.width);
    const end = Math.max(other.top + other.height, bottom);
    merged[index] = {
      left,
      top,
      width: right - left,
      height: end - top,
      value: end - top,
      kind: 'gap',
    };
  }
  return merged;
}

export function LandingSpacingGuide(): JSX.Element | null {
  const [boxes, setBoxes] = useState<readonly SpacingBox[]>([]);

  useEffect(() => {
    let frame = 0;
    const update = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() =>
        setBoxes([
          ...measure(document.body),
          ...[...document.querySelectorAll(PANEL_SELECTOR)].flatMap(
            measurePanel,
          ),
        ]),
      );
    };
    update();
    // A pinned panel comes, goes and changes size without the page's size
    // changing: its box is checked twice a second.
    let panels = '';
    const watch = window.setInterval(() => {
      const next = [...document.querySelectorAll(PANEL_SELECTOR)]
        .map((panel) => {
          const rect = panel.getBoundingClientRect();
          return `${rect.left}:${rect.top}:${rect.width}:${rect.height}`;
        })
        .join('|');
      if (next === panels) return;
      panels = next;
      update();
    }, 500);
    window.addEventListener('resize', update);
    const observer = new ResizeObserver(update);
    observer.observe(document.body);
    // A screen opening or closing over the page changes no size: the header
    // says so on its attributes, and the screen's pieces are measured again
    // once each has finished moving into place.
    const screens = new MutationObserver(update);
    screens.observe(document.body, {
      attributeFilter: ['data-menu-open', 'data-menu-closing'],
      attributes: true,
      subtree: true,
    });
    const settled = (event: AnimationEvent): void => {
      if (
        event.target instanceof Element &&
        event.target.closest(`[${OVERLAY_ATTRIBUTE}]`)
      )
        update();
    };
    document.addEventListener('animationend', settled);
    return () => {
      cancelAnimationFrame(frame);
      window.clearInterval(watch);
      window.removeEventListener('resize', update);
      observer.disconnect();
      screens.disconnect();
      document.removeEventListener('animationend', settled);
    };
  }, []);

  const counts = new Map<string, number>();
  for (const box of boxes) {
    const label = bucketFor(box.value).label;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }

  const pinnedTops = boxes.filter((box) => box.pinned).map((box) => box.top);
  const panelTop = pinnedTops.length > 0 ? Math.min(...pinnedTops) : null;

  return createPortal(
    <div
      aria-hidden="true"
      className={styles.layer}
      {...{ [OWN_ATTRIBUTE]: '' }}
    >
      {boxes.map((box, index) => (
        <div
          className={`${styles.box} ${bucketFor(box.value).className}`}
          data-kind={box.kind}
          data-pinned={box.pinned ? '' : undefined}
          key={index}
          style={{
            left: box.left,
            top: box.top,
            width: box.width,
            height: box.height,
          }}
        >
          {box.pinned || (box.height >= 12 && box.width >= 20) ? (
            <span>{Math.round(box.value)}</span>
          ) : null}
        </div>
      ))}
      <div
        className={styles.legend}
        // Over a pinned panel at the window's foot, not on it.
        style={
          panelTop === null
            ? undefined
            : { bottom: window.innerHeight - panelTop + 12 }
        }
      >
        {[...BUCKETS, SMALLEST].map((bucket) => (
          <div
            className={`${styles.legendRow} ${bucket.className}`}
            key={bucket.label}
          >
            <i />
            {bucket.label}
            <b>{counts.get(bucket.label) ?? 0}</b>
          </div>
        ))}
        <div className={styles.legendNote}>Space between blocks</div>
      </div>
    </div>,
    document.body,
  );
}
