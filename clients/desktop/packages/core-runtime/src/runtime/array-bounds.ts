import type { CanopySchema } from '@canopy/protocol/canopy-core';

import {
  canopyInvalidArgumentError,
  type CanopyOperationError,
} from './errors';

/** Deepest nesting a bounds walk follows before it refuses the value. */
export const ARRAY_BOUNDS_MAX_DEPTH = 64;
/** Most array slots and object entries one bounds walk visits. */
export const ARRAY_BOUNDS_MAX_NODES = 1_000_000;
/**
 * The length an array declared without `.max()` may reach before the
 * operation's schema runs (CAN-9223).
 */
export const UNDECLARED_ARRAY_MAX_ITEMS = 10_000;
/**
 * The entries a record declared without a cap may hold before the
 * operation's schema runs (CAN-9223).
 */
export const UNDECLARED_RECORD_MAX_ENTRIES = 10_000;
/**
 * Where a record schema built by the protocol's bounded record helper keeps
 * its entry cap, so the walk can read it before the record's own check runs.
 */
const MAX_ENTRIES_MARKER = Symbol.for('canopy.maxEntries');

interface ArrayBounds {
  maxItems: number;
  element: Bounds;
}
interface ObjectBounds {
  keys: Map<string, Bounds>;
  rest: Bounds | undefined;
  maxEntries: number | undefined;
}
interface Bounds {
  array: ArrayBounds | undefined;
  object: ObjectBounds | undefined;
}

const UNCHECKED: Bounds = { array: undefined, object: undefined };

/**
 * Bounds for a schema that recurses or nests past
 * {@link ARRAY_BOUNDS_MAX_DEPTH}: every list below holds at most the
 * undeclared cap and no gaps, and the walk's own depth and size limits apply.
 */
const RECURSIVE: Bounds = { array: undefined, object: undefined };
RECURSIVE.array = { maxItems: UNDECLARED_ARRAY_MAX_ITEMS, element: RECURSIVE };
RECURSIVE.object = {
  keys: new Map(),
  rest: RECURSIVE,
  maxEntries: UNDECLARED_RECORD_MAX_ENTRIES,
};

function checks(bounds: Bounds | undefined): bounds is Bounds {
  return (
    bounds !== undefined &&
    (bounds.array !== undefined || bounds.object !== undefined)
  );
}

function mergeBounds(left: Bounds, right: Bounds): Bounds {
  if (left === right || !checks(left)) return right;
  if (!checks(right)) return left;
  return {
    array:
      left.array && right.array
        ? {
            maxItems: Math.max(left.array.maxItems, right.array.maxItems),
            element: mergeBounds(left.array.element, right.array.element),
          }
        : (left.array ?? right.array),
    object:
      left.object && right.object
        ? mergeObjectBounds(left.object, right.object)
        : (left.object ?? right.object),
  };
}

function mergeObjectBounds(
  left: ObjectBounds,
  right: ObjectBounds,
): ObjectBounds {
  const keys = new Map(left.keys);
  for (const [key, bounds] of right.keys) {
    const existing = keys.get(key);
    keys.set(key, existing ? mergeBounds(existing, bounds) : bounds);
  }
  const rest =
    left.rest && right.rest
      ? mergeBounds(left.rest, right.rest)
      : (left.rest ?? right.rest);
  const maxEntries =
    left.maxEntries === undefined || right.maxEntries === undefined
      ? undefined
      : Math.max(left.maxEntries, right.maxEntries);
  return { keys, rest, maxEntries };
}

/**
 * Schema types whose own parse never visits list items or record entries one
 * by one, so the walk leaves their values to them. Any type outside this set
 * and the followed ones gets the generic bound.
 */
const OPAQUE_LEAVES = new Set([
  'any',
  'bigint',
  'boolean',
  'custom',
  'date',
  'enum',
  'file',
  'int',
  'literal',
  'nan',
  'never',
  'null',
  'number',
  'string',
  'symbol',
  'template_literal',
  'transform',
  'undefined',
  'unknown',
  'void',
]);

const WRAPPERS = new Set([
  'optional',
  'nullable',
  'default',
  'prefault',
  'catch',
  'readonly',
  'nonoptional',
]);

