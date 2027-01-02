import { z } from 'zod/v4';

const ignoredLegacyKeywords = new Set([
  'default',
  'minProperties',
  'maxProperties',
  'uniqueItems',
  'contains',
  'minContains',
  'maxContains',
]);
const newStringFormats = new Set(['hostname', 'credit_card', 'iban']);
const schemaMaps = new Set([
  'properties',
  'patternProperties',
  'definitions',
  '$defs',
]);
const subschemas = new Set([
  'allOf',
  'anyOf',
  'oneOf',
  'not',
  'items',
  'prefixItems',
  'additionalItems',
  'additionalProperties',
  'propertyNames',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function prepareChildToolSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(prepareChildToolSchema);
  if (!isRecord(value)) return value;

  const schema = Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !ignoredLegacyKeywords.has(key))
      .map(([key, child]) => [
        key,
        schemaMaps.has(key) && isRecord(child)
          ? Object.fromEntries(
              Object.entries(child).map(([name, property]) => [
                name,
                prepareChildToolSchema(property),
              ]),
            )
          : subschemas.has(key)
            ? prepareChildToolSchema(child)
            : child,
      ]),
  );
  if (
    schema.enum !== undefined ||
    'const' in schema ||
    (schema.type === undefined &&
      (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf)))
  )
    delete schema.description;
  if (
    typeof schema.format === 'string' &&
    newStringFormats.has(schema.format)
  ) {
    delete schema.format;
  }
  const legacyPattern =
    schema.format === 'date-time'
      ? z.regexes.datetime({})
      : schema.format === 'time'
        ? z.regexes.time({})
        : undefined;
  if (legacyPattern) {
    delete schema.format;
    schema.pattern =
      typeof schema.pattern === 'string'
        ? `(?=${legacyPattern.source})[\\s\\S]*?(?:${schema.pattern})`
        : legacyPattern.source;
  }

  const tuple = Array.isArray(schema.prefixItems)
    ? schema.prefixItems
    : schema.items;
  if (Array.isArray(tuple)) {
    schema.minItems = Math.max(
      tuple.length,
      typeof schema.minItems === 'number' ? schema.minItems : 0,
    );
  }
  const { properties, required } = schema;
  if (isRecord(properties) && Array.isArray(required)) {
    schema.required = required.filter((name: unknown) => {
      if (
        typeof name !== 'string' ||
        !Object.prototype.hasOwnProperty.call(properties, name)
      ) {
        return true;
      }
      const field = properties[name];
      return (
        field !== true && !(isRecord(field) && Object.keys(field).length === 0)
      );
    });
  }
  return schema;
}
