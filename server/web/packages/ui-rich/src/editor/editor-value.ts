import { Element as SlateElement, type Descendant } from 'slate';
import {
  createEmptyValue,
  type CustomText,
  type FileReferenceElement,
  type SerializedEditorValue,
  type SerializedFileReference,
} from '../types';

export function serializeEditorValue(
  value: Descendant[],
): SerializedEditorValue {
  const fileReferences: SerializedFileReference[] = [];
  let textOffset = 0;

  const serializeNode = (node: Descendant): string => {
    if (SlateElement.isElement(node)) {
      if (node.type === 'file-reference') {
        fileReferences.push({
          displayPath: node.displayPath,
          absolutePath: node.absolutePath,
          ...(node.repoName ? { repoName: node.repoName } : {}),
          ...(node.kind !== undefined ? { kind: node.kind } : {}),
          textStart: textOffset,
        });
        textOffset += node.displayPath.length;
        return node.displayPath;
      }
      return node.children.map(serializeNode).join('');
    }

    textOffset += node.text.length;
    return node.text;
  };

  const serializedLines = value.map((node, index) => {
    if (index > 0) textOffset += 1;
    return serializeNode(node);
  });

  return {
    text: serializedLines.join('\n'),
    fileReferences,
  };
}

export function buildEditorValueFromMessage(
  text: string,
  fileReferences: readonly SerializedFileReference[],
): Descendant[] {
  if (text === '' && fileReferences.length === 0) {
    return createEmptyValue();
  }

  const positionedRefs = fileReferences
    .filter(
      (ref): ref is SerializedFileReference & { textStart: number } =>
        ref.textStart !== undefined &&
        text.slice(ref.textStart, ref.textStart + ref.displayPath.length) ===
          ref.displayPath,
    )
    .slice()
    .sort((a, b) => a.textStart - b.textStart);
  const positionsAreExact =
    positionedRefs.length === fileReferences.length &&
    positionedRefs.every(
      (ref, index) =>
        index === 0 ||
        ref.textStart >=
          positionedRefs[index - 1].textStart +
            positionedRefs[index - 1].displayPath.length,
    );

  if (positionsAreExact) {
    let lineStart = 0;
    return text.split('\n').map((line) => {
      const children: (CustomText | FileReferenceElement)[] = [];
      let cursor = 0;
      for (const ref of positionedRefs) {
        if (
          ref.textStart < lineStart ||
          ref.textStart >= lineStart + line.length
        ) {
          continue;
        }
        const localStart = ref.textStart - lineStart;
        if (localStart > cursor) {
          children.push({ text: line.slice(cursor, localStart) });
        }
        children.push({
          type: 'file-reference',
          displayPath: ref.displayPath,
          absolutePath: ref.absolutePath,
          ...(ref.repoName ? { repoName: ref.repoName } : {}),
          ...(ref.kind !== undefined ? { kind: ref.kind } : {}),
          children: [{ text: '' }],
        });
        cursor = localStart + ref.displayPath.length;
      }
      if (cursor < line.length) children.push({ text: line.slice(cursor) });
      if (children.length === 0) children.push({ text: '' });
      lineStart += line.length + 1;
      return { type: 'paragraph' as const, children };
    });
  }

  const remainingRefs = new Map<string, SerializedFileReference[]>();
  for (const ref of fileReferences) {
    const refs = remainingRefs.get(ref.displayPath);
    if (refs) {
      refs.push(ref);
    } else {
      remainingRefs.set(ref.displayPath, [ref]);
    }
  }

  const lines = text.split('\n');
  return lines.map((line) => {
    const children: (CustomText | FileReferenceElement)[] = [];
    let cursor = 0;

    while (cursor <= line.length) {
      let bestIdx = -1;
      let bestPath = '';
      let bestRef: SerializedFileReference | undefined;
      const entries = Array.from(remainingRefs.entries());
      for (const [path, refs] of entries) {
        const ref = refs[0];
        if (!ref) continue;
        const idx = line.indexOf(path, cursor);
        if (idx >= 0 && (bestIdx === -1 || idx < bestIdx)) {
          bestIdx = idx;
          bestPath = path;
          bestRef = ref;
        }
      }

      if (bestIdx === -1 || bestRef === undefined) {
        if (cursor < line.length) {
          children.push({ text: line.slice(cursor) });
        }
        break;
      }

      if (bestIdx > cursor) {
        children.push({ text: line.slice(cursor, bestIdx) });
      }
      children.push({
        type: 'file-reference',
        displayPath: bestRef.displayPath,
        absolutePath: bestRef.absolutePath,
        ...(bestRef.repoName ? { repoName: bestRef.repoName } : {}),
        ...(bestRef.kind !== undefined ? { kind: bestRef.kind } : {}),
        children: [{ text: '' }],
      });
      cursor = bestIdx + bestPath.length;
      const refs = remainingRefs.get(bestPath);
      if (!refs || refs.length <= 1) {
        remainingRefs.delete(bestPath);
      } else {
        remainingRefs.set(bestPath, refs.slice(1));
      }
    }

    if (children.length === 0) {
      children.push({ text: '' });
    }
    return { type: 'paragraph' as const, children };
  });
}
