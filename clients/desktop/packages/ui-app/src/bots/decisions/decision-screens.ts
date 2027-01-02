export interface DecisionScreen {
  readonly index: number;
  readonly id: string | null;
  readonly title: string;
  readonly html: () => string;
}

const SCREEN_ID_MAX = 128;
const SCREEN_TITLE_MAX = 200;
const SCREENS_MAX = 200;

function clip(value: string, max: number): string {
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function screenTitle(section: Element, fallback: string): string {
  const heading = section.querySelector('h1, h2, h3');
  const text = heading?.textContent ?? '';
  const cid = heading?.querySelector('.cid')?.textContent ?? '';
  const label = clip(
    cid.length > 0 && text.startsWith(cid)
      ? `${cid} ${text.slice(cid.length)}`
      : text,
    SCREEN_TITLE_MAX,
  );
  return label.length > 0 ? label : fallback;
}

function isolate(doc: Document, keep: Element): string {
  const copy = doc.cloneNode(true);
  if (!(copy instanceof Document)) return doc.documentElement.outerHTML;
  const path: number[] = [];
  let node: Element | null = keep;
  while (node !== null && node !== doc.body && node.parentElement !== null) {
    path.unshift(
      Array.prototype.indexOf.call(node.parentElement.children, node),
    );
    node = node.parentElement;
  }
  let target: Element = copy.body;
  for (const index of path) {
    const parent: Element = target;
    const child = parent.children.item(index);
    if (child === null) break;
    for (const sibling of [...parent.children]) {
      if (sibling === child) continue;
      if (sibling.tagName === 'STYLE' || sibling.tagName === 'LINK') continue;
      sibling.remove();
    }
    target = child;
  }
  return `<!doctype html>${copy.documentElement.outerHTML}`;
}

export function splitDecisionScreens(content: string): DecisionScreen[] {
  if (typeof DOMParser === 'undefined')
    return [{ index: 1, id: null, title: '', html: () => content }];
  const doc = new DOMParser().parseFromString(content, 'text/html');
  const sections = [...doc.body.querySelectorAll('section[id]')].filter(
    (section) =>
      (section.parentElement?.closest('section[id]') ?? null) === null,
  );
  if (sections.length < 2)
    return [{ index: 1, id: null, title: '', html: () => content }];
  return sections.slice(0, SCREENS_MAX).map((section, offset) => {
    const id = clip(section.id, SCREEN_ID_MAX);
    return {
      index: offset + 1,
      id: id.length > 0 ? id : null,
      title: screenTitle(section, id),
      html: () => isolate(doc, section),
    };
  });
}
