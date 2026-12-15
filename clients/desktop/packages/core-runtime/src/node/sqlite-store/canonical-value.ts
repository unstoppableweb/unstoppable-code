import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { SqliteStoreError } from './errors';
import { hasNonRecordInternalState } from './record-value';

const MAX_JSON_DEPTH = 64;

function notJson(): never {
  throw new SqliteStoreError('INVALID_REQUEST', undefined, {
    step: 'json_value',
  });
}

/**
 * The value of an own property that plain JSON can hold. Every own key
 * counts, not only the enumerable string keys, so nothing that the text
 * would drop can pass: a symbol key, a non-enumerable property, an accessor
 * (a getter would also run callback code outside the scope) and an
 * `undefined` value are refused.
 */
function ownJsonValue(owner: object, key: string | symbol): unknown {
  if (typeof key === 'symbol') notJson();
  const descriptor = Object.getOwnPropertyDescriptor(owner, key);
  if (
    descriptor === undefined ||
    !('value' in descriptor) ||
    descriptor.enumerable !== true ||
    descriptor.value === undefined
  ) {
    notJson();
  }
  const value: unknown = descriptor.value;
  return value;
}

/**
 * Whether a prototype is the Array.prototype of some realm, tested by shape
 * with no identity compare, so a plain array cloned in another realm (for
 * example by Jest's outer-realm structuredClone) is still kept:
 * - it is an array exotic object (a subclass prototype is an ordinary
 *   object);
 * - its own prototype is an Object.prototype, whose prototype is null (an
 *   array used as a prototype has Array.prototype there);
 * - its own `constructor` is a function named `Array` whose own `prototype`
 *   is this prototype.
 * Every property is read as a data descriptor, so no getter runs. This is a
 * shape test, not a proof of origin: the store's callbacks are trusted
 * in-process code.
 */
function isArrayPrototype(prototype: unknown): boolean {
  // A Proxy runs a trap on every reflective read below, and a trap is
  // callback code: the prototype, its parent and the constructor are each
  // tested with isProxy (it runs no trap) before any read.
  if (types.isProxy(prototype)) return false;
  if (!Array.isArray(prototype)) return false;
  const parent: unknown = Object.getPrototypeOf(prototype);
  if (
    typeof parent !== 'object' ||
    parent === null ||
    types.isProxy(parent) ||
    Object.getPrototypeOf(parent) !== null
  ) {
    return false;
  }
  return hasBuiltinConstructor(prototype, 'Array');
}

function hasBuiltinConstructor(
  prototype: object,
  expected: 'Array' | 'Object',
): boolean {
  const constructorEntry = Object.getOwnPropertyDescriptor(
    prototype,
    'constructor',
  );
  if (constructorEntry === undefined || !('value' in constructorEntry))
    return false;
  const constructor: unknown = constructorEntry.value;
  if (typeof constructor !== 'function' || types.isProxy(constructor)) {
    return false;
  }
  const name = Object.getOwnPropertyDescriptor(constructor, 'name');
  const own = Object.getOwnPropertyDescriptor(constructor, 'prototype');
  if (
    name === undefined ||
    !('value' in name) ||
    own === undefined ||
    !('value' in own)
  ) {
    return false;
  }
  const nameValue: unknown = name.value;
  const ownValue: unknown = own.value;
  return nameValue === expected && ownValue === prototype;
}

function isObjectPrototype(prototype: unknown): boolean {
  return (
    prototype === Object.prototype ||
    (typeof prototype === 'object' &&
      prototype !== null &&
      !types.isProxy(prototype) &&
      Object.getPrototypeOf(prototype) === null &&
      hasBuiltinConstructor(prototype, 'Object'))
  );
}

/**
 * Plain JSON with object keys in sorted order, so equal requests give equal
 * text. Anything that is not plain JSON data is refused.
 */
export function canonicalJson(
  value: unknown,
  onNonRecord?: (value: object) => void,
): string {
  return encode(value, 0, onNonRecord);
}

function encode(
  value: unknown,
  depth: number,
  onNonRecord?: (value: object) => void,
): string {
  if (depth > MAX_JSON_DEPTH) {
    throw new SqliteStoreError('INVALID_REQUEST', undefined, {
      step: 'json_depth',
    });
  }
  if (value === null || typeof value === 'boolean')
    return JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new SqliteStoreError('INVALID_REQUEST', undefined, {
        step: 'json_number',
      });
    }
    // The sign of zero is kept: a callback can tell -0 from 0, so the two
    // never share a digest. "-0" is JSON, and it parses back to -0, so a
    // keyed result keeps its sign too.
    return Object.is(value, -0) ? '-0' : JSON.stringify(value);
  }
  // A Proxy is refused before any other test reads the value, so none of
  // its traps runs (they are callback code outside the scope), and a
  // revoked Proxy gets the same refusal (Array.isArray throws for it).
  // isProxy itself runs no trap.
  if (typeof value !== 'object') notJson();
  if (hasNonRecordInternalState(value)) {
    onNonRecord?.(value);
    notJson();
  }
  if (types.isNativeError(value) || types.isModuleNamespaceObject(value)) {
    notJson();
  }
  if (Array.isArray(value)) {
    // Only a plain array of any realm: a subclass, a null-prototype array or
    // an array whose prototype is another array is refused.
    const arrayPrototype: unknown = Object.getPrototypeOf(value);
    if (!isArrayPrototype(arrayPrototype)) notJson();
    // A hole or an extra own property would vanish from the text, so two
    // different requests could share a digest. The own keys are the
    // indexes and `length`, nothing else.
    const keys = Reflect.ownKeys(value);
    if (keys.length !== value.length + 1) notJson();
    const items: string[] = [];
    for (let index = 0; index < value.length; index += 1) {
      items.push(
        encode(ownJsonValue(value, String(index)), depth + 1, onNonRecord),
      );
    }
    return `[${items.join(',')}]`;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  // A plain object, or a null-prototype object such as a node:sqlite row
  // (row A2.3).
  if (prototype === null || isObjectPrototype(prototype)) {
    const entries = Reflect.ownKeys(value)
      .map((key): [string, unknown] => [String(key), ownJsonValue(value, key)])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(
        ([key, item]) =>
          `${JSON.stringify(key)}:${encode(item, depth + 1, onNonRecord)}`,
      );
    return `{${entries.join(',')}}`;
  }
  return notJson();
}

interface CanonicalArguments<Args> {
  copy(): Args;
  digest(method: string): string;
}

/** Captures plain data once. Execution decodes the exact bytes the digest uses. */
export function canonicalArguments<Args>(input: Args): CanonicalArguments<Args>;
export function canonicalArguments(
  input: unknown,
): CanonicalArguments<unknown> {
  const text = encode(input, 1);
  return {
    copy: (): unknown => JSON.parse(text),
    digest: (method: string): string =>
      createHash('sha256')
        .update(`{"args":${text},"method":${JSON.stringify(method)}}`)
        .digest('hex'),
  };
}
