export const PROMPT_MENTION_KIND = 'prompt';

export interface PromptMentionReference {
  displayPath: string;
  absolutePath: string;
  kind?: string;
  textStart?: number;
}

export interface ExpandedPromptMentions<T extends PromptMentionReference> {
  text: string;
  fileReferences: T[];
}

export type PromptBodyReader = (absolutePath: string) => Promise<string>;

export function isPromptMentionReference(
  reference: PromptMentionReference,
): boolean {
  return reference.kind === PROMPT_MENTION_KIND;
}

export async function expandPromptMentionsWithReader<
  T extends PromptMentionReference,
>(
  text: string,
  fileReferences: readonly T[],
  readPromptBody: PromptBodyReader,
): Promise<ExpandedPromptMentions<T>> {
  if (!fileReferences.some(isPromptMentionReference)) {
    return { text, fileReferences: [...fileReferences] };
  }

  const passthrough: T[] = [];
  const replacements: Array<{ start: number; length: number; body: string }> =
    [];
  let legacySearchStart = 0;

  for (const ref of fileReferences) {
    if (!isPromptMentionReference(ref)) {
      passthrough.push(ref);
      continue;
    }
    const body = await readPromptBody(ref.absolutePath);
    const exactIndex =
      ref.textStart !== undefined &&
      text.slice(ref.textStart, ref.textStart + ref.displayPath.length) ===
        ref.displayPath
        ? ref.textStart
        : -1;
    const index =
      exactIndex >= 0
        ? exactIndex
        : text.indexOf(ref.displayPath, legacySearchStart);
    if (index === -1) {
      passthrough.push(ref);
      continue;
    }
    replacements.push({
      start: index,
      length: ref.displayPath.length,
      body: body.trim(),
    });
    if (exactIndex < 0) {
      legacySearchStart = index + ref.displayPath.length;
    }
  }

  let nextText = text;
  for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
    nextText =
      nextText.slice(0, replacement.start) +
      replacement.body +
      nextText.slice(replacement.start + replacement.length);
  }

  return { text: nextText, fileReferences: passthrough };
}
