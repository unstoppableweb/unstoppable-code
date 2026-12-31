import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { SIDEBAR_ITEM_GROUP_COLORS } from '@canopy/protocol/sidebar';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';

export const BOT_STROKES = [1, 1.25, 1.5] as const;
export type BotStroke = (typeof BOT_STROKES)[number];
export const DEFAULT_BOT_STROKE: BotStroke = 1.5;

export interface BotShape {
  readonly label: string;
  readonly path: string;
  readonly secondaryPath?: string;
  readonly dots: readonly (readonly [number, number])[];
  readonly route?: string;
  readonly loop?: boolean;
}

export const BOT_SHAPES: readonly BotShape[] = [
  {
    label: 'Burst',
    path: 'M0-15V-5 M15 0H5 M0 15V5 M-15 0H-5',
    secondaryPath: 'M-9.5-9.5L-4-4 M9.5-9.5L4-4 M9.5 9.5L4 4 M-9.5 9.5L-4 4',
    dots: [
      [0, -15],
      [15, 0],
      [0, 15],
      [-15, 0],
      [0, 0],
    ],
    route: 'M0 0V-15V0H15H0V15V0H-15H0',
    loop: true,
  },
  {
    label: 'Sail',
    path: 'M-14.5 11Q-1 1 5-14.5Q8 1 14.5 11Z',
    secondaryPath: 'M5-14.5Q4.5 2 0 11',
    dots: [
      [-14.5, 11],
      [5, -14.5],
      [14.5, 11],
    ],
    loop: true,
  },
  {
    label: 'Arch',
    path: 'M-13 12V-1A13 13 0 0 1 13-1V12',
    secondaryPath: 'M-6.25 12V-1A6.25 6.25 0 0 1 6.25-1V12',
    dots: [
      [-13, 12],
      [13, 12],
    ],
  },
  {
    label: 'Stripes',
    path: 'M-15 12.5L-7-6 M-5 12.5L3-6 M5 12.5L13-6',
    dots: [
      [-4.5, -12.5],
      [5.5, -12.5],
      [15.5, -12.5],
    ],
    route: 'M-5 12.5L5.5-12.5',
  },
  {
    label: 'Halo',
    path: 'M13.5-2.5A13.75 13.75 0 1 1 3.5-13.25',
    secondaryPath: 'M-7-3A7.6 7.6 0 0 0 4.5 6',
    dots: [
      [3.5, -13.25],
      [4.5, 6],
    ],
  },
  {
    label: 'Signal',
    path: 'M-15 3V-3 M-7.5 9V-9 M0 14V-14 M7.5 9V-9 M15 3V-3',
    dots: [
      [-15, -3],
      [-7.5, -9],
      [0, -14],
      [7.5, -9],
      [15, -3],
    ],
    route: 'M0 14V-14',
  },
  {
    label: 'Fold',
    path: 'M-14-10.5L0 2.5L14-10.5',
    secondaryPath: 'M-14-10.5V10.5H-4 M14-10.5V10.5H4',
    dots: [
      [-14, -10.5],
      [0, 2.5],
      [14, -10.5],
    ],
  },
  {
    label: 'Stack',
    path: 'M-15-5L0-13L15-5L0 3Z',
    secondaryPath: 'M-14 5L0 13L14 5',
    dots: [
      [-15, -5],
      [15, -5],
      [0, 13],
    ],
    loop: true,
  },
  {
    label: 'Petals',
    path: 'M0 0Q0-13 13-13Q13 0 0 0Q13 0 13 13Q0 13 0 0Q0 13-13 13Q-13 0 0 0Q-13 0-13-13Q0-13 0 0',
    dots: [
      [-13, -13],
      [13, -13],
      [13, 13],
      [-13, 13],
    ],
    loop: true,
  },
  {
    label: 'Comet',
    path: 'M-11 11L11-11',
    secondaryPath: 'M-14 4L0-10 M-4 14L10 0',
    dots: [
      [11, -11],
      [-1, 1],
    ],
  },
  {
    label: 'Peak',
    path: 'M-14 11L-4.5-13L5 11L14-5.5',
    dots: [
      [-14, 11],
      [-4.5, -13],
      [5, 11],
      [14, -5.5],
    ],
  },
  {
    label: 'Ripple',
    path: 'M-14 2C-1-11 1 11 14-2',
    secondaryPath: 'M-14-7C-1-20 1 2 14-11 M-14 11C-1-2 1 20 14 7',
    dots: [
      [14, -11],
      [14, -2],
      [14, 7],
    ],
  },
  {
    label: 'Saturn',
    path: 'M-15 7Q-12 11 2 4T15-7Q13-10-2-4T-15 7Z',
    secondaryPath: 'M-10 0A10 10 0 0 1 7-7 M10 0A10 10 0 0 1-7 7',
    dots: [
      [0, -10],
      [-15, 7],
    ],
    loop: true,
  },
  {
    label: 'Crescent',
    path: 'M1-14A14 14 0 1 0 14 4Q-4 7 1-14Z',
    dots: [
      [1, -14],
      [14, 4],
      [10, -7],
    ],
    loop: true,
  },
  {
    label: 'Dawn',
    path: 'M-12 5A12 12 0 0 1 12 5',
    secondaryPath: 'M-15 5H15 M-8 12H8',
    dots: [
      [-12, 5],
      [12, 5],
      [0, -14],
    ],
  },
  {
    label: 'Nova',
    path: 'M0-15Q2-2 15 0Q2 2 0 15Q-2 2-15 0Q-2-2 0-15Z',
    dots: [
      [0, 0],
      [0, -15],
      [0, 15],
    ],
    loop: true,
  },
  {
    label: 'Bolt',
    path: 'M4-15L-11 2H-1L-4 15L11-3H1Z',
    dots: [
      [4, -15],
      [-4, 15],
    ],
    loop: true,
  },
  {
    label: 'Kite',
    path: 'M0-15L12-5L0 10L-12-5Z',
    secondaryPath: 'M-12-5H12 M0-15V10Q-1 15-7 15',
    dots: [
      [0, -15],
      [0, 10],
      [-7, 15],
    ],
    loop: true,
  },
  {
    label: 'Loop',
    path: 'M0 0C-18-26-21 25 0 0C18-26 21 25 0 0',
    dots: [
      [-14.7, 0],
      [14.7, 0],
    ],
    loop: true,
  },
  {
    label: 'Fan',
    path: 'M-14-2Q0-21 14-2L0 13Z',
    secondaryPath: 'M-5-9L0 13L5-9',
    dots: [
      [-14, -2],
      [14, -2],
      [0, 13],
    ],
    loop: true,
  },
  {
    label: 'Sprout',
    path: 'M0 14V3Q0-11 14-12Q14 2 0 3',
    secondaryPath: 'M0 6Q-14 6-14-6Q-2-7 0 6',
    dots: [
      [0, 14],
      [14, -12],
      [-14, -6],
    ],
  },
  {
    label: 'Tide',
    path: 'M-14 10C-13-8-3-17 11-10C-5-9-5 11 14 10Z',
    secondaryPath: 'M-7 10Q-7 4-4 1',
    dots: [
      [-14, 10],
      [11, -10],
      [14, 10],
    ],
    loop: true,
  },
  {
    label: 'Drop',
    path: 'M0-15Q-11-2-11 4A11 11 0 0 0 11 4Q11-2 0-15Z',
    secondaryPath: 'M-5 3Q-5 9 1 9',
    dots: [
      [0, -15],
      [1, 9],
    ],
    loop: true,
  },
  {
    label: 'Helix',
    path: 'M-10-14C-10-2 10 2 10 14',
    secondaryPath: 'M10-14C10-2-10 2-10 14 M-8-9H8 M-8 9H8',
    dots: [
      [-10, -14],
      [10, -14],
      [-10, 14],
      [10, 14],
    ],
  },
  {
    label: 'Wing',
    path: 'M-13 12Q-15-9 14-13Q13 8-7 8',
    secondaryPath: 'M-13 12L8-7 M0 0L10 0',
    dots: [
      [-13, 12],
      [14, -13],
      [10, 0],
    ],
  },
  {
    label: 'Spiral',
    path: 'M1 0C9 0 5 11-3 8C-16 4-11-14 3-12C14-11 18 5 7 13',
    dots: [
      [1, 0],
      [7, 13],
    ],
  },
  {
    label: 'Rotor',
    path: 'M0 0Q-12-8-4-14Q4-17 0 0Q13-6 14 4Q11 12 0 0Q-1 14-10 11Q-15 6 0 0',
    dots: [
      [0, 0],
      [-4, -14],
      [14, 4],
      [-10, 11],
    ],
    loop: true,
  },
  {
    label: 'Cell',
    path: 'M0-15L13-7.5V7.5L0 15L-13 7.5V-7.5Z',
    secondaryPath: 'M-13-7.5L0 0L13-7.5 M0 0V15',
    dots: [
      [0, -15],
      [0, 0],
      [0, 15],
    ],
    loop: true,
  },
  {
    label: 'Relay',
    path: 'M-14 11H-5V-11H14',
    secondaryPath: 'M-14-11V1 M5-1V11H14',
    dots: [
      [-14, 11],
      [14, -11],
      [-14, 1],
      [5, 11],
    ],
  },
  {
    label: 'Hourglass',
    path: 'M-11-13H11C11-3-11 3-11 13H11C11 3-11-3-11-13Z',
    dots: [
      [-11, -13],
      [11, 13],
      [0, 0],
    ],
    loop: true,
  },
  {
    label: 'Crossing',
    path: 'M-13-5H-5V-13H5V-5H13V5H5V13H-5V5H-13Z',
    dots: [
      [-13, -5],
      [13, 5],
      [0, 0],
    ],
    loop: true,
  },
  {
    label: 'Prism',
    path: 'M-14 10L-3-13L14-5L4 13Z',
    secondaryPath: 'M-14 10L14-5 M-3-13L4 13',
    dots: [
      [-14, 10],
      [-3, -13],
      [14, -5],
      [4, 13],
    ],
    loop: true,
  },
  {
    label: 'Steps',
    path: 'M-14 12V3H-5V-5H4V-13H14',
    secondaryPath: 'M-4 13H14V-4',
    dots: [
      [-14, 12],
      [14, -13],
      [14, 13],
    ],
  },
  {
    label: 'Maze',
    path: 'M-13 13V-13H13V13H-5V-5H5V4',
    dots: [
      [-13, 13],
      [5, 4],
    ],
  },
  {
    label: 'Compass',
    path: 'M-10 12L-4-4L10-12L4 4Z',
    secondaryPath: 'M-14 0H-8 M8 0H14 M0-14V-9 M0 9V14',
    dots: [
      [-10, 12],
      [10, -12],
      [0, 0],
    ],
    loop: true,
  },
  {
    label: 'Fork',
    path: 'M-13-12V-4L0 3L13-4V-12',
    secondaryPath: 'M0-12V14',
    dots: [
      [-13, -12],
      [0, -12],
      [13, -12],
      [0, 14],
    ],
  },
];

