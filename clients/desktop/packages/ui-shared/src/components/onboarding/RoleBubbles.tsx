// The choice as bubbles that float in the panel. Each
// bubble is a soft body in a small physics simulation: the bubbles pull
// toward the middle, drift a little, and push each other apart. Two bubbles
// never overlap: pressed together, or against an edge, they squash. Each
// bubble has a soft outline of its own: it goes flat only where it is
// pressed, keeps its area by swelling everywhere else, and wobbles like
// jelly when the pressure changes. The controls laid over the block (the
// buttons under it, a field) are solid too: a bubble squashes against them
// and goes around.
// The picked bubble grows and is pulled to the middle, and the others make
// room. A bubble under the pointer slows down, and it can be dragged, pushed
// into the others, and thrown. Behind them is a grid of small dots that the
// bubbles displace: the dots gather in a denser ring around each bubble and
// follow it as it moves. The controls over the block push the dots aside in
// the same way.
//
// Intentional deviation from `docs/design/motion.md`, on this surface only:
// the bubbles keep drifting while the step is open, which the "continuous
// motion only for a genuinely active process" rule forbids. It is the point
// of the layout, so it is here to be judged, not hidden. A step may make the
// drift livelier and add a slow entrance, the bubbles growing out of the
// middle over a few seconds (`tuning`); both stay inside this exception. What
// still holds:
//
// - Only `translate`, `scale`, the bubble's own size and its outline's path
//   change, written straight to the elements (and, while the entrance runs,
//   the labels' `opacity` and `scale`), and the dots are one canvas; React
//   does not render per frame.
// - Under reduced motion nothing moves: the bubbles are placed at rest, with
//   no entrance, and a pick resizes and rearranges them at once.
// - The loop stops with the page (it runs on animation frames).
// - Hover is instant, and press is the shared button press.
//
// The bubbles are a radiogroup with one tab stop; arrow keys move and choose
// in reading order, since the positions on screen change.
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { CONTROL_PRESS_CLASS, useRadioGrid } from './radio-grid';

/**
 * The picked bubble: the contrast fill, dark in light mode and white in dark
 * mode, with the page's base color as its ink. It is the pairing the search
 * field's active button already uses. It is raised above its neighbors, so
 * it casts a shadow; the surface shadow tokens are box shadows and cannot
 * follow a soft outline, so this one is the largest drop shadow of the
 * scale that reads well here. It has no hover of its own: it already stands
 * out.
 */
const PICKED_SHAPE_CLASS = 'fg-primary drop-shadow-xl';
/**
 * The resting bubble's fill and its hover. The outline is an SVG path, so
 * the background tokens are taken as its ink.
 */
const RESTING_SHAPE_CLASS =
  '[color:var(--bg-subtle)] group-hover/bubble:[color:var(--bg-muted)]';
const PICKED_INK_CLASS = '[color:var(--bg-base)]';
const STEP = 1 / 120;
/** Pointer travel that turns a press into a drag. */
const DRAG_SLOP = 4;
/**
 * The air between a bubble and the block's edges, so a bubble at an edge
 * clears the dialog's own edge and the seam's hairline instead of covering
 * them.
 */
const EDGE = 2;
/** The air left between two bubbles pressed together. */
const SKIN = 2;
// The soft outline. Each bubble's edge is `RIM` points around its center,
// each a distance from it (as a share of the radius) that moves on a spring
// toward where the contacts allow it to be.
const RIM = 48;
const RIM_COS = Array.from({ length: RIM }, (_, at) =>
  Math.cos((at / RIM) * Math.PI * 2),
);
const RIM_SIN = Array.from({ length: RIM }, (_, at) =>
  Math.sin((at / RIM) * Math.PI * 2),
);
/** The air between a control's edge and the nearest dot, and its reach. */
const DOT_CONTROL_REACH = 12;
const DOT_CONTROL_CLEARANCE = 3;

/**
 * The numbers the bubbles' feel comes from, read every step. The values
 * were tuned by hand in the onboarding mock.
 *
 * The soft bodies: two bubbles start to push on each other `cushion` apart,
 * so resting neighbors keep that much air between them. Pushed closer they
 * resist like a spring and may sink into each other, up to `maxSquash` of
 * their radii; the outline turns that depth into a flat front, so what is
 * seen is two shapes pressed together, never one over another.
 */
export interface BubbleTuning {
  /** Share of the block the resting bubbles cover; sets their size. */
  fill: number;
  /** How much bigger the picked bubble is. */
  pickedScale: number;
  /** How fast a bubble grows or shrinks to its size. */
  growSpeed: number;
  /** The pull toward the middle, for a resting bubble and the picked one. */
  pull: number;
  pickedPull: number;
  /** The idle wander of each bubble, and the slow turn of the group. */
  drift: number;
  swirl: number;
  /** How quickly any movement dies down. */
  friction: number;
  /** Clear space resting bubbles keep between them. */
  cushion: number;
  /** How hard two bubbles, or a bubble and an edge, push back per px. */
  stiffness: number;
  /** How much of the speed across a contact it absorbs. */
  contactDamping: number;
  /** How far two bubbles may sink into each other, as a share of radii. */
  maxSquash: number;
  /** How far a bubble may sink into an edge, as a share of its radius. */
  maxEdgeSquash: number;
  /** How fast the outline follows its contacts, and how soon it stops. */
  rimStiffness: number;
  rimDamping: number;
  /** The pull between neighboring points, which carries a wobble around. */
  rimTension: number;
  /** How far a squashed bubble may swell to keep its area. */
  maxSwell: number;
  /** The pull of the pointer on a dragged bubble, and its damping. */
  holdStiffness: number;
  holdDamping: number;
  /** The fastest a thrown bubble may leave the hand, px/s. */
  maxThrow: number;
  /** The dot grid: its pitch, a dot's radius, and how far from a bubble's
   * edge its dots are pushed aside, and the air kept next to the edge. */
  dotSpacing: number;
  dotRadius: number;
  dotReach: number;
  dotClearance: number;
  /**
   * The entrance: each bubble grows out of the middle over `entranceGrow`
   * seconds, the next one starting `entranceStagger` seconds after it, and
   * its label fades in once the bubble can hold it. While it runs the
   * bubbles push each other apart gently, so they bloom instead of
   * bursting. 0 places them at rest at once, as they always were.
   */
  entranceGrow: number;
  entranceStagger: number;
}

