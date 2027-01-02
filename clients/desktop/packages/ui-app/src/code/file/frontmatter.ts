import * as yaml from 'js-yaml';
import { splitMarkdownFrontmatter } from '@canopy/ui-shared/lib/markdown-frontmatter-split';

const UNSAFE_FRONTMATTER_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function isFrontmatterRecord(value: unknown): value is Record<string, unknown> {
  return Object.prototype.toString.call(value) === '[object Object]';
}

const MAX_FRONTMATTER_BUDGET = 65_536;
const MAX_FRONTMATTER_DEPTH = 64;

function scalarCost(value: unknown): number {
  return typeof value === 'string' ? 1 + value.length : 1;
}

interface SanitizeState {
  inProgress: WeakSet<object>;
  memo: WeakMap<object, { value: unknown; cost: number }>;
  remaining: number;
}

function sanitizeFrontmatterValue(
  value: unknown,
  state: SanitizeState,
  depth: number,
): unknown {
  if (value === null || typeof value !== 'object') {
    if (value === undefined) return undefined;
    const cost = scalarCost(value);
    if (state.remaining < cost) return undefined;
    state.remaining -= cost;
    return value;
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return undefined;
    const iso = value.toISOString();
    const cost = scalarCost(iso);
    if (state.remaining < cost) return undefined;
    state.remaining -= cost;
    return iso;
  }
  if (depth >= MAX_FRONTMATTER_DEPTH || state.remaining <= 0) return undefined;
  const memoized = state.memo.get(value);
  if (memoized) {
    if (state.remaining < memoized.cost) return undefined;
    state.remaining -= memoized.cost;
    return memoized.value;
  }
  if (state.inProgress.has(value)) return undefined;
  state.inProgress.add(value);
  const remainingBefore = state.remaining;
  state.remaining -= 1;

  let result: unknown;
  if (Array.isArray(value)) {
    result = value
      .map((item) => sanitizeFrontmatterValue(item, state, depth + 1))
      .filter((item) => item !== undefined);
  } else if (!isFrontmatterRecord(value)) {
    result = undefined;
  } else {
    const sanitized: Record<string, unknown> = {};
    for (const [key, childValue] of Object.entries(value)) {
      if (UNSAFE_FRONTMATTER_KEYS.has(key)) continue;
      if (state.remaining < key.length) break;
      state.remaining -= key.length;
      const nextValue = sanitizeFrontmatterValue(childValue, state, depth + 1);
      if (nextValue !== undefined) {
        sanitized[key] = nextValue;
      }
    }
    result = sanitized;
  }
  state.inProgress.delete(value);
  state.memo.set(value, {
    value: result,
    cost: remainingBefore - state.remaining,
  });
  return result;
}

function sanitizeFrontmatterRecord(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const state: SanitizeState = {
    inProgress: new WeakSet<object>(),
    memo: new WeakMap(),
    remaining: MAX_FRONTMATTER_BUDGET,
  };
  state.inProgress.add(value);

  const sanitized: Record<string, unknown> = {};
  for (const [key, childValue] of Object.entries(value)) {
    if (UNSAFE_FRONTMATTER_KEYS.has(key)) continue;
    if (state.remaining < key.length) break;
    state.remaining -= key.length;
    const nextValue = sanitizeFrontmatterValue(childValue, state, 1);
    if (nextValue !== undefined) {
      sanitized[key] = nextValue;
    }
  }
  return sanitized;
}

export function parseFrontmatterAndBody(raw: string): {
  frontmatter: Record<string, unknown>;
  body: string;
} {
  const split = splitMarkdownFrontmatter(raw);
  let frontmatter: Record<string, unknown> = {};

  if (split.frontmatter !== null) {
    try {
      const parsed = yaml.load(split.frontmatter);
      frontmatter = isFrontmatterRecord(parsed)
        ? sanitizeFrontmatterRecord(parsed)
        : {};
    } catch {}
  }

  return { frontmatter, body: split.body };
}
