type DynamicToolCallOutputContentItem =
  | { type: 'inputText'; text: string }
  | { type: 'inputImage'; imageUrl: string }
  | { type: 'inputAudio'; audioUrl: string };

export type DynamicToolCallResponse = {
  contentItems: Array<DynamicToolCallOutputContentItem>;
  success: boolean;
};

const MAX_RESULT_BYTES = 64 * 1024;

export type CodexDynamicToolResultClass =
  | { readonly kind: 'ok'; readonly normalized: DynamicToolCallResponse }
  | { readonly kind: 'denied'; readonly text: string };

export function classifyCodexDynamicToolResult(
  response: DynamicToolCallResponse,
  maxBytes = MAX_RESULT_BYTES,
): CodexDynamicToolResultClass {
  if (
    !Array.isArray(response.contentItems) ||
    response.contentItems.length > 256 ||
    typeof response.success !== 'boolean'
  )
    return { kind: 'denied', text: 'Invalid host tool result.' };
  let bytes = 0;
  for (const item of response.contentItems) {
    const value =
      item.type === 'inputText'
        ? item.text
        : item.type === 'inputImage'
          ? item.imageUrl
          : item.type === 'inputAudio'
            ? item.audioUrl
            : undefined;
    if (typeof value !== 'string' || value.length > maxBytes)
      return { kind: 'denied', text: 'Invalid or oversized host tool result.' };
    bytes += Buffer.byteLength(value, 'utf8');
    if (bytes > maxBytes)
      return {
        kind: 'denied',
        text: 'Host tool result exceeds the output limit.',
      };
  }
  const contentItems = response.contentItems.map((item) => {
    switch (item.type) {
      case 'inputText':
        return { type: item.type, text: item.text };
      case 'inputImage':
        return { type: item.type, imageUrl: item.imageUrl };
      case 'inputAudio':
        return { type: item.type, audioUrl: item.audioUrl };
    }
  });
  const result = { success: response.success, contentItems };
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > maxBytes)
    return {
      kind: 'denied',
      text: 'Host tool result exceeds the output limit.',
    };
  return { kind: 'ok', normalized: result };
}