/** The picker's own feel; a step may pass some of it changed (`tuning`). */
export const DEFAULT_BUBBLE_TUNING: Readonly<BubbleTuning> = {
  // 0.36 (was 0.29): the section is narrower in the 768px dialog, and at
  // 0.29 the bubbles came to about 92px, which read small.
  fill: 0.36,
  pickedScale: 1.34,
  growSpeed: 11,
  pull: 0.5,
  pickedPull: 4,
  drift: 7,
  swirl: 0.02,
  friction: 2.2,
  cushion: 6,
  stiffness: 420,
  contactDamping: 16,
  maxSquash: 0.2,
  maxEdgeSquash: 0.2,
  rimStiffness: 900,
  rimDamping: 20,
  rimTension: 1400,
  maxSwell: 1.3,
  holdStiffness: 900,
  holdDamping: 60,
  maxThrow: 1400,
  dotSpacing: 40,
  dotRadius: 1,
  dotReach: 120,
  dotClearance: 16,
  entranceGrow: 0,
  entranceStagger: 0,
};

/** Where the entrance's push between bubbles and its friction start. */
const ENTRANCE_STIFFNESS = 40;
const ENTRANCE_FRICTION = 6;
/** The ring the bubbles start on, around the middle, in px. */
const ENTRANCE_RING = 14;
/** The smallest a bubble is drawn while it grows in. */
const ENTRANCE_MIN_RADIUS = 2;

/** How long a control that appears takes to become fully solid. */
const OBSTACLE_RISE = 0.28;
/** How long a control's own entrance on screen takes, for the dots. */
const OBSTACLE_ENTRANCE = 0.3;

/** The radius whose bubble weighs one; weight goes with area. */
const UNIT_RADIUS = 54;

interface Body {
  x: number;
  y: number;
  vx: number;
  vy: number;
  /** This step's acceleration, summed from every force on the bubble. */
  ax: number;
  ay: number;
  radius: number;
  target: number;
  /** Pulled by the pointer instead of the middle. */
  held: boolean;
  /** Under the pointer: it slows down so it is easy to press. */
  hovered: boolean;
  holdX: number;
  holdY: number;
  /** The outline: each point's distance from the center, in radii. */
  rim: number[];
  rimSpeed: number[];
  /** How far the free part of the outline swells to keep the area. */
  swell: number;
}

/**
 * A control the bubbles must go around: a box with round corners, in the
 * block's own coordinates. It does not move.
 */
interface Obstacle {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly corner: number;
  /**
   * The world's time when the control appeared. A control that arrives
   * while the bubbles are there rises from its bottom edge over
   * `OBSTACLE_RISE` seconds, so it lifts the bubbles in its way instead of
   * knocking them aside at once.
   */
  readonly born: number;
}

interface World {
  bodies: Body[];
  obstacles: Obstacle[];
  width: number;
  height: number;
  /** The picked bubbles, by position: one for a single choice. */
  picked: ReadonlySet<number>;
  time: number;
  /** The tuning the component was given (`RoleBubblesProps.tuning`). */
  base: Readonly<BubbleTuning>;
  /**
   * The tuning this step runs on: the base, with the entrance's softer push
   * and stronger friction while it runs.
   */
  tuning: Readonly<BubbleTuning>;
  /** Seconds since the entrance began, or `null` when there is none. */
  entrance: number | null;
}

/** How long the whole entrance takes: the last bubble's start and growth. */
function entranceLength(world: World): number {
  const { entranceGrow, entranceStagger } = world.base;
  return entranceGrow + entranceStagger * Math.max(world.bodies.length - 1, 0);
}

/** A smooth start and stop between 0 and 1. */
function smoothstep(value: number): number {
  const at = clamp(value, 0, 1);
  return at * at * (3 - 2 * at);
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(Math.max(value, low), Math.max(low, high));
}

function restingRadius(world: World): number {
  const { tuning } = world;
  const area = world.width * world.height * tuning.fill;
  return clamp(
    Math.sqrt(area / (Math.max(world.bodies.length, 1) * Math.PI)),
    24,
    110,
  );
}

function retarget(world: World): void {
  const { tuning } = world;
  const radius = restingRadius(world);
  world.bodies.forEach((body, at) => {
    body.target = world.picked.has(at) ? radius * tuning.pickedScale : radius;
  });
}

/** One over the bubble's weight: a bigger bubble is harder to move. */
function lightness(body: Body): number {
  const scale = UNIT_RADIUS / Math.max(body.radius, 1);
  return scale * scale;
}

/** The springy push between two bubbles closer than their cushion. */
function press(world: World, a: Body, b: Body): void {
  const { tuning } = world;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const distance = Math.hypot(dx, dy) || 0.001;
  const depth = a.radius + b.radius + tuning.cushion - distance;
  if (depth <= 0) return;
  const nx = dx / distance;
  const ny = dy / distance;
  // The damping works both ways, closing and parting, so a squashed pair
  // eases apart instead of springing; it never pulls the two together.
  const closing = -((b.vx - a.vx) * nx + (b.vy - a.vy) * ny);
  const force = Math.max(
    tuning.stiffness * depth + tuning.contactDamping * closing,
    0,
  );
  const wa = lightness(a);
  const wb = lightness(b);
  a.ax -= nx * force * wa;
  a.ay -= ny * force * wa;
  b.ax += nx * force * wb;
  b.ay += ny * force * wb;
}

