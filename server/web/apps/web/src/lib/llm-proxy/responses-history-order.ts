/**
 * Responses-API history canonicalization for gateway-translated models.
 *
 * AI Gateway can finish a streamed assistant message after the function calls
 * that follow it in `response.output`. Codex appends history in completion
 * order, so its next request carries the message between those calls and
 * their outputs. Gemini 4 Argon never answers such a request: the stream stalls
 * after its first reasoning delta. Moving the message back in front of its
 * model-turn group restores the original output order.
 */

type JsonRecord = Record<string, unknown>;

const CALL_ITEM_TYPES: ReadonlySet<unknown> = new Set([
  'function_call',
  'custom_tool_call',
]);

const CALL_OUTPUT_ITEM_TYPES: ReadonlySet<unknown> = new Set([
  'function_call_output',
  'custom_tool_call_output',
]);

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAssistantMessage(item: unknown): boolean {
  return (
    isRecord(item) &&
    (item.type === 'message' || item.type === undefined) &&
    item.role === 'assistant'
  );
}

/** Items a model emits within one turn: messages, reasoning, and tool calls. */
function isModelTurnItem(item: unknown): boolean {
  return (
    isAssistantMessage(item) ||
    (isRecord(item) &&
      (item.type === 'reasoning' || CALL_ITEM_TYPES.has(item.type)))
  );
}

/**
 * Whether a request for this model is translated by AI Gateway to another
 * provider's API. Native OpenAI routes reach OpenAI's Responses API unchanged.
 */
export function isGatewayTranslatedResponsesModel(
  modelId: string | undefined,
): boolean {
  if (modelId === undefined) return false;
  const slash = modelId.indexOf('/');
  return slash > 0 && modelId.slice(0, slash) !== 'openai';
}

/**
 * A model-turn group is a maximal run of model-turn items. When an assistant
 * message sits between a group's tool calls and the tool outputs that answer
 * them, every assistant message of that group moves ahead of its reasoning and
 * tool calls; all other relative order is kept. Groups are bounded by any item
 * that is not a model-turn item, so nothing crosses a tool output or a user,
 * developer, or system message. A history whose tool calls are directly
 * followed by their outputs is returned unchanged.
 */
export function canonicalizeResponsesHistoryOrder(input: readonly unknown[]): {
  input: unknown[];
  moved: number;
} {
  const ordered: unknown[] = [];
  let moved = 0;
  let index = 0;
  while (index < input.length) {
    if (!isModelTurnItem(input[index])) {
      ordered.push(input[index]);
      index += 1;
      continue;
    }
    let end = index;
    while (end < input.length && isModelTurnItem(input[end])) end += 1;
    const group = input.slice(index, end);
    const next = input[end];
    const answered = isRecord(next) && CALL_OUTPUT_ITEM_TYPES.has(next.type);
    const firstCall = group.findIndex(
      (item) => isRecord(item) && CALL_ITEM_TYPES.has(item.type),
    );
    const lateMessages =
      answered && firstCall >= 0
        ? group.slice(firstCall + 1).filter(isAssistantMessage).length
        : 0;
    if (lateMessages === 0) {
      ordered.push(...group);
    } else {
      ordered.push(
        ...group.filter(isAssistantMessage),
        ...group.filter((item) => !isAssistantMessage(item)),
      );
      moved += lateMessages;
    }
    index = end;
  }
  return { input: ordered, moved };
}

/**
 * Canonicalize the `input` history of a parsed Responses request in place.
 * Returns how many items moved; zero leaves the payload untouched.
 */
export function canonicalizeResponsesRequestHistory(
  payload: JsonRecord,
): number {
  if (!Array.isArray(payload.input)) return 0;
  const { input, moved } = canonicalizeResponsesHistoryOrder(payload.input);
  if (moved > 0) payload.input = input;
  return moved;
}
