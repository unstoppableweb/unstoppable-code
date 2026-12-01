import {
  type JsonSchemaValue,
  toGeminiToolSchema,
  ToolSchemaWorkBudget,
} from '@canopy/protocol/tool-schemas';
import { rewriteMessagesToolSchemas } from './messages-tool-schemas';
import type { StrictToolSchemaLossyReport } from './strict-tool-schemas';
import {
  REQUEST_TOOL_SCHEMA_WORK,
  rewriteResponsesToolSchemas,
  stringifyJson,
} from './responses-tool-schemas';

/** Gateway ids whose tools AI Gateway declares to Gemini (Vertex AI or the Gemini API). */
export function isGeminiGatewayModel(modelId: string | undefined): boolean {
  return modelId?.startsWith('google/') === true;
}

type GeminiToolConverter = (
  tool: string,
  schema: JsonSchemaValue,
  inlineRefs: boolean,
) => JsonSchemaValue;

/**
 * Convert one request's tool schemas under one shared work budget, counting
 * the schemas that changed.
 */
function geminiRequestConverter(
  onLossy: (report: StrictToolSchemaLossyReport) => void,
): { convert: GeminiToolConverter; changed: () => number } {
  let changed = 0;
  const budget = new ToolSchemaWorkBudget(REQUEST_TOOL_SCHEMA_WORK);
  const convert: GeminiToolConverter = (tool, schema, inlineRefs) => {
    const rewritten = toGeminiToolSchema(schema, {
      budget,
      inlineRefs,
      onLossy: (path, reason) => onLossy({ tool, path, reason }),
    });
    if (
      rewritten !== schema &&
      stringifyJson(rewritten) !== stringifyJson(schema)
    ) {
      changed += 1;
    }
    return rewritten;
  };
  return { convert, changed: () => changed };
}

/**
 * Rewrite, in place, every tool parameters schema in a Responses request body
 * into the subset Gemini function declarations accept. Returns how many
 * schemas changed.
 */
export function rewriteGeminiResponsesRequestTools(
  payload: Record<string, unknown>,
  onLossy: (report: StrictToolSchemaLossyReport) => void = () => {},
): number {
  const { convert, changed } = geminiRequestConverter(onLossy);
  rewriteResponsesToolSchemas(
    payload,
    ({ namespace, name, parameters, deferred }) =>
      convert(
        namespace ? `${namespace}.${name}` : name,
        parameters,
        // Tools found by tool search reach Gemini as a function response,
        // where a `$ref` key names a response part.
        deferred,
      ),
  );
  return changed();
}

/**
 * Rewrite, in place, every custom tool `input_schema` in an Anthropic Messages
 * request body into the subset Gemini function declarations accept. Returns
 * how many schemas changed.
 */
export function rewriteGeminiMessagesRequestTools(
  payload: Record<string, unknown>,
  onLossy: (report: StrictToolSchemaLossyReport) => void = () => {},
): number {
  const { convert, changed } = geminiRequestConverter(onLossy);
  rewriteMessagesToolSchemas(payload, ({ name, inputSchema }) =>
    convert(name, inputSchema, false),
  );
  return changed();
}