/** The same push from the block's edges, `EDGE` short of them. */
function pressOnEdges(world: World, body: Body): void {
  const { tuning } = world;
  const left = body.radius + EDGE - body.x;
  const right = body.x + body.radius + EDGE - world.width;
  const top = body.radius + EDGE - body.y;
  const bottom = body.y + body.radius + EDGE - world.height;
  if (left > 0) {
    body.ax += Math.max(
      tuning.stiffness * left - tuning.contactDamping * body.vx,
      0,
    );
  }
  if (right > 0) {
    body.ax -= Math.max(
      tuning.stiffness * right + tuning.contactDamping * body.vx,
      0,
    );
  }
  if (top > 0) {
    body.ay += Math.max(
      tuning.stiffness * top - tuning.contactDamping * body.vy,
      0,
    );
  }
  if (bottom > 0) {
    body.ay -= Math.max(
      tuning.stiffness * bottom + tuning.contactDamping * body.vy,
      0,
    );
  }
}

/** Two bubbles never sink deeper than `maxSquash`: past it they are solid. */
function limit(world: World, a: Body, b: Body): void {
  const { tuning } = world;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const distance = Math.hypot(dx, dy) || 0.001;
  const excess = (a.radius + b.radius) * (1 - tuning.maxSquash) - distance;
  if (excess <= 0) return;
  const nx = dx / distance;
  const ny = dy / distance;
  const wa = lightness(a);
  const wb = lightness(b);
  const total = wa + wb;
  a.x -= nx * excess * (wa / total);
  a.y -= ny * excess * (wa / total);
  b.x += nx * excess * (wb / total);
  b.y += ny * excess * (wb / total);
  const closing = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny;
  if (closing >= 0) return;
  // Solid now: the two stop closing in, and keep their shared speed.
  a.vx += closing * (wa / total) * nx;
  a.vy += closing * (wa / total) * ny;
  b.vx -= closing * (wb / total) * nx;
  b.vy -= closing * (wb / total) * ny;
}

/** A bubble never sinks into an edge deeper than `maxEdgeSquash`. */
function limitOnEdges(world: World, body: Body): void {
  const { tuning } = world;
  const low = body.radius * (1 - tuning.maxEdgeSquash) + EDGE;
  if (body.x < low) {
    body.x = low;
    body.vx = Math.max(body.vx, 0);
  } else if (body.x > world.width - low) {
    body.x = Math.max(low, world.width - low);
    body.vx = Math.min(body.vx, 0);
  }
  if (body.y < low) {
    body.y = low;
    body.vy = Math.max(body.vy, 0);
  } else if (body.y > world.height - low) {
    body.y = Math.max(low, world.height - low);
    body.vy = Math.min(body.vy, 0);
  }
}

/**
 * Where a bubble's center stands against an obstacle: how far it is from the
 * obstacle's surface, and the direction from the surface to it.
 */
/**
 * How much of a control is there at `time`: it rises from its bottom.
 *
 * The bubbles meet it `solid`: it rises on a slow start, so a bubble in its
 * way is lifted and not knocked aside. The dots have no weight, so they
 * follow what is seen instead: the same quick, early rise the control's own
 * entrance has on screen (`FIELD_ENTER_CLASS` in the mock), or they would
 * trail the control by a visible moment.
 */
function risenBox(
  obstacle: Obstacle,
  time: number,
  pace: 'solid' | 'seen',
): { top: number; height: number; corner: number } {
  const span = pace === 'solid' ? OBSTACLE_RISE : OBSTACLE_ENTRANCE;
  const age = clamp((time - obstacle.born) / span, 0, 1);
  const risen =
    pace === 'solid' ? age * age * (3 - 2 * age) : 1 - (1 - age) ** 5;
  const height = obstacle.height * risen;
  return {
    top: obstacle.y + obstacle.height - height,
    height,
    corner: Math.min(obstacle.corner, height / 2),
  };
}

function against(
  obstacle: Obstacle,
  body: Body,
  time: number,
): { distance: number; nx: number; ny: number } {
  const { top, height, corner } = risenBox(obstacle, time, 'solid');
  // The nearest point of the box inside the round corners.
  const nearX = clamp(
    body.x,
    obstacle.x + corner,
    obstacle.x + obstacle.width - corner,
  );
  const nearY = clamp(body.y, top + corner, top + height - corner);
  const dx = body.x - nearX;
  const dy = body.y - nearY;
  const length = Math.hypot(dx, dy);
  // A center that got inside is sent out the top.
  if (length < 0.001) return { distance: -corner, nx: 0, ny: -1 };
  return {
    distance: length - corner,
    nx: dx / length,
    ny: dy / length,
  };
}

/** The same springy push from the controls in the block as from its edges. */
function pressOnObstacles(world: World, body: Body): void {
  const { tuning } = world;
  for (const obstacle of world.obstacles) {
    const { distance, nx, ny } = against(obstacle, body, world.time);
    const depth = body.radius + EDGE - distance;
    if (depth <= 0) continue;
    const leaving = body.vx * nx + body.vy * ny;
    const force = Math.max(
      tuning.stiffness * depth - tuning.contactDamping * leaving,
      0,
    );
    body.ax += nx * force;
    body.ay += ny * force;
  }
}

/** A bubble never sinks into a control deeper than into an edge. */
function limitOnObstacles(world: World, body: Body): void {
  const { tuning } = world;
  for (const obstacle of world.obstacles) {
    const { distance, nx, ny } = against(obstacle, body, world.time);
    const short = body.radius * (1 - tuning.maxEdgeSquash) + EDGE - distance;
    if (short <= 0) continue;
    body.x += nx * short;
    body.y += ny * short;
    const leaving = body.vx * nx + body.vy * ny;
    if (leaving < 0) {
      body.vx -= leaving * nx;
      body.vy -= leaving * ny;
    }
  }
}

