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
