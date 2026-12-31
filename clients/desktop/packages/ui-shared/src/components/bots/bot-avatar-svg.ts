import { BOT_AVATAR_SVG_MAX_CHARS } from '@canopy/protocol/bot-avatar-generation';
import type { BotImageGlyph } from '@canopy/protocol/bot-glyph';
import { encodeAvatarCanvas, pickAvatarEncoding } from './bot-avatar-encode';

/*
 * A model-written avatar SVG (CAN-9946) is untrusted. This is the one place
 * that reads it: the browser's XML parser builds an inert document (no
 * script runs, nothing loads), and a NEW document is rebuilt from an
 * allow-list of drawing elements and attributes whose values must match a
 * closed grammar. Anything else is dropped; an element not on the list is
 * dropped with its whole subtree. The result is only ever loaded as an
 * image and drawn to a canvas, never inserted into the page.
 *
 * It is an allow-list rebuild, not a renderer check: it guarantees no
 * script, style, CSS, external or `data:` reference, foreignObject or
 * entity, and bounded size. It does not guarantee what the drawing shows.
 */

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

/** A same-document reference rewritten as `url(#id)`, or null. */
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

/** Each allowed attribute and the grammar its value must match. */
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

/** The root's area to draw; an empty or inverted one falls back. */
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

/**
 * Copies `source`'s allowed children into `target`. Returns true when a
 * shape that paints on its own was kept: one whose ancestors are only the
 * root and groups (not defs, a gradient, a clip path or another shape).
 */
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

/**
 * The allow-listed rebuild of a model-written SVG, 256 px square, or null
 * when it is too large, declares a DOCTYPE or entity, fails to parse, is not
 * an SVG root or keeps nothing that paints.
 */
export function sanitizeAvatarSvg(text: string): string | null {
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
  svg.setAttribute('viewBox', viewBox(root));
  svg.setAttribute('width', SIDE);
  svg.setAttribute('height', SIDE);
  const preserve = root.getAttribute('preserveAspectRatio');
  if (preserve !== null && KEYWORDS.test(preserve))
    svg.setAttribute('preserveAspectRatio', preserve);
  if (!copyChildren(root, svg, true, 0)) return null;
  const serialized = new XMLSerializer().serializeToString(output);
  return serialized.length > BOT_AVATAR_SVG_MAX_CHARS ? null : serialized;
}

/**
 * Draws a sanitized SVG into an image glyph: loaded as an image (an image
 * runs no script and loads nothing), never placed in the page, and encoded
 * by the same ladder as Upload. Null when it fails to load or no encoding
 * passes CAN-9943's rule.
 */
export async function rasterizeAvatarSvg(
  svg: string,
): Promise<BotImageGlyph | null> {
  try {
    const image = new Image();
    // A data URL, as the Mermaid export draws SVG to a canvas: same-origin
    // to every renderer origin, so the canvas stays readable.
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    await image.decode();
    return await pickAvatarEncoding((side, type, quality) =>
      encodeAvatarCanvas(side, type, quality, (context) => {
        context.imageSmoothingEnabled = true;
        context.imageSmoothingQuality = 'high';
        context.drawImage(image, 0, 0, side, side);
      }),
    );
  } catch {
    return null;
  }
}