/** Advance the world by one fixed step. `drift` adds the slow wander. */
function advance(world: World, drift: boolean): void {
  world.time += STEP;
  if (world.entrance !== null) {
    world.entrance += STEP;
    const length = entranceLength(world);
    if (world.entrance >= length) {
      world.entrance = null;
      world.tuning = world.base;
    } else {
      // The push between bubbles and the friction ease in to the picker's
      // own over the whole entrance.
      const soft = smoothstep(world.entrance / length);
      world.tuning = {
        ...world.base,
        stiffness:
          ENTRANCE_STIFFNESS +
          (world.base.stiffness - ENTRANCE_STIFFNESS) * soft,
        friction:
          ENTRANCE_FRICTION + (world.base.friction - ENTRANCE_FRICTION) * soft,
      };
    }
  }
  const { tuning } = world;
  // Every step, so a change of size from the tuning panel applies at once.
  retarget(world);
  const centerX = world.width / 2;
  const centerY = world.height / 2;
  const damping = Math.exp(-tuning.friction * STEP);
  const grow = 1 - Math.exp(-tuning.growSpeed * STEP);
  world.bodies.forEach((body, at) => {
    const born =
      world.entrance === null
        ? 1
        : (world.entrance - at * tuning.entranceStagger) /
          Math.max(tuning.entranceGrow, STEP);
    // Entering, a bubble grows on its own slow curve, one after another.
    if (born < 1)
      body.radius = Math.max(
        ENTRANCE_MIN_RADIUS,
        body.target * smoothstep(born),
      );
    else body.radius += (body.target - body.radius) * grow;
    if (body.held) {
      // The pointer pulls a dragged bubble like a spring, so the bubbles
      // in its way push back on it instead of being run over.
      body.ax =
        (body.holdX - body.x) * tuning.holdStiffness -
        body.vx * tuning.holdDamping;
      body.ay =
        (body.holdY - body.y) * tuning.holdStiffness -
        body.vy * tuning.holdDamping;
      return;
    }
    // The picked bubble is pulled to the middle harder, so it settles there.
    const pull = world.picked.has(at) ? tuning.pickedPull : tuning.pull;
    // The drift: each bubble wanders on its own slow path, and the whole
    // group turns slowly around the middle.
    const wander = drift ? tuning.drift : 0;
    const swirl = drift ? tuning.swirl : 0;
    const fromX = body.x - centerX;
    const fromY = body.y - centerY;
    body.ax =
      -fromX * pull -
      fromY * swirl +
      wander * Math.cos(world.time * (0.31 + at * 0.043) + at * 1.7);
    body.ay =
      -fromY * pull +
      fromX * swirl +
      wander * Math.sin(world.time * (0.27 + at * 0.051) + at * 2.3);
  });
  for (let i = 0; i < world.bodies.length; i += 1) {
    const a = world.bodies[i];
    if (!a) continue;
    pressOnEdges(world, a);
    pressOnObstacles(world, a);
    for (let j = i + 1; j < world.bodies.length; j += 1) {
      const b = world.bodies[j];
      if (b) press(world, a, b);
    }
  }
  for (const body of world.bodies) {
    const slow = body.hovered && !body.held ? 0.9 : 1;
    body.vx = (body.vx + body.ax * STEP) * damping * slow;
    body.vy = (body.vy + body.ay * STEP) * damping * slow;
    body.x += body.vx * STEP;
    body.y += body.vy * STEP;
  }
  for (let pass = 0; pass < 3; pass += 1) {
    for (let i = 0; i < world.bodies.length; i += 1) {
      for (let j = i + 1; j < world.bodies.length; j += 1) {
        const a = world.bodies[i];
        const b = world.bodies[j];
        if (a && b) limit(world, a, b);
      }
    }
    for (const body of world.bodies) {
      limitOnEdges(world, body);
      limitOnObstacles(world, body);
    }
  }
  reshape(world);
}

/** A straight front the outline may not cross: an edge, a control, or a neighbor. */
interface Front {
  readonly nx: number;
  readonly ny: number;
  /** From the bubble's center to the front, in radii. */
  readonly distance: number;
}

/**
 * The fronts around a bubble. An edge is one. Between two bubbles the front
 * is the line where their circles would cross, moved back by half of `SKIN`
 * on each side: every point on it is as deep in one bubble as in the other,
 * so the two outlines meet along it and can never overlap, however much
 * either swells.
 */
function frontsOf(world: World, a: Body): Front[] {
  const { tuning } = world;
  const radius = Math.max(a.radius, 1);
  const fronts: Front[] = [
    { nx: -1, ny: 0, distance: (a.x - EDGE) / radius },
    { nx: 1, ny: 0, distance: (world.width - EDGE - a.x) / radius },
    { nx: 0, ny: -1, distance: (a.y - EDGE) / radius },
    { nx: 0, ny: 1, distance: (world.height - EDGE - a.y) / radius },
  ];
  for (const obstacle of world.obstacles) {
    // The flat front that touches the control where it is nearest: the
    // control is all on its far side, so the outline cannot cover it.
    const { distance, nx, ny } = against(obstacle, a, world.time);
    const front = (distance - EDGE) / radius;
    if (front > tuning.maxSwell + 0.1) continue;
    fronts.push({ nx: -nx, ny: -ny, distance: front });
  }
  for (const b of world.bodies) {
    if (b === a) continue;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const between = Math.hypot(dx, dy) || 0.001;
    const distance =
      ((between * between + a.radius * a.radius - b.radius * b.radius) /
        (2 * between) -
        SKIN / 2) /
      radius;
    // Too far to matter, even fully swollen.
    if (distance > tuning.maxSwell + 0.1) continue;
    fronts.push({ nx: dx / between, ny: dy / between, distance });
  }
  return fronts;
}

const rimLimit: number[] = Array.from({ length: RIM }, () => 0);
const rimGoal: number[] = Array.from({ length: RIM }, () => 0);

/**
 * Move every bubble's outline one step. Each point heads for the bubble's
 * swollen radius, or for the nearest front in its direction if that is
 * closer, on a damped spring tied to its neighbors, so a change of pressure
 * runs around the outline as a wobble and dies out. A point never passes a
 * front. The swell is whatever keeps the outline's area that of the circle.
 */
