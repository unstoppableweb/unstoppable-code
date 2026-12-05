/**
 * The "Bring your own subscriptions" blocks: the providers' marks on
 * blocks of an upright grid, in a strip under the section's head as wide
 * as the layout, sliding down one column at a time (Daniil, 2026-12-01 and
 * 2026-12-03). Ported from the home redesign lab's
 * `illustrations/reveal/RevealTitle.tsx` (its Columns path) and the band's
 * grid lines from `illustrations/raystyle/RayCanvas.tsx`.
 *
 * Plain DOM, loaded only when the section nears the viewport
 * (`./provider-blocks-alt.tsx`). Every few seconds one column of blocks
 * glides down one chess step (two cells) on the grid, eased. A block takes
 * a mark no other visible block carries, the least recently shown.
 * The clock runs only while the band is on screen and the tab is visible;
 * with reduced motion the blocks are placed once and never move.
 */

export interface ProviderBlocksClasses {
  readonly tile: string;
  readonly body: string;
  readonly shape: string;
  readonly mark: string;
  readonly lines: string;
  /** The provider's name under its mark, shown while the block is hovered. */
  readonly label: string;
}

export interface ProviderBlocksOptions {
  /**
   * The strip's box. The blocks run the layout's whole width, from its first
   * line to its last, in rows that start on the box's own top, and the box
   * is made `BAND_ROWS` blocks tall.
   */
  readonly box: HTMLElement;
  /** The landing grid row the blocks align to. */
  readonly grid: HTMLElement;
  /** The section's title: the blocks are laid out again when it resizes. */
  readonly text: HTMLElement;
  /** One element per provider, holding its mark, in the list's order. */
  readonly marks: readonly HTMLElement[];
  readonly classes: ProviderBlocksClasses;
  readonly reducedMotion: boolean;
}

/** A strip holds this many whole rows of blocks, and three tenths of a row
 * above and below them, fading out: 540 tall at the full width (Daniil,
 * 2026-12-03). */
const BAND_ROWS = 3;
const BAND_EDGE_ROWS = 0.3;
/** How many equal blocks a strip has across. */
const BAND_COLUMNS = 8;
/** On a phone the band is four blocks across, so a block stays a block. */
const BAND_COLUMNS_PHONE = 4;
const BAND_PHONE_BELOW = 720;

/** The grid's angle: upright (Daniil, 2026-12-03: "let's try 0 angle
 * here"; it was a 15° ray grid). */
const ANGLE = 0;
const T = Math.tan(ANGLE);
/** One column's move takes MOVE_SECONDS; a column moves every STEP_SECONDS. */
const MOVE_SECONDS = 2;
const STEP_SECONDS = 4;
/** The grid lines are the calendar section's (Daniil, 2026-12-03): the
 * line colour, whole, a hairline wide; a strip's run this far past the
 * layout into the page's margin, clearing over that length, as the
 * calendar's hour lines do (its `--week-pad`). */
const LINE_ALPHA = 1;
const LINE_OVER_WIDE = 64;
const LINE_OVER = 24;
const LINE_OVER_WIDE_FROM = 1320;

function hash(n: number, salt: number): number {
  const x = Math.sin(n * 127.1 + salt * 311.7) * 43758.5453;
  return x - Math.floor(x);
}

function easeInOut(u: number): number {
  return u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2;
}

function progress(seconds: number): number {
  return easeInOut(Math.min(1, Math.max(0, seconds / MOVE_SECONDS)));
}

interface Geometry {
  /** Page x of the blocks' grid origin, and a block's width. */
  readonly x0: number;
  readonly c: number;
  /** A block's upright, c / cos of the angle (square before the shear), and its height. */
  readonly v: number;
  readonly h: number;
  /** How many columns of blocks. */
  readonly n: number;
  /** The box's page top, height and page left. */
  readonly top: number;
  readonly height: number;
  readonly left: number;
  /** The column edges (page x), one more than the columns. */
  readonly edges: readonly number[];
}

/** A column's left edge (page x) and its width. */
function columnLeft(g: Geometry, ci: number): number {
  return g.edges[ci] ?? g.x0 + ci * g.c;
}

function columnWidth(g: Geometry, ci: number): number {
  const left = g.edges[ci];
  const right = g.edges[ci + 1];
  return left === undefined || right === undefined ? g.c : right - left;
}

interface Shown {
  readonly tile: HTMLElement;
  readonly ci: number;
  readonly q: number;
  readonly j: number;
}

