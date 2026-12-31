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

function isModelTurnItem(item: unknown): boolean {
  return (
    isAssistantMessage(item) ||
    (isRecord(item) &&
      (item.type === 'reasoning' || CALL_ITEM_TYPES.has(item.type)))
  );
}

export function isGatewayTranslatedResponsesModel(
  modelId: string | undefined,
): boolean {
  if (modelId === undefined) return false;
  const slash = modelId.indexOf('/');
  return slash > 0 && modelId.slice(0, slash) !== 'openai';
}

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

export function canonicalizeResponsesRequestHistory(
  payload: JsonRecord,
): number {
  if (!Array.isArray(payload.input)) return 0;
  const { input, moved } = canonicalizeResponsesHistoryOrder(payload.input);
  if (moved > 0) payload.input = input;
  return moved;
}
