'use client';

/**
 * The six cards' pictures (Daniil, 2026-12-03): dots, hairlines and rings
 * in the card's ink, and the one accent thing is the thing that acts.
 * Order: browser, terminal, Code Graph, code review, memory, connectors.
 * No words.
 *
 * Every picture is a motion with no first or last frame (Daniil,
 * 2026-12-03: "make sure graphics do not have clear start and end"), and
 * the connectors carry their real marks ("real icons like slack, linear").
 *
 * Canvases, as the open source band's sunflower is: each draws only while
 * it is on screen and holds one still frame under reduced motion. The ink is
 * the canvas's own colour and the accent its `text-decoration-color`, so
 * both follow the theme.
 */
import { useEffect, useRef, type JSX } from 'react';
import {
  GitHubIcon,
  LinearIcon,
  SlackIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import styles from './cell-fields.module.css';

const TURN = Math.PI * 2;
/** How fast every picture's time runs: under real time, so all six are
 * calm (Daniil, 2026-12-03: "decrease overall speed of animations"). */
const PACE = 0.6;
/** Marks are drawn in this many steps of ink, one path each. */
const INK_STEPS = 8;

interface Frame {
  readonly context: CanvasRenderingContext2D;
  readonly width: number;
  readonly height: number;
  /** One device pixel, in the canvas's units. */
  readonly hair: number;
  readonly ink: string;
  readonly accent: string;
}

interface Scene {
  /** The second shown when nothing moves, and where the motion starts. */
  readonly still: number;
  /** Draws the picture at a time in seconds; any time, with no last one. */
  readonly draw: (frame: Frame, time: number) => void;
  /** The picture runs to the card's edges, through its padding. */
  readonly bleed?: boolean;
  /** Real marks set over the canvas, in pixels from its centre. */
  readonly marks?: readonly {
    readonly mark: JSX.Element;
    readonly x: number;
    readonly y: number;
    /** How much larger the mark is drawn, to match the others by eye. */
    readonly scale: number;
  }[];
}

const clamp = (value: number): number => Math.min(1, Math.max(0, value));
const mix = (from: number, to: number, share: number): number =>
  from + (to - from) * share;
const fraction = (value: number): number => value - Math.floor(value);
const ease = (share: number): number =>
  share < 0.5 ? 4 * share ** 3 : 1 - (-2 * share + 2) ** 3 / 2;
const bell = (distance: number, width: number): number =>
  Math.exp(-(distance * distance) / (width * width));

/** A fixed scatter in 0..1 for a pair of whole numbers. */
function scatter(first: number, second = 0): number {
  let hash =
    (Math.imul(first | 0, 374761393) + Math.imul(second | 0, 668265263)) | 0;
  hash = Math.imul(hash ^ (hash >>> 13), 1274126177);
  return ((hash ^ (hash >>> 16)) >>> 0) / 4294967296;
}

/** Many marks in a few strokes: each mark goes to the path of its ink. */
class Marks {
  private readonly lines = Array.from(
    { length: INK_STEPS },
    () => new Path2D(),
  );

  private readonly dots = Array.from({ length: INK_STEPS }, () => new Path2D());

  private static step(ink: number): number {
    return Math.min(INK_STEPS - 1, Math.floor(clamp(ink) * INK_STEPS));
  }

  line(ink: number, x0: number, y0: number, x1: number, y1: number): void {
    const path = this.lines[Marks.step(ink)];
    if (!path) return;
    path.moveTo(x0, y0);
    path.lineTo(x1, y1);
  }

  dot(ink: number, x: number, y: number, radius: number): void {
    const path = this.dots[Marks.step(ink)];
    if (!path) return;
    path.moveTo(x + radius, y);
    path.arc(x, y, radius, 0, TURN);
  }

  /** Paints the marks, the faintest at `low` ink and the brightest at `high`. */
  paint(
    frame: Frame,
    color: string,
    low: number,
    high: number,
    lineWidth = frame.hair,
  ): void {
    const { context } = frame;
    context.strokeStyle = color;
    context.fillStyle = color;
    context.lineWidth = lineWidth;
    for (let step = 0; step < INK_STEPS; step++) {
      context.globalAlpha = mix(low, high, step / (INK_STEPS - 1));
      const lines = this.lines[step];
      const dots = this.dots[step];
      if (lines) context.stroke(lines);
      if (dots) context.fill(dots);
    }
    context.globalAlpha = 1;
  }
}

function line(
  frame: Frame,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  color: string,
  ink: number,
  lineWidth = frame.hair,
): void {
  const { context } = frame;
  context.globalAlpha = clamp(ink);
  context.strokeStyle = color;
  context.lineWidth = lineWidth;
  context.beginPath();
  context.moveTo(x0, y0);
  context.lineTo(x1, y1);
  context.stroke();
  context.globalAlpha = 1;
}

function ring(
  frame: Frame,
  x: number,
  y: number,
  radius: number,
  color: string,
  ink: number,
  lineWidth = frame.hair,
): void {
  const { context } = frame;
  context.globalAlpha = clamp(ink);
  context.strokeStyle = color;
  context.lineWidth = lineWidth;
  context.beginPath();
  context.arc(x, y, radius, 0, TURN);
  context.stroke();
  context.globalAlpha = 1;
}

function dot(
  frame: Frame,
  x: number,
  y: number,
  radius: number,
  color: string,
  ink = 1,
): void {
  const { context } = frame;
  context.globalAlpha = clamp(ink);
  context.fillStyle = color;
  context.beginPath();
  context.arc(x, y, radius, 0, TURN);
  context.fill();
  context.globalAlpha = 1;
}

/* ---------- A built-in browser ----------
 * A globe of dots that turns without end: the web. The agent's pointer
 * (accent) moves over the near side and clicks, and the dots around the
 * click answer (Daniil, 2026-12-03: "just globe is ok, remove bar
 * above"). */

/** Seconds between clicks, and for one turn of the globe. */
const BROWSER_CLICK_EVERY = 3.2;
const BROWSER_TURN = 40;
/** Degrees between the globe's rows of dots, and between dots in a row. */
const BROWSER_GRID = 15;
/** How far the globe leans toward the viewer. */
const BROWSER_LEAN = 0.38;

/** Where the pointer is, as shares of the globe's radius from its centre:
 * a slow closed figure, so it never jumps. */
function browserPointer(time: number): { x: number; y: number } {
  return {
    x: 0.5 * Math.cos(time * 0.35),
    y: 0.36 * Math.sin(time * 0.7 + 0.6),
  };
}

function drawBrowser(frame: Frame, time: number): void {
  const { width, height, ink, accent, hair } = frame;
  const centreX = width / 2;
  // The ring round the globe is the widest thing drawn: it fits the slot.
  const radius = Math.min(height, width) / 2 - 5;
  const centreY = height / 2;
  const since = time % BROWSER_CLICK_EVERY;
  const at = browserPointer(time);
  const clickAt = browserPointer(time - since);
  const pointerX = centreX + at.x * radius;
  const pointerY = centreY + at.y * radius;
  const clickX = centreX + clickAt.x * radius;
  const clickY = centreY + clickAt.y * radius;
  const fading = clamp(1 - since / 1.6);
  const spin = (time / BROWSER_TURN) * TURN;
  const leanCos = Math.cos(BROWSER_LEAN);
  const leanSin = Math.sin(BROWSER_LEAN);

  const globe = new Marks();
  for (let latitude = -75; latitude <= 75; latitude += BROWSER_GRID) {
    const lat = (latitude * Math.PI) / 180;
    for (let longitude = 0; longitude < 360; longitude += BROWSER_GRID) {
      const lon = (longitude * Math.PI) / 180 + spin;
      const sphereX = Math.cos(lat) * Math.sin(lon);
      const sphereY = Math.sin(lat);
      const sphereZ = Math.cos(lat) * Math.cos(lon);
      // Leaned toward the viewer, then seen flat.
      const depth = sphereZ * leanCos + sphereY * leanSin;
      const x = centreX + sphereX * radius;
      const y = centreY - (sphereY * leanCos - sphereZ * leanSin) * radius;
      const near = clamp((depth + 0.15) / 1.15);
      const front = depth > 0 ? 1 : 0;
      const pull = front * bell(Math.hypot(x - pointerX, y - pointerY), 20);
      const wave =
        front *
        bell(Math.hypot(x - clickX, y - clickY) - since * 90, 9) *
        fading;
      globe.dot(
        0.1 + 0.5 * near * near + 0.4 * pull + 0.5 * wave,
        x,
        y,
        0.7 + 0.7 * near + 0.9 * pull + 0.8 * wave,
      );
    }
  }
  globe.paint(frame, ink, 0, 1);
  ring(frame, centreX, centreY, radius + 4, ink, 0.18);
  if (since < 0.5) {
    ring(
      frame,
      clickX,
      clickY,
      5 + since * 26,
      accent,
      1 - since / 0.5,
      hair * 1.5,
    );
  }
  dot(frame, pointerX, pointerY, 3.5, accent);
}

/* ---------- A terminal in every worktree ----------
 * Threads: every session is a line, and they are wound into one strand
 * that turns slowly and runs from one edge of the card to the other. One
 * is yours (accent): a cursor runs along it and the line is brightest just
 * behind it, as a line being typed is. Daniil, 2026-12-03, chose this over
 * every prompt and window ("I like this one, but do not cut edges on left
 * and right, fill full width of the card"). */

const THREADS = 9;
const THREAD_MINE = 2;
/** How far the strand reaches above and below the middle at its widest:
 * under the slot's height, to sit level with the other pictures (Daniil,
 * 2026-12-03: "less lines, decrease height"). */
const THREAD_REACH = 60;
/** Turns of the strand per pixel across, and per second. */
const THREAD_TWIST = 0.013;
const THREAD_TURNING = 0.35;
/** Pixels between the points a thread is drawn through. */
const THREAD_STEP = 4;
/** Seconds the cursor takes to cross, and how far past each edge it goes. */
const THREAD_CROSSING = 9;
const THREAD_PAST = 20;

function drawTerminal(frame: Frame, time: number): void {
  const { width, height, ink, accent, hair } = frame;
  const centreY = height / 2;
  const reach = Math.min(THREAD_REACH, height / 2 - 4);
  // Where a thread is at a place across, and how near the viewer it is.
  const at = (thread: number, x: number): { y: number; near: number } => {
    const turn =
      (thread / THREADS) * TURN + x * THREAD_TWIST + time * THREAD_TURNING;
    const swell = Math.max(0, Math.sin((x / width) * Math.PI)) ** 1.5;
    return {
      y: centreY + reach * (0.36 + 0.64 * swell) * Math.sin(turn),
      near: (Math.cos(turn) + 1) / 2,
    };
  };

  const strands = new Marks();
  for (let thread = 0; thread < THREADS; thread++) {
    if (thread === THREAD_MINE) continue;
    for (let x = 0; x < width; x += THREAD_STEP) {
      const from = at(thread, x);
      const to = at(thread, x + THREAD_STEP);
      strands.line(
        0.1 + 0.55 * from.near * from.near,
        x,
        from.y,
        x + THREAD_STEP,
        to.y,
      );
    }
  }
  strands.paint(frame, ink, 0, 1);

  // The cursor leaves one edge and comes in at the other; the light behind
  // it has faded out by then, so nothing jumps.
  const span = width + THREAD_PAST * 2;
  const cursorX = fraction(time / THREAD_CROSSING) * span - THREAD_PAST;
  for (let x = 0; x < width; x += THREAD_STEP) {
    const from = at(THREAD_MINE, x);
    const to = at(THREAD_MINE, x + THREAD_STEP);
    const behind = (cursorX - x + span) % span;
    const typed = clamp(1 - behind / (span * 0.7));
    line(
      frame,
      x,
      from.y,
      x + THREAD_STEP,
      to.y,
      accent,
      (0.3 + 0.7 * typed) * (0.6 + 0.4 * from.near),
      hair * 1.8,
    );
  }
  dot(frame, cursorX, at(THREAD_MINE, cursorX).y, 3.5, accent);
}

/* ---------- Code Graph ----------
 * A few symbols and the links between them. A query (accent) goes from
 * symbol to symbol along the links, round and round. */

/** The symbols, as shares of the picture; the first is the middle one. */
const GRAPH_SYMBOLS: readonly (readonly [number, number])[] = [
  [0.5, 0.5],
  [0.2, 0.28],
  [0.18, 0.74],
  [0.5, 0.12],
  [0.8, 0.26],
  [0.82, 0.72],
  [0.5, 0.88],
];
const GRAPH_LINKS: readonly (readonly [number, number])[] = [
  [0, 1],
  [0, 2],
  [0, 3],
  [0, 4],
  [0, 5],
  [0, 6],
  [1, 3],
  [3, 4],
  [2, 6],
  [6, 5],
];
/** The query's round, a closed walk along the links. */
const GRAPH_ROUTE: readonly number[] = [0, 1, 3, 4, 0, 5, 6, 2];
/** Seconds from one symbol to the next. */
const GRAPH_HOP = 1.2;
/** The picture is no wider than this, so the links keep their angles. */
const GRAPH_WIDTH = 320;

function drawGraph(frame: Frame, time: number): void {
  const { width, height, ink, accent, hair } = frame;
  const across = Math.min(width, GRAPH_WIDTH);
  const seat = (index: number): { x: number; y: number } => {
    const [x, y] = GRAPH_SYMBOLS[index] ?? [0.5, 0.5];
    return {
      x: (width - across) / 2 + x * across,
      y: 8 + y * (height - 16),
    };
  };
  const hops = GRAPH_ROUTE.length;
  const step = Math.floor(time / GRAPH_HOP);
  const share = ease(fraction(time / GRAPH_HOP));
  const fromIndex = GRAPH_ROUTE[step % hops] ?? 0;
  const toIndex = GRAPH_ROUTE[(step + 1) % hops] ?? 0;
  const from = seat(fromIndex);
  const to = seat(toIndex);
  const queryX = mix(from.x, to.x, share);
  const queryY = mix(from.y, to.y, share);

  for (const [first, second] of GRAPH_LINKS) {
    const a = seat(first);
    const b = seat(second);
    const travelled =
      (first === fromIndex && second === toIndex) ||
      (first === toIndex && second === fromIndex);
    line(frame, a.x, a.y, b.x, b.y, ink, travelled ? 0.7 : 0.25);
  }
  line(frame, from.x, from.y, queryX, queryY, accent, 0.9, hair * 1.5);
  GRAPH_SYMBOLS.forEach((_, index) => {
    const at = seat(index);
    const near = bell(Math.hypot(at.x - queryX, at.y - queryY), 26);
    // Solid white dots on grey links, not rings (Daniil, 2026-12-03: "not
    // sure if I like the empty ellipses", "they are not white and nor gray
    // as lines").
    dot(frame, at.x, at.y, 3 + 1.2 * near, ink);
  });
  dot(frame, queryX, queryY, 3.5, accent);
}

/* ---------- Code review ----------
 * A few rows of grey dots, each a file. A review fills its row white, one
 * dot at a time; the dots it comments on turn the accent. A finished row
 * waits, then empties the same way, one dot at a time from where it began,
 * and is read again: nothing fades ("why they in a strange way dissolve
 * when filled?"). (Daniil, 2026-12-03: "bigger gaps between
 * dots, and less rows, and show the progress, like grey dots step by step
 * filling with white"). */

const REVIEW_ROWS = 6;
const REVIEW_ROW_GAP = 28;
const REVIEW_PITCH = 16;
/** Steps a finished row waits before it starts to empty. */
const REVIEW_REST = 10;

function drawReview(frame: Frame, time: number): void {
  const { width, height, ink, accent } = frame;
  const columns = Math.floor((width - 16) / REVIEW_PITCH + 0.001) + 1;
  const left = (width - (columns - 1) * REVIEW_PITCH) / 2;
  const top = (height - (REVIEW_ROWS - 1) * REVIEW_ROW_GAP) / 2;
  const round = columns * 2 + REVIEW_REST;
  const grey = new Marks();
  const read = new Marks();
  const flagged = new Marks();
  for (let row = 0; row < REVIEW_ROWS; row++) {
    const y = top + row * REVIEW_ROW_GAP;
    // Dots a second: each row at its own pace, starting somewhere else.
    const pace = 2.2 + 2.6 * scatter(row, 4);
    const step = fraction((time * pace) / round + scatter(row, 8)) * round;
    const done = Math.floor(step);
    // The first dot still white: none are gone until the row has waited.
    const gone = done - columns - REVIEW_REST;
    for (let column = 0; column < columns; column++) {
      const x = left + column * REVIEW_PITCH;
      grey.dot(0.22, x, y, 1.6);
      if (column > done || column <= gone) continue;
      const newest = column === done;
      const marks = scatter(column * 7 + row * 29, 9) < 0.12 ? flagged : read;
      marks.dot(1, x, y, newest ? 2.4 : 1.8);
    }
  }
  grey.paint(frame, ink, 0, 1);
  read.paint(frame, ink, 0, 1);
  flagged.paint(frame, accent, 0, 1);
}

/* ---------- Memory ----------
 * Three rings that meet in one point. Each ring is a chat; a point goes
 * round each one and every one passes through the middle, the memory they
 * share (Daniil, 2026-12-03: "simplify, less forms, less details"). */

const MEMORY_PERIOD = 15;
const MEMORY_CHATS = 3;

function drawMemory(frame: Frame, time: number): void {
  const { width, height, ink, accent } = frame;
  const centreX = width / 2;
  const centreY = height / 2;
  // Each ring runs from the middle out to the slot's edge.
  const radius = (Math.min(width, height) / 2 - 4) / 2;
  let passing = 0;
  for (let chat = 0; chat < MEMORY_CHATS; chat++) {
    const angle = (chat * TURN) / MEMORY_CHATS - Math.PI / 2;
    const ringX = centreX + Math.cos(angle) * radius;
    const ringY = centreY + Math.sin(angle) * radius;
    ring(frame, ringX, ringY, radius, ink, 0.4);
    // Starts opposite the middle and comes through it once a round.
    const around = angle + TURN * (time / MEMORY_PERIOD + chat / MEMORY_CHATS);
    const x = ringX + Math.cos(around) * radius;
    const y = ringY + Math.sin(around) * radius;
    passing = Math.max(passing, bell(Math.hypot(x - centreX, y - centreY), 12));
    dot(frame, x, y, 3, chat === 0 ? accent : ink);
  }
  dot(frame, centreX, centreY, 2 + 1.5 * passing, ink, 0.5 + 0.5 * passing);
}

/* ---------- Connectors ----------
 * The real marks of three connectors around the app (Daniil, 2026-12-03:
 * "do not use generic mcp icon, use real icons, bigger icons, same
 * color"). Each sends along its line to the middle: a small round head of
 * dots, the agents. What arrives goes
 * through them from the side it came in, and they swell and take the
 * accent as it passes ("multiple dots similarly distributed as in
 * sunflower", in place of a ring with a plus). The marks themselves are
 * elements over the canvas. */

/** Where each connector's mark sits, in pixels from the picture's centre. */
const CONNECTOR_SEATS: readonly { x: number; y: number }[] = [
  { x: 0, y: -72 },
  { x: -104, y: 52 },
  { x: 104, y: 52 },
];
/** Where the middle is, under the centre so the lines are alike. */
const CONNECTOR_HUB = 10;
/** The head of dots in the middle: how many on each ring from the centre
 * out, and how far out they reach. Few, with room between them, and evenly
 * set on their rings so the head is a clean circle (Daniil, 2026-12-03:
 * "less dots, bigger gaps", "they should form mostly ideal ellipse, not
 * random form"). */
const CONNECTOR_RINGS: readonly number[] = [1, 6, 12];
const CONNECTOR_HEAD = 22;
/** Seconds a signal takes from a mark to the agents, and between signals. */
const CONNECTOR_TRAVEL = 1.6;
const CONNECTOR_EVERY = 3.6;
/** Seconds what arrived takes to go through the head: a quick flash
 * (Daniil, 2026-12-03: "make this blue animation quicker"). */
const CONNECTOR_THROUGH = 0.45;
/** The room left clear around a mark. */
const CONNECTOR_CLEAR = 24;

function drawConnectors(frame: Frame, time: number): void {
  const { width, height, ink, accent } = frame;
  const centreX = width / 2;
  const hubY = height / 2 + CONNECTOR_HUB;
  // Where each arrival came in, and how long ago.
  const arrivals: { x: number; y: number; since: number }[] = [];
  CONNECTOR_SEATS.forEach((seat, connector) => {
    const seatX = seat.x;
    const seatY = seat.y - CONNECTOR_HUB;
    const distance = Math.hypot(seatX, seatY);
    const unitX = seatX / distance;
    const unitY = seatY / distance;
    const from = distance - CONNECTOR_CLEAR;
    const to = CONNECTOR_HEAD + 8;
    line(
      frame,
      centreX + unitX * from,
      hubY + unitY * from,
      centreX + unitX * to,
      hubY + unitY * to,
      ink,
      0.28,
    );
    const since =
      (time + (connector * CONNECTOR_EVERY) / CONNECTOR_SEATS.length) %
      CONNECTOR_EVERY;
    const share = since / CONNECTOR_TRAVEL;
    if (share < 1) {
      const at = mix(from, to, share * share * (3 - 2 * share));
      // It appears at the mark and is taken in at the head.
      const shown = Math.min(1, share * 6, (1 - share) * 6);
      dot(frame, centreX + unitX * at, hubY + unitY * at, 2.6, accent, shown);
    } else if (since - CONNECTOR_TRAVEL < CONNECTOR_THROUGH) {
      arrivals.push({
        x: centreX + unitX * CONNECTOR_HEAD,
        y: hubY + unitY * CONNECTOR_HEAD,
        since: since - CONNECTOR_TRAVEL,
      });
    }
  });

  const agents = new Marks();
  const lit = new Marks();
  const spin = time * 0.08;
  const places = CONNECTOR_RINGS.flatMap((count, ringIndex) =>
    Array.from({ length: count }, (_, place) => ({
      out: (CONNECTOR_HEAD * ringIndex) / (CONNECTOR_RINGS.length - 1),
      angle: (place / count) * TURN + spin,
    })),
  );
  for (const { out, angle } of places) {
    const x = centreX + Math.cos(angle) * out;
    const y = hubY + Math.sin(angle) * out;
    let passing = 0;
    for (const arrival of arrivals) {
      const front = (arrival.since / CONNECTOR_THROUGH) * CONNECTOR_HEAD * 2.4;
      passing = Math.max(
        passing,
        bell(Math.hypot(x - arrival.x, y - arrival.y) - front, 9) *
          clamp(1.2 - arrival.since / CONNECTOR_THROUGH),
      );
    }
    agents.dot(0.6 * (1 - passing), x, y, 1.7);
    if (passing > 0.02) lit.dot(passing, x, y, 1.7 + 1.5 * passing);
  }
  agents.paint(frame, ink, 0, 1);
  lit.paint(frame, accent, 0, 1);
}

/** GitHub's glyph leaves room inside its box where the other two fill
 * theirs, so it is drawn larger to read the same size (Daniil, 2026-12-03:
 * "github looks smaller than others"). */
const CONNECTOR_MARKS: readonly { mark: JSX.Element; scale: number }[] = [
  { mark: <GitHubIcon key="github" size="2xl" />, scale: 1.2 },
  { mark: <LinearIcon key="linear" size="2xl" />, scale: 1 },
  { mark: <SlackIcon key="slack" size="2xl" />, scale: 1 },
];

const SCENES: readonly Scene[] = [
  { still: 2.4, draw: drawBrowser },
  { still: 1.9, draw: drawTerminal, bleed: true },
  { still: 0.6, draw: drawGraph },
  { still: 5.6, draw: drawReview },
  { still: 3, draw: drawMemory },
  {
    still: 1,
    draw: drawConnectors,
    marks: CONNECTOR_MARKS.map(({ mark, scale }, index) => {
      const seat = CONNECTOR_SEATS[index];
      return seat ? { mark, scale, x: seat.x, y: seat.y } : null;
    }).filter((placed) => placed !== null),
  },
];

function FieldCanvas({ scene }: { scene: Scene }): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    // In Display P3 where the screen has it, so the accent is the real one.
    const context = canvas?.getContext('2d', { colorSpace: 'display-p3' });
    if (!canvas || !context) return undefined;

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let width = 0;
    let height = 0;
    let frame = 0;
    let visible = false;
    const start = performance.now();

    // The canvas's own pixels follow the screen's density, checked on every
    // frame, as the sunflower's do: a zoom changes it without a resize.
    const paint = (time: number): void => {
      if (width === 0 || height === 0) return;
      const ratio = window.devicePixelRatio || 1;
      const pixelWidth = Math.round(width * ratio);
      const pixelHeight = Math.round(height * ratio);
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
      }
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, width, height);
      const style = getComputedStyle(canvas);
      scene.draw(
        {
          context,
          width,
          height,
          hair: Math.max(1, Math.round(ratio)) / ratio,
          ink: style.color,
          accent: style.textDecorationColor,
        },
        time,
      );
    };

    // Time only runs on: every picture is a motion with no first or last
    // frame, so nothing restarts.
    const tick = (now: number): void => {
      paint(scene.still + ((now - start) / 1000) * PACE);
      frame = requestAnimationFrame(tick);
    };

    const run = (): void => {
      cancelAnimationFrame(frame);
      frame = 0;
      if (!visible) return;
      if (reducedMotion.matches) paint(scene.still);
      else frame = requestAnimationFrame(tick);
    };

    const resize = new ResizeObserver(() => {
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      if (frame === 0) paint(scene.still);
    });
    resize.observe(canvas);

    const watch = new IntersectionObserver((entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
      run();
    });
    watch.observe(canvas);

    // A zoom reaches a still picture through the window's resize.
    const repaintStill = (): void => {
      if (frame === 0) paint(scene.still);
    };
    window.addEventListener('resize', repaintStill);

    reducedMotion.addEventListener('change', run);
    return () => {
      window.removeEventListener('resize', repaintStill);
      cancelAnimationFrame(frame);
      resize.disconnect();
      watch.disconnect();
      reducedMotion.removeEventListener('change', run);
    };
  }, [scene]);

  return (
    <span
      className={scene.bleed ? `${styles.stage} ${styles.bleed}` : styles.stage}
      aria-hidden="true"
    >
      <canvas ref={canvasRef} className={styles.field} />
      {scene.marks?.map((placed) => (
        <span
          key={placed.mark.key}
          className={styles.mark}
          style={{
            left: `calc(50% + ${placed.x}px)`,
            top: `calc(50% + ${placed.y}px)`,
            transform: `translate(-50%, -50%) scale(${placed.scale})`,
          }}
        >
          {placed.mark}
        </span>
      ))}
    </span>
  );
}

/** The field for a card, by its place in the row of six. */
export function CellField({ card }: { card: number }): JSX.Element | null {
  const scene = SCENES[card];
  return scene ? <FieldCanvas scene={scene} /> : null;
}