function measure(options: ProviderBlocksOptions): Geometry | null {
  const { box, grid } = options;
  const style = getComputedStyle(grid);
  const tracks = style.gridTemplateColumns
    .split(' ')
    .map(parseFloat)
    .filter((n) => !Number.isNaN(n));
  if (tracks.length < 2) return null;
  const rect = grid.getBoundingClientRect();
  const layoutX0 =
    rect.left + window.scrollX + (parseFloat(style.paddingLeft) || 0);
  const boxRect = box.getBoundingClientRect();
  // Equal blocks from the layout's first line to its last, off its column
  // lines (Daniil, 2026-12-03: "less columns but equal, no need to follow
  // grid"): BAND_COLUMNS of them, each square.
  const across =
    window.innerWidth < BAND_PHONE_BELOW ? BAND_COLUMNS_PHONE : BAND_COLUMNS;
  // The layout's content width: its box without its side padding (the
  // phone layout has gutters, so columns times pitch would overshoot).
  const width =
    (rect.width -
      (parseFloat(style.paddingLeft) || 0) -
      (parseFloat(style.paddingRight) || 0)) /
    across;
  const exact = Array.from(
    { length: across + 1 },
    (_, ci) => layoutX0 + ci * width,
  );
  // Whole pixels, across and down, so a block's own hairlines (its top
  // and bottom borders, in the sheet) and the canvas's uprights are crisp
  // and meet.
  const edges = exact.map(Math.round);
  const row = Math.round(width);
  return {
    x0: layoutX0,
    c: width,
    v: row,
    h: row,
    n: across,
    // The rows count from half a block above the box's top.
    top: Math.round((1 - BAND_EDGE_ROWS) * row),
    height: Math.round((BAND_ROWS + 2 * BAND_EDGE_ROWS) * row),
    left: boxRect.left + window.scrollX,
    edges,
  };
}

/** The band's grid lines around the blocks, on a canvas the box holds. */
function drawLines(canvas: HTMLCanvasElement, g: Geometry, ink: string): void {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  const context = canvas.getContext('2d');
  if (!context) return;
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.clearRect(0, 0, w, h);
  context.lineWidth = 1 / dpr;
  context.strokeStyle = ink;
  // The mask is the page's solid ink; the line colour is see-through.
  const solid = getComputedStyle(canvas.parentElement ?? canvas).color;
  context.globalAlpha = LINE_ALPHA;
  context.beginPath();
  // x relative to the blocks' grid origin; y relative to the page's top.
  const px = g.left - g.x0;
  const py = g.top;
  const upright = (pageX: number): void => {
    const x = Math.round((pageX - g.left) * dpr) / dpr + 0.5 / dpr;
    context.moveTo(x, 0);
    context.lineTo(x, h);
  };
  for (const edge of g.edges) upright(edge);
  // Diagonals: page y = j·v − grid x·tan.
  const j0 = Math.floor((py + px * T) / g.v) - 1;
  const j1 = Math.ceil((py + h + (px + w) * T) / g.v) + 1;
  for (let j = j0; j <= j1; j++) {
    // On the device's pixels, so a line is one crisp pixel, not two faint ones.
    const snap = (y: number): number =>
      T === 0 ? Math.round(y * dpr) / dpr + 0.5 / dpr : y;
    const y = snap(j * g.v - px * T - py);
    // The row lines are the blocks' borders, which move with them (Daniil,
    // 2026-12-03); the canvas has only their ends, out in the page's margin
    // on each side.
    const first = g.edges[0] ?? g.x0;
    const last = g.edges[g.edges.length - 1] ?? first;
    context.moveTo(0, y);
    context.lineTo(first - g.left, y);
    context.moveTo(last - g.left, y);
    context.lineTo(w, y);
  }
  context.stroke();
  // Only around the blocks: in over the page's margin left of them and out
  // over the margin right of them.
  const over =
    window.innerWidth >= LINE_OVER_WIDE_FROM ? LINE_OVER_WIDE : LINE_OVER;
  const a = columnLeft(g, 0) - over - g.left;
  const b = columnLeft(g, g.n - 1) + columnWidth(g, g.n - 1) + over - g.left;
  const across = `linear-gradient(to right, transparent ${String(a)}px, ${solid} ${String(a + over)}px, ${solid} ${String(b - over)}px, transparent ${String(b)}px)`;
  // The strip fades at its top and bottom edges in its sheet.
  canvas.style.maskImage = across;
  canvas.style.maskComposite = 'intersect';
}

function makeTile(classes: ProviderBlocksClasses): HTMLElement {
  const tile = document.createElement('div');
  tile.className = classes.tile;
  tile.style.visibility = 'hidden';
  const body = document.createElement('div');
  body.className = classes.body;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', classes.shape);
  svg.setAttribute('aria-hidden', 'true');
  svg.append(document.createElementNS('http://www.w3.org/2000/svg', 'polygon'));
  const mark = document.createElement('span');
  mark.className = classes.mark;
  mark.setAttribute('aria-hidden', 'true');
  const label = document.createElement('span');
  label.className = classes.label;
  body.append(svg, mark, label);
  tile.append(body);
  return tile;
}

