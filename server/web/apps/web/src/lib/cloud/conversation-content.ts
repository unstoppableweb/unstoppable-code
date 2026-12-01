export function textOfConversationContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (
        typeof part === 'object' &&
        part !== null &&
        'text' in part &&
        typeof part.text === 'string'
      ) {
        return part.text;
      }
      return '';
    })
    .join('');
}

export function isConversationTextContent(content: unknown): boolean {
  return (
    typeof content === 'string' ||
    (Array.isArray(content) &&
      content.some(
        (part) =>
          typeof part === 'object' &&
          part !== null &&
          'text' in part &&
          typeof part.text === 'string',
      ))
  );
}

function blockText(block: unknown): string | null {
  return typeof block === 'object' &&
    block !== null &&
    'type' in block &&
    block.type === 'text' &&
    'text' in block &&
    typeof block.text === 'string'
    ? block.text
    : null;
}

/**
 * The text an assistant message ends its turn with, as desktop reads a
 * turn's final assistant message: the last run of text blocks with any text,
 * after the tool calls before it (CAN-6857). A conversation v2 turn keeps its
 * text and tool calls in one message, so its whole text would also carry
 * what it said before each tool ran. Without blocks, its whole text.
 */
export function finalTextOfConversationMessage(message: {
  readonly content: unknown;
  readonly contentBlocks?: readonly unknown[];
}): string {
  const blocks = message.contentBlocks;
  if (blocks === undefined || blocks.length === 0)
    return textOfConversationContent(message.content);
  let last = '';
  let run = '';
  for (const block of blocks) {
    const text = blockText(block);
    if (text !== null) {
      run += text;
      continue;
    }
    if (run.trim().length > 0) last = run;
    run = '';
  }
  return run.trim().length > 0 ? run : last;
}
