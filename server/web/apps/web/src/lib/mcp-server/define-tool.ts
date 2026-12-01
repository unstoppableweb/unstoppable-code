import { z } from 'zod';
import type {
  JsonSchema,
  ObjectJsonSchema,
  ServerAuthorizedToolContext,
  ToolInputParseResult,
  ToolPrepareResult,
  ToolDefinition,
} from './types';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
  type McpToolResult,
  type ToolError,
} from './tool-errors';

/** What a tool's semantic service returns before result shaping. */
export type ToolServiceOutcome<Output> =
  | { ok: true; output: Output; text: string }
  | { ok: false; error: ToolError };

export type ToolSpec<
  Input extends Record<string, unknown>,
  Output extends Record<string, unknown>,
> = Omit<
  ToolDefinition,
  | 'inputSchema'
  | 'outputSchema'
  | 'handler'
  | 'parseInput'
  | 'prepare'
  | 'authorizeCollection'
  | 'reconcile'
> & {
  input: z.ZodType<Input>;
  output: z.ZodType<Output>;
  prepare?: (
    input: Input,
    context: ServerAuthorizedToolContext,
  ) => Promise<ToolPrepareResult>;
  authorizeCollection?: (
    input: Input,
    context: ServerAuthorizedToolContext,
  ) => Promise<{ ok: true } | { ok: false; error: ToolError }>;
  reconcile?: (
    input: Input,
    context: ServerAuthorizedToolContext,
  ) => Promise<McpToolResult | null>;
  run: (
    input: Input,
    context: ServerAuthorizedToolContext,
  ) => Promise<ToolServiceOutcome<Output>>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The tool's zod object schema as the registry's Draft 2020-12 object
 * schema. Throws at module load for a schema that is not a strict object.
 */
export function objectJsonSchema(schema: z.ZodType): ObjectJsonSchema {
  // Input mode keeps a non-strict object open, so strictness is visible.
  const json = z.toJSONSchema(schema, { target: 'draft-2020-12', io: 'input' });
  const properties = json.properties;
  if (
    json.type !== 'object' ||
    json.additionalProperties !== false ||
    !isRecord(properties)
  ) {
    throw new Error('A tool schema must be a strict object');
  }
  const copied: Record<string, JsonSchema> = {};
  for (const [name, property] of Object.entries(properties)) {
    if (!isRecord(property)) throw new Error(`Invalid property ${name}`);
    copied[name] = property;
  }
  const required = Array.isArray(json.required)
    ? json.required.filter((name) => typeof name === 'string')
    : [];
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: copied,
    required,
    additionalProperties: false,
  };
}

const SAFE_FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * The top-level argument names a strict input refused, for naming them back
 * to an agent whose cached tool list is older than the served one. Names that
 * do not look like field names are not echoed.
 */
function unknownTopLevelFields(
  issues: readonly z.core.$ZodIssue[],
): string | null {
  const names = issues.flatMap((issue) =>
    issue.code === 'unrecognized_keys' && issue.path.length === 0
      ? issue.keys.filter((key) => SAFE_FIELD_NAME.test(key))
      : [],
  );
  if (names.length === 0) return null;
  return names.slice(0, 5).join(', ');
}

/**
 * The `invalid_argument` message for a refused input. Refinements carry
 * authored rules the agent can act on; unknown fields are ones an older tool
 * list may still show; other mismatches keep the generic sentence.
 */
function inputErrorMessage(
  toolName: string,
  issues: readonly z.core.$ZodIssue[],
): string {
  const rule = issues.find((issue) => issue.code === 'custom')?.message;
  if (rule !== undefined) {
    return `The arguments for ${toolName} are invalid: ${rule.replace(/\.?$/, '.')}`;
  }
  const unknownFields = unknownTopLevelFields(issues);
  if (unknownFields === null) {
    return `The arguments for ${toolName} do not match its input schema.`;
  }
  const pronoun = unknownFields.includes(',') ? 'them' : 'it';
  const others = issues.some((issue) => issue.code !== 'unrecognized_keys')
    ? ' Other arguments also do not match its input schema.'
    : '';
  return `${toolName} does not take ${unknownFields}. If your tool list shows ${pronoun}, refresh it from this server.${others}`;
}

/**
 * A registry entry from a typed spec: arguments are validated before the
 * service runs and its output is validated before it is returned.
 */
export function defineTool<
  Input extends Record<string, unknown>,
  Output extends Record<string, unknown>,
>(spec: ToolSpec<Input, Output>): ToolDefinition {
  const {
    input,
    output,
    run,
    prepare,
    authorizeCollection,
    reconcile,
    ...metadata
  } = spec;
  const parseInput = (raw: unknown): ToolInputParseResult<Input> => {
    const parsed = input.safeParse(raw ?? {});
    if (!parsed.success) {
      return {
        ok: false,
        error: toolError(
          'invalid_argument',
          inputErrorMessage(spec.name, parsed.error.issues),
        ),
      };
    }
    return { ok: true, value: parsed.data };
  };

  return {
    ...metadata,
    inputSchema: objectJsonSchema(input),
    outputSchema: objectJsonSchema(output),
    parseInput,
    ...(prepare === undefined
      ? {}
      : {
          prepare: async (
            raw: unknown,
            context: ServerAuthorizedToolContext,
          ): Promise<ToolPrepareResult> => {
            const parsed = parseInput(raw);
            if (!parsed.ok) return { ok: false, error: parsed.error };
            return prepare(parsed.value, context);
          },
        }),
    ...(authorizeCollection === undefined
      ? {}
      : {
          authorizeCollection: async (
            raw: unknown,
            context: ServerAuthorizedToolContext,
          ): Promise<{ ok: true } | { ok: false; error: ToolError }> => {
            const parsed = parseInput(raw);
            if (!parsed.ok) return { ok: false, error: parsed.error };
            return authorizeCollection(parsed.value, context);
          },
        }),
    ...(reconcile === undefined
      ? {}
      : {
          reconcile: async (
            raw: unknown,
            context: ServerAuthorizedToolContext,
          ): Promise<McpToolResult | null> => {
            const parsed = parseInput(raw);
            if (!parsed.ok) return toolErrorResult(parsed.error);
            return reconcile(parsed.value, context);
          },
        }),
    handler: async (raw, context): Promise<McpToolResult> => {
      const parsed = parseInput(raw);
      if (!parsed.ok) return toolErrorResult(parsed.error);
      const outcome = await run(parsed.value, context);
      if (!outcome.ok) return toolErrorResult(outcome.error);
      const checked = output.safeParse(outcome.output);
      if (!checked.success) {
        return toolErrorResult(
          toolError('internal_error', 'The tool could not complete the call.'),
        );
      }
      return toolSuccessResult(checked.data, outcome.text);
    },
  };
}