/** The internal definition zod keeps on every schema, read structurally. */
function definitionOf(schema: unknown): {
  internals: object;
  definition: object;
  type: string;
  maximum: number | undefined;
} | null {
  if (typeof schema !== 'object' || schema === null || !('_zod' in schema))
    return null;
  const internals = schema._zod;
  if (typeof internals !== 'object' || internals === null) return null;
  if (!('def' in internals)) return null;
  const definition = internals.def;
  if (
    typeof definition !== 'object' ||
    definition === null ||
    !('type' in definition) ||
    typeof definition.type !== 'string'
  )
    return null;
  const bag = 'bag' in internals ? internals.bag : null;
  const maximum =
    typeof bag === 'object' &&
    bag !== null &&
    'maximum' in bag &&
    typeof bag.maximum === 'number'
      ? bag.maximum
      : undefined;
  return { internals, definition, type: definition.type, maximum };
}

function member(definition: object, key: string): unknown {
  return Reflect.get(definition, key);
}

function declaredMaxEntries(schema: unknown): number | undefined {
  if (typeof schema !== 'object' || schema === null) return undefined;
  const marked: unknown = Reflect.get(schema, MAX_ENTRIES_MARKER);
  return typeof marked === 'number' ? marked : undefined;
}

/**
 * The arrays, sets and records a schema declares, with the most items or
 * entries each may hold. Union branches merge, keeping each largest cap, so no
 * branch's parse can meet a longer list. Opaque values (`unknown`, `any`,
 * custom checks such as JSON values) are not followed: their schemas never
 * visit list items one by one. Where a schema recurses, or has a type the walk
 * does not know, {@link RECURSIVE} bounds what lies below.
 */
function compileBounds(
  schema: unknown,
  inProgress: Set<unknown>,
  depth: number,
): Bounds {
  if (depth > ARRAY_BOUNDS_MAX_DEPTH || inProgress.has(schema))
    return RECURSIVE;
  const read = definitionOf(schema);
  if (!read) return UNCHECKED;
  const { internals, definition, type, maximum } = read;
  const next = (inner: unknown): Bounds =>
    compileBounds(inner, inProgress, depth + 1);
  const all = (inners: unknown): Bounds =>
    Array.isArray(inners)
      ? inners.map(next).reduce(mergeBounds, UNCHECKED)
      : UNCHECKED;
  inProgress.add(schema);
  try {
    switch (type) {
      case 'array':
        return {
          array: {
            maxItems: maximum ?? UNDECLARED_ARRAY_MAX_ITEMS,
            element: next(member(definition, 'element')),
          },
          object: undefined,
        };
      case 'set':
        return {
          array: {
            maxItems: maximum ?? UNDECLARED_ARRAY_MAX_ITEMS,
            element: next(member(definition, 'valueType')),
          },
          object: undefined,
        };
      case 'tuple': {
        const items = member(definition, 'items');
        const rest = member(definition, 'rest');
        const element = mergeBounds(all(items), rest ? next(rest) : UNCHECKED);
        return {
          array: {
            maxItems:
              rest || !Array.isArray(items)
                ? UNDECLARED_ARRAY_MAX_ITEMS
                : items.length,
            element,
          },
          object: undefined,
        };
      }
      case 'object': {
        const keys = new Map<string, Bounds>();
        const shape = member(definition, 'shape');
        if (typeof shape === 'object' && shape !== null)
          for (const [key, inner] of Object.entries(shape)) {
            const bounds = next(inner);
            if (checks(bounds)) keys.set(key, bounds);
          }
        const catchall = member(definition, 'catchall');
        const rest = catchall ? next(catchall) : undefined;
        return {
          array: undefined,
          object: {
            keys,
            rest: checks(rest) ? rest : undefined,
            maxEntries: undefined,
          },
        };
      }
      case 'record': {
        const rest = next(member(definition, 'valueType'));
        return {
          array: undefined,
          object: {
            keys: new Map(),
            rest: checks(rest) ? rest : undefined,
            maxEntries:
              declaredMaxEntries(schema) ?? UNDECLARED_RECORD_MAX_ENTRIES,
          },
        };
      }
      case 'union':
        return all(member(definition, 'options'));
      case 'intersection':
        return mergeBounds(
          next(member(definition, 'left')),
          next(member(definition, 'right')),
        );
      case 'pipe': {
        const input = member(definition, 'in');
        return definitionOf(input)?.type === 'transform'
          ? next(member(definition, 'out'))
          : next(input);
      }
      case 'lazy':
        return next(member(internals, 'innerType'));
      default:
        if (WRAPPERS.has(type)) return next(member(definition, 'innerType'));
        return OPAQUE_LEAVES.has(type) ? UNCHECKED : RECURSIVE;
    }
  } finally {
    inProgress.delete(schema);
  }
}