function sizeTile(tile: HTMLElement, g: Geometry, width: number): void {
  tile.style.width = `${String(width)}px`;
  tile.style.height = `${String(g.h)}px`;
  // The mark lies on the block like print on an isometric cube's side: its
  // horizontal axis turns up the lane at its true length, the vertical
  // stays upright.
  tile.style.setProperty(
    '--pb-face',
    `matrix(${Math.cos(ANGLE).toFixed(4)}, ${(-Math.sin(ANGLE)).toFixed(4)}, 0, 1, 0, 0)`,
  );
  tile.style.setProperty('--pb-climb', `${String(g.c * T)}px`);
  tile.style.setProperty('--pb-tan', T.toFixed(4));
  // 36% of the block's width (Daniil, 2026-12-01).
  tile.style.setProperty('--pb-mark', `${String(Math.round(g.c * 0.36))}px`);
  const svg = tile.querySelector('svg');
  svg?.setAttribute('viewBox', `0 0 ${String(width)} ${String(g.h)}`);
  svg
    ?.querySelector('polygon')
    ?.setAttribute(
      'points',
      `0,${String(g.c * T)} ${String(width)},0 ${String(width)},${String(g.v)} 0,${String(g.h)}`,
    );
}

/** Starts the blocks in `options.box`; returns the cleanup. */
export function mountProviderBlocks(
  options: ProviderBlocksOptions,
): () => void {
  const { box, classes, marks, reducedMotion } = options;
  const logoCount = marks.length;
  if (logoCount === 0) return (): void => undefined;
  const canvas = document.createElement('canvas');
  canvas.className = classes.lines;
  canvas.setAttribute('aria-hidden', 'true');
  const layer = document.createElement('div');
  box.append(canvas, layer);
  // The line colour, resolved through the canvas's own colour.
  canvas.style.color = 'var(--line-primary)';
  const ink = getComputedStyle(canvas).color;

  let geometry: Geometry | null = null;
  /** Per column, the tiles not showing a block. */
  let free: HTMLElement[][] = [];
  const bound = new Map<string, HTMLElement>();
  const assigned = new Map<string, number>();
  const lastShown: number[] = [];
  let showCount = 0;
  const shownLogo = new Map<HTMLElement, number>();
  const lastTop = new Map<HTMLElement, number>();
  /** Tiles that took a block this frame: they fade from the next one on. */
  const fresh = new Set<HTMLElement>();
  /** Enough tiles per column to span the band, two cells apart. */
  let perColumn = 0;

  const layout = (): void => {
    geometry = measure(options);
    layer.replaceChildren();
    bound.clear();
    assigned.clear();
    shownLogo.clear();
    lastTop.clear();
    fresh.clear();
    free = [];
    const g = geometry;
    if (!g || g.n === 0) return;
    box.style.height = `${String(g.height)}px`;
    drawLines(canvas, g, ink);
    perColumn = Math.ceil(g.height / (2 * g.v)) + 3;
    for (let ci = 0; ci < g.n; ci++) {
      const column: HTMLElement[] = [];
      for (let i = 0; i < perColumn; i++) {
        const tile = makeTile(classes);
        sizeTile(tile, g, columnWidth(g, ci));
        tile.style.left = `${String(columnLeft(g, ci) - g.left)}px`;
        layer.append(tile);
        column.push(tile);
      }
      free.push(column);
    }
  };

  const setLogo = (tile: HTMLElement, li: number): void => {
    if (shownLogo.get(tile) === li) return;
    shownLogo.set(tile, li);
    const source = marks[li];
    const target = tile.querySelector(`.${CSS.escape(classes.mark)}`);
    if (!source || !target) return;
    target.replaceChildren(
      ...[...source.childNodes].map((n) => n.cloneNode(true)),
    );
    const label = tile.querySelector(`.${CSS.escape(classes.label)}`);
    if (label) label.textContent = source.dataset.name ?? '';
  };

  const place = (seconds: number): void => {
    const g = geometry;
    if (!g || g.n === 0) return;
    const ncol = g.n;
    const slot = Math.floor(seconds / STEP_SECONDS);
    const tl = seconds - slot * STEP_SECONDS;
    // A scattered order: every third column, when the count allows.
    const stride = ncol > 2 && ncol % 3 !== 0 ? 3 : 1;
    const moving = (slot * stride) % ncol;
    const live = new Set<string>();
    const shown: Shown[] = [];
    for (let ci = 0; ci < ncol; ci++) {
      const spare = free[ci];
      if (!spare) continue;
      const k = ci;
      // The slot in the cycle where this column moves: stride·s ≡ ci (mod ncol).
      let pos = 0;
      while (pos < ncol && (pos * stride) % ncol !== ci) pos++;
      const done = Math.max(0, Math.floor((slot - pos + ncol - 1) / ncol));
      const isMoving = moving === ci;
      const parity = ((k % 2) + 2) % 2;
      // Block top (page y) at lane j: j·v − (k+1)·c·tan.
      const lift = (k + 1) * g.c * T;
      const jLo = Math.floor((g.top + lift - g.h) / g.v);
      const pr = isMoving ? progress(tl) : 0;
      const q0 = Math.floor((jLo - parity - 2 * (done + pr)) / 2);
      for (let qi = 0; qi < perColumn; qi++) {
        const q = q0 + qi;
        const j = 2 * q + parity + 2 * (done + pr);
        const y = j * g.v - lift - g.top;
        if (y >= g.height) break;
        if (y + g.h <= 0) continue;
        const key = `${String(ci)}:${String(q)}`;
        let tile = bound.get(key);
        if (!tile) {
          tile = spare.pop();
          if (!tile) continue;
          bound.set(key, tile);
          tile.dataset.column = String(ci);
          // A block that has just appeared takes its state at once.
          tile.style.setProperty('--pb-tr', '0s');
          fresh.add(tile);
          tile.style.visibility = '';
        }
        live.add(key);
        if (lastTop.get(tile) !== y) {
          tile.style.top = `${String(y)}px`;
          lastTop.set(tile, y);
        }
        // The part rows at the strip's top and bottom are dimmed by the
        // strip's own fade, in its sheet.
        shown.push({ tile, ci, q, j });
      }
    }
    for (const [key, tile] of bound) {
      if (live.has(key)) continue;
      tile.style.visibility = 'hidden';
      bound.delete(key);
      assigned.delete(key);
      free[Number(tile.dataset.column)]?.push(tile);
    }
    // No duplicates on screen (Daniil, 2026-12-01): a block takes its mark
    // when it first shows, never one another visible block carries, and of
    // those the one shown least recently.
    const order = [...shown].sort((a, b) => a.j - b.j);
    for (const block of order) {
      const key = `${String(block.ci)}:${String(block.q)}`;
      if (assigned.has(key)) continue;
      const onScreen = new Set(assigned.values());
      const all = Array.from({ length: logoCount }, (_, i) => i);
      const unseen = all.filter((i) => !onScreen.has(i));
      const pool = unseen.length ? unseen : all;
      const oldest = Math.min(...pool.map((i) => lastShown[i] ?? -1));
      const candidates = pool.filter((i) => (lastShown[i] ?? -1) === oldest);
      const li =
        candidates[
          Math.floor(hash(block.q * 31 + block.ci, 7) * candidates.length)
        ] ??
        pool[0] ??
        0;
      assigned.set(key, li);
      lastShown[li] = ++showCount;
    }
    for (const { tile, ci, q } of shown) {
      setLogo(tile, assigned.get(`${String(ci)}:${String(q)}`) ?? 0);
    }
  };

  let raf = 0;
  let visible = false;
  let clock = 0;
  let last = 0;
  const tick = (now: number): void => {
    raf = 0;
    if (last) clock += Math.min(0.064, (now - last) / 1000);
    last = now;
    // Blocks bound last frame fade from now on.
    for (const tile of fresh) tile.style.removeProperty('--pb-tr');
    fresh.clear();
    place(clock);
    if (visible && !document.hidden) raf = requestAnimationFrame(tick);
  };
  const start = (): void => {
    if (reducedMotion || raf || !visible || document.hidden) return;
    last = 0;
    raf = requestAnimationFrame(tick);
  };
  const stop = (): void => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  };

  layout();
  place(0);
  const seen = new IntersectionObserver(([entry]) => {
    visible = entry?.isIntersecting ?? false;
    if (visible) start();
    else stop();
  });
  seen.observe(box);
  const onVisibility = (): void => {
    if (document.hidden) stop();
    else start();
  };
  document.addEventListener('visibilitychange', onVisibility);
  let queued = 0;
  const resize = new ResizeObserver(() => {
    if (queued) return;
    queued = requestAnimationFrame(() => {
      queued = 0;
      layout();
      place(clock);
    });
  });
  resize.observe(box);
  resize.observe(options.text);

  return (): void => {
    stop();
    if (queued) cancelAnimationFrame(queued);
    seen.disconnect();
    resize.disconnect();
    document.removeEventListener('visibilitychange', onVisibility);
    canvas.remove();
    layer.remove();
  };
}