function reshape(world: World): void {
  const { tuning } = world;
  for (const body of world.bodies) {
    const fronts = frontsOf(world, body);
    let area = 0;
    for (let at = 0; at < RIM; at += 1) {
      let limit = Infinity;
      for (const front of fronts) {
        const facing =
          front.nx * (RIM_COS[at] ?? 0) + front.ny * (RIM_SIN[at] ?? 0);
        if (facing > 0.001) {
          limit = Math.min(limit, Math.max(front.distance, 0.2) / facing);
        }
      }
      rimLimit[at] = limit;
      rimGoal[at] = Math.min(body.swell, limit);
    }
    // Round the corner where a flat front meets the round part.
    for (let pass = 0; pass < 2; pass += 1) {
      let before = rimGoal[RIM - 1] ?? 1;
      const first = rimGoal[0] ?? 1;
      for (let at = 0; at < RIM; at += 1) {
        const here = rimGoal[at] ?? 1;
        const after = at === RIM - 1 ? first : (rimGoal[at + 1] ?? 1);
        rimGoal[at] = Math.min(
          (before + 2 * here + after) / 4,
          rimLimit[at] ?? Infinity,
        );
        before = here;
      }
    }
    for (let at = 0; at < RIM; at += 1) {
      const goal = rimGoal[at] ?? 1;
      area += goal * goal;
    }
    // The outline's area against the circle's, both in radii squared.
    const kept = area / RIM;
    body.swell = clamp(
      body.swell * clamp(Math.sqrt(1 / Math.max(kept, 0.01)), 0.985, 1.015),
      1,
      tuning.maxSwell,
    );
    for (let at = 0; at < RIM; at += 1) {
      const here = body.rim[at] ?? 1;
      const before = body.rim[(at + RIM - 1) % RIM] ?? 1;
      const after = body.rim[(at + 1) % RIM] ?? 1;
      const pull =
        tuning.rimStiffness * ((rimGoal[at] ?? 1) - here) +
        tuning.rimTension * (before + after - 2 * here) -
        tuning.rimDamping * (body.rimSpeed[at] ?? 0);
      let speed = (body.rimSpeed[at] ?? 0) + pull * STEP;
      let next = here + speed * STEP;
      const limit = rimLimit[at] ?? Infinity;
      if (next > limit) {
        next = limit;
        speed = Math.min(speed, 0);
      } else if (next < 0.2) {
        next = 0.2;
        speed = Math.max(speed, 0);
      }
      body.rim[at] = next;
      body.rimSpeed[at] = speed;
    }
  }
}

/** The outline as a closed, smooth SVG path in the bubble's own box. */
function outlinePath(body: Body): string {
  const xs: number[] = [];
  const ys: number[] = [];
  for (let at = 0; at < RIM; at += 1) {
    const reach = body.radius * (body.rim[at] ?? 1);
    xs.push(body.radius + reach * (RIM_COS[at] ?? 0));
    ys.push(body.radius + reach * (RIM_SIN[at] ?? 0));
  }
  const x = (at: number): number => xs[(at + RIM) % RIM] ?? 0;
  const y = (at: number): number => ys[(at + RIM) % RIM] ?? 0;
  let path = `M${x(0).toFixed(1)} ${y(0).toFixed(1)}`;
  for (let at = 0; at < RIM; at += 1) {
    // A curve through every point, bending toward its neighbors.
    const c1x = x(at) + (x(at + 1) - x(at - 1)) / 6;
    const c1y = y(at) + (y(at + 1) - y(at - 1)) / 6;
    const c2x = x(at + 1) - (x(at + 2) - x(at)) / 6;
    const c2y = y(at + 1) - (y(at + 2) - y(at)) / 6;
    path += `C${c1x.toFixed(1)} ${c1y.toFixed(1)} ${c2x.toFixed(1)} ${c2y.toFixed(1)} ${x(at + 1).toFixed(1)} ${y(at + 1).toFixed(1)}`;
  }
  return `${path}Z`;
}

/** Where the outline's middle sits against the bubble's center, in px. */
function outlineMiddle(body: Body): { x: number; y: number } {
  let x = 0;
  let y = 0;
  let area = 0;
  for (let at = 0; at < RIM; at += 1) {
    const reach = body.rim[at] ?? 1;
    x += reach * reach * reach * (RIM_COS[at] ?? 0);
    y += reach * reach * reach * (RIM_SIN[at] ?? 0);
    area += reach * reach;
  }
  const scale = ((2 / 3) * body.radius) / Math.max(area, 0.01);
  return { x: x * scale, y: y * scale };
}

/**
 * Draw the dot grid as the bubbles displace it. Each bubble moves the dots
 * within `dotReach` of its edge outward, spreading the ones it covers evenly
 * over the ring around it, so the ring is denser than the open grid and no
 * dot is left under a bubble.
 */
