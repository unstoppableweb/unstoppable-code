/**
 * Patches on a captured app window (`./generated/*.generated.ts`), and what
 * a still picture needs after one. A patch is a list of operations on the
 * window's view (`s-b` in its shadow root), addressed by child-index paths:
 *
 * - `[path, 't', text]` sets a node's text;
 * - `[path, 'a', { name: value | null }]` sets or removes attributes;
 * - `[path, 's', index, removeCount, html | stringIndex]` splices children,
 *   the new ones parsed from markup (or from `strings[stringIndex]`).
 *
 * The capture tool writes them (`./README.md`).
 */

/** One patch operation, as the generated data carries it. */
export type DemoPatchOp = readonly unknown[];

/** A captured change of state: a patch, applied to `via`'s copy when set. */
export interface DemoTransition {
  readonly via: string | null;
  readonly ops: readonly DemoPatchOp[];
}

/** A demo's captured states (`./generated/*.generated.ts`, `DEMO_DATA`). */
export interface DemoData {
  /** The state the window shows before the demo (the hero's is `start`). */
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

/**
 * Applies a patch to `view` (the window's `s-b`). Returns the elements it
 * put in, for a reveal.
 */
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
      // Parsed in the parent's own context (HTML or SVG).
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

/** The node a patch path points at (for reading before a patch applies). */
export function patchTarget(view: Element, path: unknown): Node {
  return nodeAt(view, String(path));
}

/**
 * The transcript rests at its end, a whole pixel of scroll in the app (its
 * scroll offset is scrollHeight - clientHeight, a whole number): the
 * sub-pixel offset that leaves, set on the scroller's content.
 */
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

/**
 * The app's panel resize handles (the sidebar's, the side panel's) do
 * nothing in a picture of the app, yet on hover they still showed their drag
 * bar and a resize cursor (Daniil, 2026-12-02: "remove drag at all from
 * here"). The snapshot's class names are generated, so the handles are found
 * by their resize cursor and switched off: no pointer, no hover state, the
 * arrow cursor. One pass when a window mounts.
 */
export function disableResizeHandles(root: ShadowRoot): void {
  for (const element of root.querySelectorAll<HTMLElement>('*')) {
    if (/resize/.test(getComputedStyle(element).cursor)) {
      element.style.pointerEvents = 'none';
      element.style.cursor = 'default';
    }
  }
}