const compiledBounds = new WeakMap<object, Bounds>();

function boundsFor(schema: object): Bounds {
  const cached = compiledBounds.get(schema);
  if (cached) return cached;
  const bounds = compileBounds(schema, new Set(), 0);
  compiledBounds.set(schema, bounds);
  return bounds;
}

/**
 * Where a refusal happened, built only when one is reported. Only keys a
 * schema declares are named; any other key shows as `*`, so a refusal never
 * repeats the request's content.
 */
interface Location {
  parent: Location | undefined;
  segment: string | number;
}

function describeLocation(
  root: string,
  location: Location | undefined,
): string {
  const segments: string[] = [];
  for (let at = location; at; at = at.parent)
    segments.push(
      typeof at.segment === 'number'
        ? `[${String(at.segment)}]`
        : `.${at.segment}`,
    );
  return root + segments.reverse().join('');
}

interface PendingValue {
  value: unknown;
  bounds: Bounds;
  depth: number;
  location: Location | undefined;
}

function refusal(
  subject: string,
  root: string,
  location: Location | undefined,
  problem: string,
): CanopyOperationError {
  return canopyInvalidArgumentError(
    `${subject}. ${describeLocation(root, location)} ${problem}.`,
  );
}

/**
 * Refuses params whose declared arrays are sparse or longer than their cap,
 * before the operation's schema visits any item (CAN-9223). zod 4 checks
 * `.max()` only after parsing every slot, so a 1,000,000-slot list would cost
 * one issue per slot. The walk follows only the schema's declared structure,
 * goes at most {@link ARRAY_BOUNDS_MAX_DEPTH} deep and visits at most
 * {@link ARRAY_BOUNDS_MAX_NODES} slots and entries, refusing beyond either.
 */
export function refuseUnboundedArrays(
  schema: CanopySchema | object,
  params: unknown,
): void {
  walkBounds(
    boundsFor(schema),
    params,
    'Invalid operation parameters',
    'params',
  );
}

