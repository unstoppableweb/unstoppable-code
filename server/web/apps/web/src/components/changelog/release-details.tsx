'use client';

import { useId, useLayoutEffect, useRef, useState, type JSX } from 'react';
import type { ReleaseNotesEntry } from '@canopy/protocol/release-notes';
import { ControlButton } from '@canopy/ui-shared/components';
import { ChevronDownIcon } from '@canopy/ui-shared/icons/AppIcons';
import styles from './changelog-page.module.css';

type ReleaseDetail = NonNullable<ReleaseNotesEntry['details']>[number];

/**
 * Every change in a release, grouped as the feed groups them, behind one
 * toggle (Daniil, 2026-12-02). It starts collapsed. Opening staggers the
 * groups in; closing is immediate, and when the list's top has scrolled out
 * of view it keeps the toggle where it was on screen, under the cursor.
 */
export function ReleaseDetails({
  details,
}: {
  details: readonly ReleaseDetail[];
}): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const collapseRef = useRef<HTMLDivElement | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  // Where the toggle sat on screen before an instant collapse, to put it back
  // once the list above it is gone.
  const keepToggleAt = useRef<number | null>(null);
  useLayoutEffect(() => {
    const top = keepToggleAt.current;
    const toggle = toggleRef.current;
    keepToggleAt.current = null;
    if (top === null || !toggle) return;
    window.scrollBy({
      top: toggle.getBoundingClientRect().top - top,
      behavior: 'instant',
    });
  }, [open]);
  if (details.length === 0) return null;
  const toggle = (): void => {
    const collapse = collapseRef.current;
    // Hiding a list whose top has scrolled out of view would pull the page
    // out from under the reader: keep the toggle where it was instead.
    if (open && collapse) {
      const headerBottom =
        document.querySelector('header')?.getBoundingClientRect().bottom ?? 0;
      if (collapse.getBoundingClientRect().top < headerBottom) {
        keepToggleAt.current =
          toggleRef.current?.getBoundingClientRect().top ?? null;
      }
    }
    setOpen((value) => !value);
  };
  return (
    <>
      {/* Always mounted; its groups animate in on open. Inert while closed,
          so its text is out of reach. */}
      <div
        className={styles.collapse}
        data-open={open ? '' : undefined}
        inert={!open}
        ref={collapseRef}
      >
        <div className={styles.collapseInner}>
          <div className={styles.details} id={listId}>
            {details.map((detail, detailIndex) => (
              <div
                className={styles.detail}
                key={`${detailIndex}:${detail.heading}`}
              >
                <h3>{detail.heading}</h3>
                <ul>
                  {detail.items.map((item, itemIndex) => (
                    <li key={`${itemIndex}:${item}`}>{item}</li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </div>
      </div>
      {/* Primary, with the chevron leading on the bullets' line and the label
          where the items' text starts (Daniil, 2026-12-02). */}
      <div className={styles.toggleRow}>
        <ControlButton
          aria-controls={listId}
          aria-expanded={open}
          onClick={toggle}
          presentation="marketing-changelog-toggle"
          ref={toggleRef}
        >
          <ChevronDownIcon aria-hidden size="md" />
          {open ? 'Hide changes' : 'Show all changes'}
        </ControlButton>
      </div>
    </>
  );
}
