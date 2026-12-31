import { Element, type Descendant } from 'slate';
import type { CustomText, FileReferenceElement } from '../types';

export function richDraftHasContent(nodes: readonly Descendant[]): boolean {
  return nodes.some((node) =>
    Element.isElement(node)
      ? node.type === 'file-reference' || richDraftHasContent(node.children)
      : /\S/.test(node.text),
  );
}

export function appendDraftText(
  draft: readonly Descendant[] | undefined,
  text: string,
  files: readonly string[] = [],
  compact = false,
): Descendant[] {
  const paragraph = (line: string): Descendant => ({
    type: 'paragraph',
    children: [{ text: line }],
  });
  const starter =
    text === '' && files.length > 0
      ? []
      : compact
        ? [paragraph(text.replace(/\r\n/g, '\n'))]
        : text.split(/\r?\n/).map(paragraph);
  if (files.length > 0) {
    const children: (CustomText | FileReferenceElement)[] = [{ text: '' }];
    for (const absolutePath of files)
      children.push(
        {
          type: 'file-reference',
          displayPath: absolutePath.split(/[\\/]/).pop() ?? absolutePath,
          absolutePath,
          children: [{ text: '' }],
        },
        { text: ' ' },
      );
    starter.push({ type: 'paragraph', children });
  }
  return draft && richDraftHasContent(draft)
    ? [...structuredClone([...draft]), paragraph(''), ...starter]
    : starter;
}