function walkBounds(
  root: Bounds,
  value: unknown,
  subject: string,
  rootName: string,
): void {
  if (!checks(root)) return;
  const pending: PendingValue[] = [
    { value, bounds: root, depth: 0, location: undefined },
  ];
  let visited = 0;
  const visit = (location: Location | undefined): void => {
    visited += 1;
    if (visited > ARRAY_BOUNDS_MAX_NODES)
      throw refusal(
        subject,
        rootName,
        location,
        `takes the request past ${String(ARRAY_BOUNDS_MAX_NODES)} values`,
      );
  };
  for (let entry = pending.pop(); entry; entry = pending.pop()) {
    const { value: current, bounds, depth, location } = entry;
    if (depth > ARRAY_BOUNDS_MAX_DEPTH)
      throw refusal(
        subject,
        rootName,
        location,
        `is nested more than ${String(ARRAY_BOUNDS_MAX_DEPTH)} levels deep`,
      );
    if (current instanceof Set) {
      const setBounds = bounds.array;
      if (!setBounds) continue;
      if (current.size > setBounds.maxItems)
        throw refusal(
          subject,
          rootName,
          location,
          `has more than ${String(setBounds.maxItems)} ${setBounds.maxItems === 1 ? 'item' : 'items'}`,
        );
      const followMembers = checks(setBounds.element);
      for (const item of current) {
        const itemLocation = { parent: location, segment: '*' };
        visit(itemLocation);
        if (followMembers)
          pending.push({
            value: item,
            bounds: setBounds.element,
            depth: depth + 1,
            location: itemLocation,
          });
      }
      continue;
    }
    if (Array.isArray(current)) {
      const arrayBounds = bounds.array;
      if (!arrayBounds) continue;
      if (current.length > arrayBounds.maxItems)
        throw refusal(
          subject,
          rootName,
          location,
          `has more than ${String(arrayBounds.maxItems)} ${arrayBounds.maxItems === 1 ? 'item' : 'items'}`,
        );
      const followElements = checks(arrayBounds.element);
      for (let index = 0; index < current.length; index += 1) {
        const itemLocation = { parent: location, segment: index };
        visit(itemLocation);
        if (!(index in current))
          throw refusal(subject, rootName, itemLocation, 'is a gap in a list');
        if (followElements)
          pending.push({
            value: current[index],
            bounds: arrayBounds.element,
            depth: depth + 1,
            location: itemLocation,
          });
      }
      continue;
    }
    const objectBounds = bounds.object;
    if (!objectBounds || typeof current !== 'object' || current === null)
      continue;
    const { maxEntries } = objectBounds;
    if (maxEntries !== undefined) {
      let entries = 0;
      for (const key in current) {
        if (!Object.prototype.hasOwnProperty.call(current, key)) continue;
        entries += 1;
        if (entries > maxEntries)
          throw refusal(
            subject,
            rootName,
            location,
            `has more than ${String(maxEntries)} ${maxEntries === 1 ? 'entry' : 'entries'}`,
          );
      }
    }
    for (const key in current) {
      if (!Object.prototype.hasOwnProperty.call(current, key)) continue;
      const declared = objectBounds.keys.get(key);
      const entryLocation = {
        parent: location,
        segment: declared ? key : '*',
      };
      visit(entryLocation);
      const inner = declared ?? objectBounds.rest;
      if (checks(inner))
        pending.push({
          value: Reflect.get(current, key),
          bounds: inner,
          depth: depth + 1,
          location: entryLocation,
        });
    }
  }
}

/**
 * Refuses arguments holding a sparse list anywhere, before any handler code or
 * schema reads them (CAN-9223). Structured clone carries holes, so a list of
 * 1,000,000 slots with two items crosses IPC in a few bytes. The walk follows
 * lists, plain objects, maps and sets at most {@link ARRAY_BOUNDS_MAX_DEPTH}
 * deep and visits at most {@link ARRAY_BOUNDS_MAX_NODES} values, refusing
 * beyond either.
 */
export function refuseSparseArrays(
  subject: string,
  args: readonly unknown[],
): void {
  const seen = new WeakSet<object>();
  const pending: Array<{
    value: unknown;
    depth: number;
    location: Location | undefined;
  }> = args.map((value, index) => ({
    value,
    depth: 0,
    location: { parent: undefined, segment: index },
  }));
  let visited = 0;
  const follow = (value: unknown, depth: number, location: Location): void => {
    visited += 1;
    if (visited > ARRAY_BOUNDS_MAX_NODES)
      throw refusal(
        subject,
        'arguments',
        location,
        `takes the request past ${String(ARRAY_BOUNDS_MAX_NODES)} values`,
      );
    if (typeof value === 'object' && value !== null)
      pending.push({ value, depth, location });
  };
  for (let entry = pending.pop(); entry; entry = pending.pop()) {
    const { value, depth, location } = entry;
    if (typeof value !== 'object' || value === null || seen.has(value))
      continue;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) continue;
    if (value instanceof Date || value instanceof RegExp) continue;
    if (depth > ARRAY_BOUNDS_MAX_DEPTH)
      throw refusal(
        subject,
        'arguments',
        location,
        `is nested more than ${String(ARRAY_BOUNDS_MAX_DEPTH)} levels deep`,
      );
    seen.add(value);
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        const itemLocation = { parent: location, segment: index };
        if (!(index in value))
          throw refusal(
            subject,
            'arguments',
            itemLocation,
            'is a gap in a list',
          );
        follow(value[index], depth + 1, itemLocation);
      }
      continue;
    }
    if (value instanceof Map || value instanceof Set) {
      for (const item of value.values())
        follow(item, depth + 1, { parent: location, segment: '*' });
      continue;
    }
    for (const key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      follow(Reflect.get(value, key), depth + 1, {
        parent: location,
        segment: '*',
      });
    }
  }
}
