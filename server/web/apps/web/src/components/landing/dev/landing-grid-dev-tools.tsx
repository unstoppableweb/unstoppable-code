'use client';

/**
 * The landing lab's grid panel and guides, for `next dev` only (Daniil,
 * 2026-12-02: "give me as a developer grid and dialkit that we had in the
 * lab"). `LandingDevToolsLoader` imports this module only in development, so
 * production bundles carry neither it nor DialKit.
 *
 * The real grid places cells in CSS on fixed column counts (38 wide, 19 on
 * tablets, 4 on phones), so unlike the lab the column count is shown, not
 * dialled. The panel overrides the grid's other numbers live: max width,
 * margin, section spacing and the 2- and 3-column gaps, at the wide
 * breakpoint where the lab applied them in full. G toggles every guide.
 */
import { DialRoot, useDialKitController } from 'dialkit';
import 'dialkit/styles.css';
import { useEffect, useRef, useState, type JSX } from 'react';
import layoutStyles from '../landing-layout.module.css';
import styles from './landing-grid-dev-tools.module.css';
import { LandingSpacingGuide } from './landing-spacing-guide';

interface GridNumbers {
  readonly maxWidth: number;
  readonly margin: number;
  readonly baseline: number;
  readonly section: number;
  readonly twoColumnGutter: number;
  readonly threeColumnGutter: number;
}

const DEFAULTS: GridNumbers = {
  maxWidth: 1200,
  margin: 24,
  baseline: 4,
  section: 240,
  twoColumnGutter: 64,
  threeColumnGutter: 32,
};

type Tuple = [number, number, number, number];

/** A dial's value, lowest, highest and step, typed as the tuple it is. */
function dial(...values: Tuple): Tuple {
  return values;
}

const DIAL_CONFIG = {
  reset: { type: 'action' as const, label: 'Reset to defaults' },
  grid: {
    maxWidth: dial(DEFAULTS.maxWidth, 960, 1920, 40),
    margin: dial(DEFAULTS.margin, 16, 128, 8),
    baseline: dial(DEFAULTS.baseline, 4, 16, 4),
    section: dial(DEFAULTS.section, 96, 384, 8),
    twoColumnGutter: dial(DEFAULTS.twoColumnGutter, 0, 128, 8),
    threeColumnGutter: dial(DEFAULTS.threeColumnGutter, 0, 128, 8),
  },
  guides: {
    columns: false,
    baseline: false,
    outlines: false,
    // Every padding, margin and gap as a coloured box per preset (S).
    spacing: false,
  },
};

const OVERRIDE_STYLE_ID = 'landing-grid-dev-overrides';

function overrideCss(grid: GridNumbers): string {
  const page = `:root .${layoutStyles.page}`;
  const wide: string[] = [];
  if (grid.margin !== DEFAULTS.margin)
    wide.push(`--landing-margin: ${grid.margin}px;`);
  if (grid.section !== DEFAULTS.section)
    wide.push(`--landing-section: ${grid.section}px;`);
  if (grid.twoColumnGutter !== DEFAULTS.twoColumnGutter)
    wide.push(`--landing-gutter-2: ${grid.twoColumnGutter}px;`);
  if (grid.threeColumnGutter !== DEFAULTS.threeColumnGutter)
    wide.push(`--landing-gutter-3: ${grid.threeColumnGutter}px;`);
  return [
    grid.maxWidth === DEFAULTS.maxWidth
      ? ''
      : `${page} { --landing-max: ${grid.maxWidth}px; }`,
    wide.length === 0
      ? ''
      : `@media (min-width: 1080px) { ${page} { ${wide.join(' ')} } }`,
    `html[data-landing-outlines] .${layoutStyles.cell} { outline: 1px dashed var(--fg-accent); outline-offset: -1px; }`,
  ].join('\n');
}

/** The live grid's numbers, read from the page so the guides match it. */
function useLiveGrid(): {
  columns: number;
  margin: string;
  max: string;
} {
  const [live, setLive] = useState({
    columns: 0,
    margin: '24px',
    max: '1200px',
  });
  useEffect(() => {
    const read = (): void => {
      const page = document.querySelector(`.${layoutStyles.page}`);
      if (!page) return;
      const computed = getComputedStyle(page);
      setLive({
        columns:
          Number.parseInt(computed.getPropertyValue('--landing-columns'), 10) ||
          0,
        margin: computed.getPropertyValue('--landing-margin').trim() || '24px',
        max: computed.getPropertyValue('--landing-max').trim() || '1200px',
      });
    };
    read();
    window.addEventListener('resize', read);
    const observer = new MutationObserver(read);
    observer.observe(document.head, { childList: true, subtree: true });
    return () => {
      window.removeEventListener('resize', read);
      observer.disconnect();
    };
  }, []);
  return live;
}

export default function LandingGridDevTools(): JSX.Element {
  const resetGrid = useRef<(() => void) | null>(null);
  const dial = useDialKitController('Grid', DIAL_CONFIG, {
    id: 'landing-grid-dev-v7',
    persist: true,
    onAction: (action) => {
      if (action === 'reset') resetGrid.current?.();
    },
  });
  useEffect(() => {
    resetGrid.current = dial.resetValues;
  }, [dial]);
  const { grid, guides } = dial.values;

  useEffect(() => {
    let tag = document.getElementById(OVERRIDE_STYLE_ID);
    if (!tag) {
      tag = document.createElement('style');
      tag.id = OVERRIDE_STYLE_ID;
      document.head.append(tag);
    }
    tag.textContent = overrideCss(grid);
  }, [grid]);

  useEffect(() => {
    document.documentElement.toggleAttribute(
      'data-landing-outlines',
      guides.outlines,
    );
  }, [guides.outlines]);

  useEffect(
    () => () => {
      document.getElementById(OVERRIDE_STYLE_ID)?.remove();
      document.documentElement.removeAttribute('data-landing-outlines');
    },
    [],
  );

  // G turns the grid guides on or off, as in the lab; S the spacing guide.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const key = event.key.toLowerCase();
      if (key !== 'g' && key !== 's') return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (
        event.target instanceof HTMLElement &&
        event.target.closest('input, textarea, select, [contenteditable]')
      )
        return;
      const current = dial.getValues().guides;
      if (key === 's') {
        dial.setValues({ guides: { ...current, spacing: !current.spacing } });
        return;
      }
      const on = !(current.columns || current.baseline || current.outlines);
      dial.setValues({
        guides: { ...current, columns: on, baseline: on, outlines: on },
      });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dial]);

  const live = useLiveGrid();

  return (
    <>
      {guides.baseline ? (
        <div
          aria-hidden="true"
          className={styles.baseline}
          style={{ backgroundSize: `100% ${grid.baseline}px` }}
        />
      ) : null}
      {guides.columns && live.columns > 0 ? (
        <div aria-hidden="true" className={styles.columns}>
          <div
            className={styles.columnsRow}
            style={{
              gridTemplateColumns: `repeat(${live.columns}, minmax(0, 1fr))`,
              maxWidth: `calc(${live.max} + ${live.margin} * 2)`,
              paddingInline: live.margin,
            }}
          >
            {Array.from({ length: live.columns }, (_, index) => (
              <div className={styles.column} key={index}>
                <span>{index + 1}</span>
              </div>
            ))}
          </div>
        </div>
      ) : null}
      {guides.spacing ? <LandingSpacingGuide /> : null}
      <DialRoot
        defaultOpen={false}
        position="bottom-right"
        theme="dark"
        versions="menu"
      />
    </>
  );
}
