import {
  BOT_AVATAR_BITMAP_SIDE,
  BOT_AVATAR_SVG_MAX_CHARS,
} from '@canopy/protocol/bot-avatar-generation';
import { botImageSource, type BotImageGlyph } from '@canopy/protocol/bot-glyph';
import { encodeAvatarCanvas, pickAvatarEncoding } from './bot-avatar-encode';

const SVG_NS = 'http://www.w3.org/2000/svg';
const MAX_ELEMENTS = 2_000;
const MAX_DEPTH = 32;
const SIDE = '256';

const ELEMENTS = new Set([
  'g',
  'path',
  'circle',
  'ellipse',
  'rect',
  'line',
  'polyline',
  'polygon',
  'defs',
  'linearGradient',
  'radialGradient',
  'stop',
  'clipPath',
]);
const SHAPES = new Set([
  'path',
  'circle',
  'ellipse',
  'rect',
  'line',
  'polyline',
  'polygon',
]);

const ID = /^[A-Za-z][\w-]{0,63}$/;
const URL_REF = /^url\(\s*(['"]?)#([A-Za-z][\w-]{0,63})\1\s*\)$/;
const COLOR =
  /^(?:#[0-9a-fA-F]{3,8}|[a-zA-Z]{1,32}|rgba?\([0-9.%,\s]{1,64}\))$/;
const NUMBERS = /^[-+0-9.,%\sa-zA-Z]{1,256}$/;
const KEYWORDS = /^[a-zA-Z\s]{1,64}$/;
const TRANSFORM = /^[a-zA-Z0-9\s.,()+-]{1,1024}$/;
const PATH = /^[MmLlHhVvCcSsQqTtAaZz0-9\s.,+eE-]{1,32768}$/;

function reference(value: string): string | null {
  const match = URL_REF.exec(value);
  return match ? `url(#${match[2] ?? ''})` : null;
}

function paint(value: string): string | null {
  return COLOR.test(value) ? value : reference(value);
}

function matches(pattern: RegExp): (value: string) => string | null {
  return (value) => (pattern.test(value) ? value : null);
}

const transform = (value: string): string | null =>
  TRANSFORM.test(value) && !/url/i.test(value) ? value : null;
const numbers = matches(NUMBERS);
const keywords = matches(KEYWORDS);

const ATTRIBUTES: ReadonlyMap<string, (value: string) => string | null> =
  new Map([
    ['id', matches(ID)],
    ['d', matches(PATH)],
    ['fill', paint],
    ['stroke', paint],
    ['stop-color', paint],
    ['clip-path', (value) => (value === 'none' ? value : reference(value))],
    ['transform', transform],
    ['gradientTransform', transform],
    ...[
      'fill-rule',
      'clip-rule',
      'stroke-linecap',
      'stroke-linejoin',
      'gradientUnits',
      'spreadMethod',
      'clipPathUnits',
    ].map((name): [string, typeof keywords] => [name, keywords]),
    ...[
      'x',
      'y',
      'x1',
      'y1',
      'x2',
      'y2',
      'cx',
      'cy',
      'r',
      'rx',
      'ry',
      'fx',
      'fy',
      'fr',
      'width',
      'height',
      'points',
      'offset',
      'opacity',
      'fill-opacity',
      'stroke-opacity',
      'stop-opacity',
      'stroke-width',
      'stroke-miterlimit',
      'stroke-dasharray',
      'stroke-dashoffset',
      'pathLength',
    ].map((name): [string, typeof numbers] => [name, numbers]),
  ]);

const VIEW_BOX = /^\s*-?[\d.]+(?:[\s,]+-?[\d.]+){3}\s*$/;
const PLAIN_LENGTH = /^\s*([\d.]+)(?:px)?\s*$/;

function viewBox(root: Element): string {
  const declared = root.getAttribute('viewBox');
  if (declared !== null && VIEW_BOX.test(declared)) {
    const [, , width = 0, height = 0] = declared
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (width > 0 && height > 0) return declared.trim();
  }
  const width = Number(
    PLAIN_LENGTH.exec(root.getAttribute('width') ?? '')?.[1],
  );
  const height = Number(
    PLAIN_LENGTH.exec(root.getAttribute('height') ?? '')?.[1],
  );
  return width > 0 && height > 0
    ? `0 0 ${width} ${height}`
    : `0 0 ${SIDE} ${SIDE}`;
}

function copyChildren(
  source: Element,
  target: Element,
  painting: boolean,
  depth: number,
): boolean {
  if (depth > MAX_DEPTH) return false;
  let drawn = false;
  for (const child of Array.from(source.children)) {
    if (child.namespaceURI !== SVG_NS || !ELEMENTS.has(child.localName))
      continue;
    const copy = target.ownerDocument.createElementNS(SVG_NS, child.localName);
    for (const attribute of Array.from(child.attributes)) {
      if (attribute.namespaceURI !== null) continue;
      const allowed = ATTRIBUTES.get(attribute.name)?.(attribute.value);
      if (allowed !== null && allowed !== undefined)
        copy.setAttribute(attribute.name, allowed);
    }
    if (painting && SHAPES.has(child.localName)) drawn = true;
    const paintsInside = painting && child.localName === 'g';
    if (copyChildren(child, copy, paintsInside, depth + 1)) drawn = true;
    target.appendChild(copy);
  }
  return drawn;
}

export function sanitizeAvatarSvg(
  text: string,
  background: 'keep' | 'transparent' = 'keep',
): string | null {
  if (text.length > BOT_AVATAR_SVG_MAX_CHARS) return null;
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) return null;
  const parsed = new DOMParser().parseFromString(text, 'image/svg+xml');
  if (parsed.getElementsByTagNameNS('*', 'parsererror').length > 0) return null;
  if (parsed.doctype !== null) return null;
  const root = parsed.documentElement;
  if (root.namespaceURI !== SVG_NS || root.localName !== 'svg') return null;
  if (parsed.getElementsByTagName('*').length > MAX_ELEMENTS) return null;
  const output = document.implementation.createDocument(SVG_NS, 'svg', null);
  const svg = output.documentElement;
  const bounds = viewBox(root);
  svg.setAttribute('viewBox', bounds);
  if (!copyChildren(root, svg, true, 0)) return null;
  const first = Array.from(svg.querySelectorAll([...SHAPES].join(','))).find(
    (element) => !element.closest('defs,clipPath'),
  );
  if (background === 'transparent' && first?.localName === 'rect') {
    const [x, y, width, height] = bounds.split(/[\s,]+/).map(Number);
    const units = (value: string): number =>
      Number(PLAIN_LENGTH.exec(value)?.[1] ?? value);
    const covers = (attr: string, side: number | undefined): boolean => {
      const length = first.getAttribute(attr) ?? '';
      return length === '100%' || units(length) === side;
    };
    if (
      units(first.getAttribute('x') ?? '0') === x &&
      units(first.getAttribute('y') ?? '0') === y &&
      covers('width', width) &&
      covers('height', height)
    )
      first.remove();
  }
  svg.setAttribute('width', SIDE);
  svg.setAttribute('height', SIDE);
  svg.setAttribute('shape-rendering', 'crispEdges');
  const preserve = root.getAttribute('preserveAspectRatio');
  if (preserve !== null && KEYWORDS.test(preserve))
    svg.setAttribute('preserveAspectRatio', preserve);
  const serialized = new XMLSerializer().serializeToString(output);
  return serialized.length > BOT_AVATAR_SVG_MAX_CHARS ? null : serialized;
}

function clearEdgeBackground({ data, width, height }: ImageData): void {
  const colors = new Uint32Array(data.buffer, data.byteOffset, width * height);
  const bottom = (height - 1) * width;
  const corners = [0, width - 1, bottom, colors.length - 1].map(
    (i) => colors[i],
  );
  const background = corners.find(
    (color) => corners.filter((other) => other === color).length >= 3,
  );
  if (!background) return;
  const pending: number[] = [];
  const clear = (i: number): void => {
    if (colors[i] !== background) return;
    colors[i] = 0;
    pending.push(i);
  };
  for (let x = 0; x < width; x++) {
    clear(x);
    clear(bottom + x);
  }
  for (let y = 0; y < height; y++) {
    clear(y * width);
    clear(y * width + width - 1);
  }
  for (const i of pending) {
    if (i % width > 0) clear(i - 1);
    if (i % width < width - 1) clear(i + 1);
    if (i >= width) clear(i - width);
    if (i < bottom) clear(i + width);
  }
}

function bitmapSource(
  image: HTMLImageElement,
  foreground: boolean,
): HTMLCanvasElement | null {
  const canvas = document.createElement('canvas');
  canvas.width = BOT_AVATAR_BITMAP_SIDE;
  canvas.height = BOT_AVATAR_BITMAP_SIDE;
  const pixels = canvas.getContext('2d');
  if (!pixels) return null;
  pixels.imageSmoothingEnabled = false;
  pixels.drawImage(image, 0, 0, canvas.width, canvas.height);
  if (foreground) {
    const { width, height } = canvas;
    const bitmap = pixels.getImageData(0, 0, width, height);
    const { data } = bitmap;
    if (data.every((value, i) => i % 4 !== 3 || value === 255)) {
      clearEdgeBackground(bitmap);
      pixels.putImageData(bitmap, 0, 0);
    }
    const radius = width / 2;
    let subject = false;
    let transparent = false;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (Math.hypot(x + 0.5 - radius, y + 0.5 - radius) >= radius) continue;
        const alpha = data[4 * (y * width + x) + 3];
        if (alpha === 0) transparent = true;
        if (alpha === 255) subject = true;
      }
    }
    if (!subject || !transparent) return null;
  }
  return canvas;
}

export function rasterizeAvatarSvg(
  svg: string,
  rendering: 'smooth' | 'bitmap' | 'foreground' = 'smooth',
): Promise<BotImageGlyph | null> {
  return rasterize(
    `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
    rendering,
  );
}

export function colorAvatarBackground(
  foreground: BotImageGlyph,
  background: string,
): Promise<BotImageGlyph | null> {
  return rasterize(botImageSource(foreground), 'bitmap', background);
}

async function rasterize(
  src: string,
  rendering: 'smooth' | 'bitmap' | 'foreground',
  background?: string,
): Promise<BotImageGlyph | null> {
  try {
    const image = new Image();
    image.src = src;
    await image.decode();
    const bitmap = rendering !== 'smooth';
    const source = bitmap
      ? bitmapSource(image, rendering === 'foreground')
      : image;
    if (!source) return null;
    return await pickAvatarEncoding(
      (side, type, quality) =>
        encodeAvatarCanvas(side, type, quality, (context) => {
          context.imageSmoothingEnabled = !bitmap;
          context.imageSmoothingQuality = 'high';
          if (background) {
            context.fillStyle = background;
            context.fillRect(0, 0, side, side);
          }
          context.drawImage(source, 0, 0, side, side);
        }),
      bitmap ? 'image/png' : undefined,
    );
  } catch {
    return null;
  }
}