function drawDots(world: World, canvas: HTMLCanvasElement): void {
  const { tuning } = world;
  const context = canvas.getContext('2d');
  if (!context || world.width === 0 || world.height === 0) return;
  const ratio = canvas.width / world.width;
  const height = canvas.height / ratio;
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, world.width, height);
  // The canvas takes its ink from a text color token, so the dots follow
  // the theme and the color mode.
  context.fillStyle = getComputedStyle(canvas).color;
  const discs = world.bodies.map((body) => ({
    x: body.x,
    y: body.y,
    radius: body.radius + tuning.dotClearance,
  }));
  // The same margin on every side: the columns are centered at the grid's
  // pitch, and the rows take that margin at the top and the bottom, with a
  // pitch as close to the columns' as divides the height between them.
  const controls = world.obstacles.map((obstacle) => ({
    x: obstacle.x,
    width: obstacle.width,
    ...risenBox(obstacle, world.time, 'seen'),
  }));
  const columns = Math.floor(world.width / tuning.dotSpacing);
  const margin = (world.width - (columns - 1) * tuning.dotSpacing) / 2;
  const gaps = Math.max(
    Math.round((height - 2 * margin) / tuning.dotSpacing),
    1,
  );
  const rows = gaps + 1;
  const rowSpacing = (height - 2 * margin) / gaps;
  const startX = margin;
  const startY = margin;
  context.beginPath();
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      let x = startX + column * tuning.dotSpacing;
      let y = startY + row * rowSpacing;
      for (const disc of discs) {
        const dx = x - disc.x;
        const dy = y - disc.y;
        const distance = Math.hypot(dx, dy);
        const outer = disc.radius + tuning.dotReach;
        if (distance >= outer) continue;
        // Area for area: the disc of radius `outer` maps onto the ring
        // from the bubble's edge to `outer`.
        const moved = Math.sqrt(
          disc.radius * disc.radius +
            distance *
              distance *
              (1 - (disc.radius * disc.radius) / (outer * outer)),
        );
        const scale = moved / Math.max(distance, 0.001);
        x = disc.x + (distance === 0 ? moved : dx * scale);
        y = disc.y + dy * scale;
      }
      // The controls laid over the block push the dots aside too: the dots
      // under a control, and those within `DOT_CONTROL_REACH` of it, are
      // spread over the band around its edge.
      let hidden = false;
      for (const control of controls) {
        const centerX = control.x + control.width / 2;
        const centerY = control.top + control.height / 2;
        const offX = Math.abs(x - centerX) - control.width / 2 + control.corner;
        const offY =
          Math.abs(y - centerY) - control.height / 2 + control.corner;
        const outside = Math.hypot(Math.max(offX, 0), Math.max(offY, 0));
        // How far the dot is from the control's edge; negative inside it.
        let from = outside + Math.min(Math.max(offX, offY), 0) - control.corner;
        if (from >= DOT_CONTROL_REACH) continue;
        // The deepest a dot can be inside, measured the same way.
        let deepest = Math.min(control.width, control.height) / 2;
        let nx = 0;
        let ny = 0;
        if (outside > 0.001) {
          nx = (Math.max(offX, 0) / outside) * Math.sign(x - centerX);
          ny = (Math.max(offY, 0) / outside) * Math.sign(y - centerY);
        } else if (offX > offY) {
          nx = Math.sign(x - centerX) || 1;
        } else {
          // Deep inside a wide control: out toward the middle of the
          // block, where there is room, not into the gap at the edge. The
          // dot leaves by that side, so its depth is counted from that
          // side's edge, across the control's whole height.
          ny = centerY > height / 2 ? -1 : 1;
          from = ny < 0 ? control.top - y : y - (control.top + control.height);
          deepest = control.height;
        }
        // Not yet risen, or too small to hold a dot.
        if (deepest < 1) continue;
        const to =
          DOT_CONTROL_CLEARANCE +
          ((from + deepest) * (DOT_CONTROL_REACH - DOT_CONTROL_CLEARANCE)) /
            (DOT_CONTROL_REACH + deepest);
        x += nx * (to - from);
        y += ny * (to - from);
        // A control near the edge would push a dot into the gap between
        // itself and the edge, outside the grid's own margin; such a dot is
        // not drawn, so the gap stays clean.
        hidden ||=
          x < margin - 1 ||
          y < margin - 1 ||
          x > world.width - margin + 1 ||
          y > height - margin + 1;
      }
      // One bubble may have pushed a dot under another, and a control may
      // have pushed one under a bubble; a dot that still sits under a
      // bubble is not drawn.
      const covered = discs.some(
        (disc) => Math.hypot(x - disc.x, y - disc.y) < disc.radius - 0.5,
      );
      if (covered || hidden) continue;
      context.moveTo(x + tuning.dotRadius, y);
      context.arc(x, y, tuning.dotRadius, 0, Math.PI * 2);
    }
  }
  context.fill();
}

/** Run the world to rest without drift: the starting and the still layout. */
function settle(world: World): void {
  world.entrance = null;
  world.tuning = world.base;
  for (let step = 0; step < 960; step += 1) advance(world, false);
  for (const body of world.bodies) {
    body.vx = 0;
    body.vy = 0;
    body.rimSpeed.fill(0);
  }
}

function createWorld(count: number, base: Readonly<BubbleTuning>): World {
  return {
    // A loose spiral around the origin; `settle` packs it once the block's
    // size is known.
    bodies: Array.from({ length: count }, (_, at) => ({
      x: 46 * Math.sqrt(at + 0.5) * Math.cos(at * 2.4),
      y: 46 * Math.sqrt(at + 0.5) * Math.sin(at * 2.4),
      vx: 0,
      vy: 0,
      ax: 0,
      ay: 0,
      radius: 0,
      target: 0,
      held: false,
      hovered: false,
      holdX: 0,
      holdY: 0,
      rim: Array.from({ length: RIM }, () => 1),
      rimSpeed: Array.from({ length: RIM }, () => 0),
      swell: 1,
    })),
    obstacles: [],
    width: 0,
    height: 0,
    picked: new Set(),
    time: 0,
    base,
    tuning: base,
    entrance: null,
  };
}

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

function usePrefersReducedMotion(): boolean {
  // Read at once, so a still layout never first shows the entrance's start.
  const [reduced, setReduced] = useState(
    () =>
      typeof window !== 'undefined' &&
      window.matchMedia(REDUCED_MOTION_QUERY).matches,
  );
  useEffect(() => {
    const query = window.matchMedia(REDUCED_MOTION_QUERY);
    const sync = (): void => setReduced(query.matches);
    sync();
    query.addEventListener('change', sync);
    return (): void => query.removeEventListener('change', sync);
  }, []);
  return reduced;
}

export interface ChoiceBubble {
  readonly id: string;
  /** One or two short words: one line, unless the bubbles `wrapLabels`. */
  readonly label: string;
  /** The bubble's glyph, drawn at `iconSize`. */
  readonly icon: (props: { size?: number }) => ReactNode;
}

export interface RoleBubblesProps {
  /** Accessible name of the group: `Kind of work`. */
  readonly 'aria-label': string;
  readonly items: readonly ChoiceBubble[];
  /** The one picked bubble, when the bubbles are one choice. */
  readonly selectedId?: string | null;
  /**
   * The picked bubbles, when several can be picked. The bubbles are then
   * checkboxes, and `onChoose` passes the pressed bubble's id every time.
   */
  readonly selectedIds?: readonly string[];
  /** A bubble was pressed. Pressing the one picked bubble passes `null`. */
  readonly onChoose: (id: string | null) => void;
  /** The glyphs' size in px: 16 by default. */
  readonly iconSize?: number;
  /**
   * Changes to the picker's feel (`DEFAULT_BUBBLE_TUNING`): livelier drift,
   * or an entrance. Absent, the bubbles move as they always have. Read when
   * the bubbles first appear and on every change after.
   */
  readonly tuning?: Partial<BubbleTuning>;
  /**
   * Wrap a long label onto centred lines inside its bubble, capped to two
   * thirds of its width, instead of one line. Off by default, so the
   * onboarding steps keep their one-line labels.
   */
  readonly wrapLabels?: boolean;
}

