import { z } from 'zod';
import type { AgentActionBrand } from '../brand';
import type { AgentJson } from '../response';
import { agentActionCodexToolName } from '../tool-keys';
import type { AgentJsonSchema } from './definition';

export const GENERIC_UI_ONLY_ACTION_FIELDS: ReadonlySet<string> = new Set([
  'route',
  'page',
  'tab',
  'panel',
  'panelId',
  'focus',
  'focused',
  'selection',
  'selectedId',
  'currentUiState',
  'uiState',
  'navigationTarget',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function findUiOnlyActionField(
  value: Record<string, unknown>,
  path = '',
  isExempt: (field: string) => boolean = () => false,
): string | null {
  const key = Object.keys(value).find(
    (entry) => GENERIC_UI_ONLY_ACTION_FIELDS.has(entry) && !isExempt(entry),
  );
  return key ? `${path}${key}` : null;
}

export function uiOnlyActionFieldMessage(field: string): string {
  return `UI-only field "${field}" is not accepted by generic actions.`;
}

export function stripAgentActionScopeFields(
  value: unknown,
  keep: readonly string[] = [],
): unknown {
  if (!isRecord(value)) return value;
  const { projectId, worktreeId, ...action } = value;
  return {
    ...action,
    ...(projectId !== undefined && keep.includes('projectId')
      ? { projectId }
      : {}),
    ...(worktreeId !== undefined && keep.includes('worktreeId')
      ? { worktreeId }
      : {}),
  };
}

export function createDispatchActionInputSchema<TAction>(
  actionSchema: z.ZodType<TAction>,
  options: {
    findUiOnlyField?: (value: unknown) => string | null;
    keepScopeFields?: (value: unknown) => readonly string[];
  } = {},
): z.ZodType<{ action: TAction }> {
  const keepScopeFields = options.keepScopeFields;
  const findUiOnlyField = options.findUiOnlyField;
  const uiFreeActionSchema = findUiOnlyField
    ? z.unknown().superRefine((value, context) => {
        const field = findUiOnlyField(value);
        if (field) {
          context.addIssue({
            code: 'custom',
            message: uiOnlyActionFieldMessage(field),
          });
        }
      })
    : z.unknown();
  return z.object({
    action: z.preprocess(
      (value) =>
        stripAgentActionScopeFields(value, keepScopeFields?.(value) ?? []),
      uiFreeActionSchema.pipe(actionSchema),
    ),
  });
}

export interface DispatchActionJsonSchemaOptions {
  actionTypes: readonly string[];
  properties?: AgentJsonSchema;
  allOf?: readonly AgentJson[];
  targetFields?: readonly string[];
}

export interface DispatchActionJsonSchemaPart {
  actionTypes: readonly string[];
  properties?: AgentJsonSchema;
  allOf?: readonly AgentJson[];
  targetFields?: readonly string[];
}

function canonicalJson(value: AgentJson): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function withoutDescription(schema: AgentJsonSchema): AgentJsonSchema {
  const { description: _description, ...rest } = schema;
  void _description;
  return rest;
}

function isJsonSchemaObject(value: AgentJson): value is AgentJsonSchema {
  return isRecord(value);
}

export function mergeDispatchActionProperty(
  existing: AgentJson,
  next: AgentJson,
): AgentJson {
  if (canonicalJson(existing) === canonicalJson(next)) return existing;
  if (!isJsonSchemaObject(existing) || !isJsonSchemaObject(next)) {
    return { anyOf: [existing, next] };
  }
  if (
    canonicalJson(withoutDescription(existing)) ===
    canonicalJson(withoutDescription(next))
  ) {
    const descriptions = [existing.description, next.description].filter(
      (description): description is string =>
        typeof description === 'string' && description.length > 0,
    );
    return {
      ...withoutDescription(existing),
      ...(descriptions.length > 0
        ? { description: Array.from(new Set(descriptions)).join(' ') }
        : {}),
    };
  }
  const branches = Array.isArray(existing.anyOf) ? existing.anyOf : [existing];
  if (branches.some((branch) => canonicalJson(branch) === canonicalJson(next)))
    return existing;
  return { anyOf: [...branches, next] };
}

export function composeDispatchActionJsonSchema(
  brand: AgentActionBrand,
  parts: readonly DispatchActionJsonSchemaPart[],
): AgentJsonSchema {
  const properties = new Map<string, AgentJson>();
  for (const part of parts) {
    for (const [name, schema] of Object.entries(part.properties ?? {})) {
      const existing = properties.get(name);
      properties.delete(name);
      properties.set(
        name,
        existing === undefined
          ? schema
          : mergeDispatchActionProperty(existing, schema),
      );
    }
  }
  const targetFields = Array.from(
    new Set(
      parts.flatMap((part) =>
        part.actionTypes.length > 0 ? (part.targetFields ?? []) : [],
      ),
    ),
  );
  return buildDispatchActionJsonSchema(brand, {
    actionTypes: parts.flatMap((part) => part.actionTypes),
    properties: Object.fromEntries(properties),
    allOf: parts.flatMap((part) => part.allOf ?? []),
    ...(targetFields.length > 0 ? { targetFields } : {}),
  });
}

export function buildDispatchActionJsonSchema(
  brand: AgentActionBrand,
  options: DispatchActionJsonSchemaOptions,
): AgentJsonSchema {
  const allOf = options.allOf ?? [];
  const targetFields = options.targetFields ?? [];
  const scopeRule =
    targetFields.length > 0
      ? `Do not include projectId or worktreeId, except ${targetFields.join(' or ')} where an action takes it as an explicit target.`
      : 'Do not include projectId or worktreeId.';
  return {
    type: 'object',
    properties: {
      action: {
        type: 'object',
        description: `One chat-scoped ${brand.displayName} action payload. Use SearchActions / ${agentActionCodexToolName(brand, 'search_actions')} to discover the exact type and required fields. ${scopeRule}`,
        required: ['type'],
        properties: {
          type: { type: 'string', enum: [...options.actionTypes] },
          ...options.properties,
        },
        ...(allOf.length > 0 ? { allOf: [...allOf] } : {}),
        additionalProperties: true,
      },
    },
    required: ['action'],
    additionalProperties: false,
  };
}
