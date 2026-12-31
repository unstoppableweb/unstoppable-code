export type DemoPatchOp = readonly unknown[];

export interface DemoTransition {
  readonly via: string | null;
  readonly ops: readonly DemoPatchOp[];
}

export interface DemoData {
  readonly start?: string;
  readonly transitions: Readonly<Record<string, DemoTransition>>;
  readonly strings: readonly string[];
}

function nodeAt(view: Element, path: string): Node {
  let node: Node = view;
  if (path === '') return node;
  for (const index of path.split('.')) {
    node = node.childNodes[Number(index)] ?? node;
  }
  return node;
}

function setAttributes(element: Element, attributes: unknown): void {
  if (typeof attributes !== 'object' || attributes === null) return;
  for (const [name, value] of Object.entries(attributes)) {
    if (value === null) element.removeAttribute(name);
    else if (typeof value === 'string') element.setAttribute(name, value);
  }
}

export function applyPatch(
  view: Element,
  ops: readonly DemoPatchOp[],
  strings: readonly string[],
): Element[] {
  const added: Element[] = [];
  for (const op of ops) {
    const node = nodeAt(view, String(op[0]));
    if (op[1] === 't') {
      node.textContent = String(op[2]);
    } else if (op[1] === 'a' && node instanceof Element) {
      setAttributes(node, op[2]);
    } else if (op[1] === 's' && node instanceof Element) {
      const index = Number(op[2]);
      for (let count = Number(op[3]); count > 0; count--) {
        node.childNodes[index]?.remove();
      }
      const markup =
        typeof op[4] === 'number' ? (strings[op[4]] ?? '') : String(op[4]);
      if (markup === '') continue;
      const holder = node.cloneNode(false);
      if (!(holder instanceof Element)) continue;
      holder.innerHTML = markup;
      const before = node.childNodes[index] ?? null;
      while (holder.firstChild) {
        if (holder.firstChild instanceof Element) added.push(holder.firstChild);
        node.insertBefore(holder.firstChild, before);
      }
    }
  }
  return added;
}

export function patchTarget(view: Element, path: unknown): Node {
  return nodeAt(view, String(path));
}

export function restTranscript(view: Element): void {
  for (const scroller of view.querySelectorAll<HTMLElement>('[data-s="e"]')) {
    const first = scroller.firstElementChild;
    if (!(first instanceof HTMLElement)) continue;
    first.style.marginBottom = '0px';
    const scale =
      scroller.offsetHeight > 0
        ? scroller.getBoundingClientRect().height / scroller.offsetHeight
        : 1;
    if (!(scale > 0)) continue;
    const overflow =
      scroller.getBoundingClientRect().top / scale +
      scroller.clientTop +
      parseFloat(getComputedStyle(scroller).paddingTop) -
      first.getBoundingClientRect().top / scale;
    const offset = scroller.scrollHeight - scroller.clientHeight - overflow;
    first.style.marginBottom = `${Math.round(offset * 1000) / 1000}px`;
  }
}

export function disableResizeHandles(root: ShadowRoot): void {
  for (const element of root.querySelectorAll<HTMLElement>('*')) {
    if (/resize/.test(getComputedStyle(element).cursor)) {
      element.style.pointerEvents = 'none';
      element.style.cursor = 'default';
    }
  }
}
