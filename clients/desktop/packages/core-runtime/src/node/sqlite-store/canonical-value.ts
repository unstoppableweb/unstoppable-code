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

function isArrayPrototype(prototype: unknown): boolean {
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
    return Object.is(value, -0) ? '-0' : JSON.stringify(value);
  }
  if (typeof value !== 'object') notJson();
  if (hasNonRecordInternalState(value)) {
    onNonRecord?.(value);
    notJson();
  }
  if (types.isNativeError(value) || types.isModuleNamespaceObject(value)) {
    notJson();
  }
  if (Array.isArray(value)) {
    const arrayPrototype: unknown = Object.getPrototypeOf(value);
    if (!isArrayPrototype(arrayPrototype)) notJson();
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