const LABEL_CLASS =
  'relative flex shrink-0 flex-col items-center gap-2 whitespace-nowrap text-center text-xs font-medium leading-3.5';
const WRAPPED_LABEL_CLASS =
  'relative flex shrink-0 flex-col items-center gap-2 max-w-2/3 whitespace-normal text-balance break-words text-center text-xs font-medium leading-3.5';

interface Drag {
  readonly at: number;
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  /** From the pointer to the bubble's center. */
  readonly offsetX: number;
  readonly offsetY: number;
  moved: boolean;
}

/** Floating bubbles, of which one is chosen, or several with `selectedIds`. */
export function RoleBubbles({
  'aria-label': ariaLabel,
  items,
  selectedId = null,
  selectedIds,
  onChoose,
  iconSize = 16,
  wrapLabels = false,
  tuning,
}: RoleBubblesProps): JSX.Element {
  const { groupRef, onKeyDown } = useRadioGrid(1);
  const reduced = usePrefersReducedMotion();
  const worldRef = useRef<World | null>(null);
  const base: Readonly<BubbleTuning> =
    tuning === undefined
      ? DEFAULT_BUBBLE_TUNING
      : { ...DEFAULT_BUBBLE_TUNING, ...tuning };
  const baseRef = useRef(base);
  baseRef.current = base;
  // A tuning changed while the bubbles are up applies from the next step.
  useEffect(() => {
    const world = worldRef.current;
    if (!world) return;
    world.base = baseRef.current;
    if (world.entrance === null) world.tuning = baseRef.current;
  });
  const bubbleRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const outlineRefs = useRef<(SVGPathElement | null)[]>([]);
  const labelRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const dotsRef = useRef<HTMLCanvasElement | null>(null);
  const obstacleBirths = useRef(new WeakMap<Element, number>());
  const dragRef = useRef<Drag | null>(null);
  const skipClickRef = useRef(false);
  const many = selectedIds !== undefined;
  const isPicked = (id: string): boolean =>
    selectedIds ? selectedIds.includes(id) : id === selectedId;
  /** The picked positions as one value, for the effect below. */
  const picked = items
    .flatMap((item, at) => (isPicked(item.id) ? [at] : []))
    .join(',');

  // The controls laid over the block are solid to the bubbles. They are
  // found in the page, not handed in: they belong to the panel around this
  // block. One that was not there before is given the time it appeared.
  const surveyObstacles = (
    world: World,
    group: HTMLElement,
    settled: boolean,
  ): void => {
    const box = group.getBoundingClientRect();
    const arena = group.closest('[data-onboarding-arena]');
    world.obstacles = Array.from(
      arena?.querySelectorAll('[data-onboarding-obstacle]') ?? [],
      (element): Obstacle => {
        const rect = element.getBoundingClientRect();
        const shape = element.querySelector('button, input') ?? element;
        const known = obstacleBirths.current.get(element);
        const born = known ?? (settled ? -Infinity : world.time);
        obstacleBirths.current.set(element, born);
        return {
          x: rect.left - box.left,
          y: rect.top - box.top,
          width: rect.width,
          height: rect.height,
          corner: Math.min(
            Number.parseFloat(getComputedStyle(shape).borderTopLeftRadius) || 0,
            rect.width / 2,
            rect.height / 2,
          ),
          born,
        };
      },
    );
  };

  const paint = (): void => {
    const world = worldRef.current;
    if (!world) return;
    if (dotsRef.current) drawDots(world, dotsRef.current);
    world.bodies.forEach((body, at) => {
      const bubble = bubbleRefs.current[at];
      const outline = outlineRefs.current[at];
      const label = labelRefs.current[at];
      if (!bubble || !outline || !label) return;
      const size = `${(body.radius * 2).toFixed(2)}px`;
      bubble.style.width = size;
      bubble.style.height = size;
      bubble.style.translate = `${(body.x - body.radius).toFixed(2)}px ${(body.y - body.radius).toFixed(2)}px`;
      outline.setAttribute('d', outlinePath(body));
      // The label rides in the middle of the shape as drawn, so it stays
      // centered in a bubble that is flat on one side.
      const middle = outlineMiddle(body);
      label.style.translate = `${middle.x.toFixed(2)}px ${middle.y.toFixed(2)}px`;
      // Entering, a label comes in with its bubble: nothing to read until
      // the bubble is big enough to hold it.
      if (world.entrance === null) {
        label.style.opacity = '';
        label.style.scale = '';
      } else {
        const shown = clamp(
          (body.radius / restingRadius(world) - 0.6) / 0.35,
          0,
          1,
        );
        label.style.opacity = shown.toFixed(2);
        label.style.scale = (0.85 + 0.15 * shown).toFixed(3);
      }
    });
  };

  // Size the world to the block, and place the bubbles at rest before the
  // first paint and after every change that the loop is not there to ease.
  useLayoutEffect(() => {
    const group = groupRef.current;
    if (!group) return;
    const world =
      worldRef.current ?? createWorld(items.length, baseRef.current);
    const first = worldRef.current === null;
    worldRef.current = world;
    const measure = (): void => {
      world.width = group.clientWidth;
      world.height = group.clientHeight;
      const dots = dotsRef.current;
      if (dots) {
        // One canvas pixel per device pixel, so the dots stay crisp.
        dots.width = Math.round(world.width * window.devicePixelRatio);
        dots.height = Math.round(world.height * window.devicePixelRatio);
      }
      surveyObstacles(world, group, first || reduced);
      world.picked = new Set(
        picked === '' ? [] : picked.split(',').map(Number),
      );
      retarget(world);
    };
    measure();
    const entering = first && !reduced && world.base.entranceGrow > 0;
    if (entering) {
      // The entrance: every bubble starts as a dot on a small ring in the
      // middle, and the loop grows them in.
      world.entrance = 0;
      world.bodies.forEach((body, at) => {
        const angle = (at / world.bodies.length) * Math.PI * 2;
        body.x = world.width / 2 + Math.cos(angle) * ENTRANCE_RING;
        body.y = world.height / 2 + Math.sin(angle) * ENTRANCE_RING;
        body.radius = ENTRANCE_MIN_RADIUS;
      });
    } else if (first) {
      for (const body of world.bodies) {
        body.x += world.width / 2;
        body.y += world.height / 2;
        body.radius = body.target;
      }
    }
    if ((first && !entering) || reduced) settle(world);
    paint();
    const observer = new ResizeObserver(() => {
      measure();
      if (reduced) {
        settle(world);
        paint();
      }
    });
    observer.observe(group);
    return (): void => observer.disconnect();
    // `paint` and the refs are stable for the life of the component.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items.length, picked, reduced]);

  // The loop: fixed physics steps, one write per frame.
  useEffect(() => {
    if (reduced) return undefined;
    let frame = 0;
    let last = performance.now();
    let owed = 0;
    const tick = (now: number): void => {
      const world = worldRef.current;
      owed += Math.min((now - last) / 1000, 1 / 20);
      last = now;
      if (world) {
        while (owed >= STEP) {
          advance(world, true);
          owed -= STEP;
        }
        paint();
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return (): void => cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reduced]);

  const pointIn = (event: PointerEvent): { x: number; y: number } => {
    const box = groupRef.current?.getBoundingClientRect();
    return {
      x: event.clientX - (box?.left ?? 0),
      y: event.clientY - (box?.top ?? 0),
    };
  };

  const setHovered = (at: number, hovered: boolean): void => {
    const body = worldRef.current?.bodies[at];
    if (body) body.hovered = hovered;
  };

  const onPointerDown = (event: PointerEvent, at: number): void => {
    const body = worldRef.current?.bodies[at];
    if (!body || event.button !== 0 || reduced) return;
    const point = pointIn(event);
    dragRef.current = {
      at,
      pointerId: event.pointerId,
      startX: point.x,
      startY: point.y,
      offsetX: body.x - point.x,
      offsetY: body.y - point.y,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: PointerEvent): void => {
    const drag = dragRef.current;
    const world = worldRef.current;
    const body = drag ? world?.bodies[drag.at] : undefined;
    if (!drag || !world || !body || drag.pointerId !== event.pointerId) return;
    const point = pointIn(event);
    if (
      !drag.moved &&
      Math.hypot(point.x - drag.startX, point.y - drag.startY) < DRAG_SLOP
    ) {
      return;
    }
    drag.moved = true;
    // The pointer may press the bubble into an edge as far as it squashes.
    const edge = body.radius * (1 - world.tuning.maxEdgeSquash) + EDGE;
    body.held = true;
    body.holdX = clamp(point.x + drag.offsetX, edge, world.width - edge);
    body.holdY = clamp(point.y + drag.offsetY, edge, world.height - edge);
  };

  const onPointerEnd = (event: PointerEvent): void => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    const body = worldRef.current?.bodies[drag.at];
    const world = worldRef.current;
    if (!body || !world || !drag.moved) return;
    // A drag is a throw, not a choice: let go with the speed the bubble
    // has, and swallow the click.
    body.held = false;
    const { maxThrow } = world.tuning;
    body.vx = clamp(body.vx, -maxThrow, maxThrow);
    body.vy = clamp(body.vy, -maxThrow, maxThrow);
    skipClickRef.current = true;
    window.setTimeout(() => {
      skipClickRef.current = false;
    }, 0);
  };

  return (
    <div
      ref={groupRef}
      role={many ? 'group' : 'radiogroup'}
      aria-label={ariaLabel}
      onKeyDown={onKeyDown}
      className="relative min-h-64 flex-1"
    >
      <canvas
        ref={dotsRef}
        aria-hidden
        className="pointer-events-none absolute inset-0 h-full w-full fg-quaternary"
      />
      {items.map((item, at) => {
        const selected = isPicked(item.id);
        return (
          <button
            key={item.id}
            ref={(element): void => {
              bubbleRefs.current[at] = element;
            }}
            type="button"
            role={many ? 'checkbox' : 'radio'}
            aria-checked={selected}
            onClick={(): void => {
              if (skipClickRef.current) return;
              // Pressing the one picked bubble again lets it go.
              onChoose(selected && !many ? null : item.id);
            }}
            onPointerEnter={(): void => setHovered(at, true)}
            onPointerLeave={(): void => setHovered(at, false)}
            onPointerDown={(event): void => onPointerDown(event, at)}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerEnd}
            onPointerCancel={onPointerEnd}
            className={`group/bubble focus-ring absolute left-0 top-0 flex touch-none select-none items-center justify-center rounded-full transition-[scale] motion-reduce:transition-none ${CONTROL_PRESS_CLASS} ${
              selected ? `z-10 ${PICKED_INK_CLASS}` : 'fg-primary'
            }`}
          >
            {/* The fill is the soft outline, a path redrawn every frame; the
                label is its own layer and is never stretched. */}
            <svg
              aria-hidden
              className={`absolute inset-0 h-full w-full overflow-visible fill-current ${
                selected ? PICKED_SHAPE_CLASS : RESTING_SHAPE_CLASS
              }`}
            >
              <path
                ref={(element): void => {
                  outlineRefs.current[at] = element;
                }}
              />
            </svg>
            {/* The label and glyph are the same size picked or not: only
                the bubble grows. The label is one line; a bubble takes a
                short name. */}
            <span
              ref={(element): void => {
                labelRefs.current[at] = element;
              }}
              className={wrapLabels ? WRAPPED_LABEL_CLASS : LABEL_CLASS}
            >
              {/* Picked, the glyph takes the bubble's own ink. */}
              <span className={selected ? '' : 'fg-secondary'}>
                <item.icon size={iconSize} />
              </span>
              {item.label}
            </span>
          </button>
        );
      })}
    </div>
  );
}
