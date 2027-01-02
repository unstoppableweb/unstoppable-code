import { Element as SlateElement, type Descendant } from 'slate';

export function draftHasContent(nodes: Descendant[]): boolean {
  return nodes.some(nodeHasContent);
}

function nodeHasContent(node: Descendant): boolean {
  if (!SlateElement.isElement(node)) return /\S/.test(node.text);
  if (node.type === 'file-reference') return true;
  return node.children.some(nodeHasContent);
}
