export interface HighlightContributor {
  readonly ownerDocument: Document;
  set: (name: string, ranges: readonly Range[]) => void;
  clear: (name: string) => void;
  dispose: () => void;
}

type HighlightWindow = NonNullable<Document['defaultView']>;

type WindowHighlightRanges = Map<string, Map<number, readonly Range[]>>;

const rangesByWindow = new WeakMap<HighlightWindow, WindowHighlightRanges>();
let nextContributorId = 0;

function highlightsSupported(view: HighlightWindow): boolean {
  return (
    typeof view.CSS !== 'undefined' &&
    typeof view.Highlight === 'function' &&
    view.CSS.highlights !== undefined
  );
}

function windowRanges(view: HighlightWindow): WindowHighlightRanges {
  const existing = rangesByWindow.get(view);
  if (existing) {
    return existing;
  }
  const created: WindowHighlightRanges = new Map();
  rangesByWindow.set(view, created);
  return created;
}

function paint(view: HighlightWindow, name: string): void {
  if (!highlightsSupported(view)) {
    return;
  }
  const union: Range[] = [];
  windowRanges(view)
    .get(name)
    ?.forEach((ranges) => {
      union.push(...ranges);
    });
  if (union.length === 0) {
    view.CSS.highlights.delete(name);
    return;
  }
  view.CSS.highlights.set(name, new view.Highlight(...union));
}

export function createHighlightContributor(
  ownerDocument: Document,
): HighlightContributor {
  nextContributorId += 1;
  const id = nextContributorId;
  const names = new Set<string>();

  const set = (name: string, ranges: readonly Range[]): void => {
    const view = ownerDocument.defaultView;
    if (!view) {
      return;
    }
    const byName = windowRanges(view);
    const contributors =
      byName.get(name) ?? new Map<number, readonly Range[]>();
    if (ranges.length === 0) {
      contributors.delete(id);
      names.delete(name);
    } else {
      contributors.set(id, [...ranges]);
      names.add(name);
    }
    if (contributors.size === 0) {
      byName.delete(name);
    } else {
      byName.set(name, contributors);
    }
    paint(view, name);
  };

  const clear = (name: string): void => {
    set(name, []);
  };

  const dispose = (): void => {
    for (const name of Array.from(names)) {
      clear(name);
    }
  };

  return { ownerDocument, set, clear, dispose };
}
