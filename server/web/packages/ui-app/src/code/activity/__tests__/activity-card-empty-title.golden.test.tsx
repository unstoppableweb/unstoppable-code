/** @jest-environment jsdom */
/**
 * CAN-8862: an Activity card with no content says what its host names for a
 * scope that shows only some sections, else that nothing has happened here
 * yet. Rows the person hid with content still say so first.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ActivityCardView, type ActivityCardRow } from '../ActivityCardView';

const PARTIAL =
  "Nothing yet in Agent Tasks. Other activity for this task doesn't show here.";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function renderCard(props: {
  readonly rows?: readonly ActivityCardRow[];
  readonly hiddenKeys?: ReadonlySet<string>;
  readonly emptyTitle?: string;
}): string | null {
  container = document.createElement('div');
  document.body.append(container);
  const mounted = createRoot(container);
  root = mounted;
  act(() => {
    mounted.render(
      <ActivityCardView
        rows={props.rows ?? []}
        expandedKeys={new Set()}
        onToggleExpanded={(): void => undefined}
        {...(props.hiddenKeys
          ? {
              hiddenKeys: props.hiddenKeys,
              onHiddenChange: (): void => undefined,
            }
          : {})}
        {...(props.emptyTitle === undefined
          ? {}
          : { emptyTitle: props.emptyTitle })}
      />,
    );
  });
  return (
    container.querySelector('[data-testid="activity-card-empty"]')
      ?.textContent ?? null
  );
}

describe("an empty Activity card's title (CAN-8862)", () => {
  it('says nothing has happened here yet when its host names nothing', () => {
    expect(renderCard({})).toBe('Nothing has happened here yet.');
  });

  it('says what its host names for a scope that shows only some sections', () => {
    expect(renderCard({ emptyTitle: PARTIAL })).toBe(PARTIAL);
  });

  it('still says every section with content is hidden first', () => {
    const plans: ActivityCardRow = {
      key: 'plans',
      group: 'work',
      block: 'work',
      label: 'Plans',
      title: 'Plans',
      icon: null,
      renderBody: () => null,
    };
    expect(
      renderCard({
        rows: [plans],
        hiddenKeys: new Set(['plans']),
        emptyTitle: PARTIAL,
      }),
    ).toBe('Every section with content is hidden.');
  });
});
