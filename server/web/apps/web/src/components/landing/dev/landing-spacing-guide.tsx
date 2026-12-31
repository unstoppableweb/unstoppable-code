'use client';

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
  readonly pinned?: boolean;
}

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

const MIN_SPACE = 8;
const OWN_ATTRIBUTE = 'data-landing-dev';
const ONE_BLOCK_ATTRIBUTE = 'data-landing-guide-block';
const LINED_ROW_ATTRIBUTE = 'data-landing-guide-row';

const OVERLAY_ATTRIBUTE = 'data-landing-guide-overlay';

const PANEL_SELECTOR =
  '[data-landing-guide-panel], [data-testid="cookie-consent-banner"] > *';
const MIN_INSET = 2;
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

function isDrawn(element: Element, style: CSSStyleDeclaration): boolean {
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

function inFlow(style: CSSStyleDeclaration): boolean {
  return (
    style.display !== 'none' &&
    style.display !== 'contents' &&
    style.position !== 'fixed' &&
    style.visibility !== 'hidden' &&
    style.opacity !== '0'
  );
}

function pinnedHeader(element: Element, style: CSSStyleDeclaration): boolean {
  return (
    element.tagName === 'HEADER' &&
    (style.position === 'fixed' || style.position === 'sticky')
  );
}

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

function measure(root: Element): SpacingBox[] {
  const blocks: Bounds[] = [];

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
    if (pinnedHeader(element, style)) return;
    if (
      element.getAttribute('aria-hidden') === 'true' &&
      style.pointerEvents === 'none'
    )
      return;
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
    if (element.hasAttribute(LINED_ROW_ATTRIBUTE)) {
      for (const text of element.querySelectorAll('summary, p')) {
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
    const clips =
      style.overflowX !== 'visible' || style.overflowY !== 'visible';
    const inner = clips ? clipTo(rect, clip) : clip;
    if (clips && !inner) return;
    for (const child of element.children) collect(child, inner);
  };
  const overlay = root.querySelector(`[${OVERLAY_ATTRIBUTE}]`);
  if (overlay) {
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

function panelPieces(panel: Element): Bounds[] {
  const pieces: Bounds[] = [];
  const walk = (element: Element): void => {
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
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

function measurePanel(panel: Element): SpacingBox[] {
  const frame = panel.getBoundingClientRect();
  const pieces = panelPieces(panel);
  const out: SpacingBox[] = [];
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

const STAGGER_GUTTER = 200;
const STAGGER_MIN_WIDTH = 200;
const STAGGER_MIN_HEIGHT = 160;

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