export function shapeName(shape: BotShape, stroke: BotStroke): string {
  return `shape-${shape.label.toLowerCase()}-${stroke * 100}`;
}

export interface ShapeChoice {
  readonly shape: BotShape;
  readonly stroke: BotStroke;
}

const choices = new Map<string, ShapeChoice>();
for (const shape of BOT_SHAPES) {
  for (const stroke of BOT_STROKES) {
    choices.set(shapeName(shape, stroke), { shape, stroke });
  }
}

export function readBotShape(value: BotGlyph): ShapeChoice | undefined {
  return value.kind === 'icon' ? choices.get(value.name) : undefined;
}

const colors = SIDEBAR_ITEM_GROUP_COLORS.filter((key) => key !== 'neutral');

export function sidebarBotGlyph(botId: string, glyph: BotGlyph): BotGlyph {
  if (glyph.kind !== 'default') return glyph;
  let hash = 0;
  for (const char of botId)
    hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  const shape =
    BOT_SHAPES[botId === APP_ADVISOR_BOT_ID ? 0 : hash % BOT_SHAPES.length];
  const key =
    colors[
      botId === APP_ADVISOR_BOT_ID
        ? 0
        : ((hash ^ (hash >>> 8)) >>> 0) % colors.length
    ] ?? 'categorical-1';
  return shape
    ? {
        kind: 'icon',
        name: shapeName(shape, DEFAULT_BOT_STROKE),
        color: { kind: 'theme', key },
      }
    : glyph;
}
