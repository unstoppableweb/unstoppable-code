interface FileReference {
  readonly absolutePath: string;
  readonly displayPath: string;
}

interface MessageSource {
  readonly role: string;
  readonly hidden?: boolean;
  readonly parentBlockId?: string;
  readonly parentToolUseId?: string;
  readonly blocks: readonly (
    | { readonly type: 'text'; readonly text: string }
    | {
        readonly type: 'file_references';
        readonly references: readonly FileReference[];
      }
    | { readonly type: string }
  )[];
}

export function isVisibleReadMessage<T extends MessageSource>(
  message: T,
): message is T & { role: 'user' | 'assistant' } {
  return (
    (message.role === 'user' || message.role === 'assistant') &&
    message.hidden !== true &&
    message.parentBlockId === undefined &&
    message.parentToolUseId === undefined
  );
}

function referenceBasename(reference: FileReference): string {
  const separator =
    reference.absolutePath.startsWith('/') &&
    !reference.absolutePath.startsWith('//')
      ? /\//
      : /[\\/]/;
  for (const path of [reference.displayPath, reference.absolutePath]) {
    const name = path?.trim().split(separator).pop()?.trim();
    if (name && name !== '.' && name !== '..' && !/^[A-Za-z]:$/.test(name)) {
      return name;
    }
  }
  return '';
}

export function visibleMessageRawText(message: MessageSource): string {
  if (!isVisibleReadMessage(message)) return '';
  return message.blocks
    .map((block) => {
      switch (block.type) {
        case 'text':
          return 'text' in block ? block.text : '';
        case 'file_references':
          if (!('references' in block)) return '';
          return block.references
            .map((reference) => {
              const name = referenceBasename(reference);
              return name ? `[file] ${name}` : '';
            })
            .filter(Boolean)
            .join('\n');
        default:
          return '';
      }
    })
    .filter(Boolean)
    .join('\n\n')
    .trim();
}

export function projectVisibleMessageText(
  message: MessageSource,
  limit: number,
): {
  text: string;
  truncated: boolean;
} {
  const raw = visibleMessageRawText(message);
  if (raw.length <= limit) {
    return { text: raw, truncated: false };
  }
  const suffix = `\n\n[truncated ${raw.length - limit} chars]`;
  return {
    text: `${raw.slice(0, Math.max(0, limit - suffix.length))}${suffix}`,
    truncated: true,
  };
}
