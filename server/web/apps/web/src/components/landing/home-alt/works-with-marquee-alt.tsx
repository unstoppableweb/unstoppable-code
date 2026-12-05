import type { JSX } from 'react';
import { LandingCell } from '@/components/landing/landing-layout';
import { WORKS_WITH, WorksWithItem } from '../home/home-works-with';
import altStyles from './unstoppable-home-alt.module.css';

/**
 * The Works with row on phones (Daniil, 2026-12-03: "make it scrolling
 * animated on mobile so it fits in 1 line"): the label, then under it the
 * logos moving past in one line, in place of the grid's three rows of tiles.
 * The logos are drawn twice so the line loops without a gap; the second
 * set is hidden from assistive technology. With reduced motion the line
 * stands still and scrolls by hand.
 */
export function WorksWithMarqueeAlt(): JSX.Element {
  return (
    <LandingCell col={[1, 13]} className={altStyles.worksMarquee}>
      <span className={altStyles.worksMarqueeLabel}>Works with</span>
      <div className={altStyles.worksMarqueeView}>
        <div className={altStyles.worksMarqueeTrack}>
          {[false, true].map((copy) => (
            <ul
              key={copy ? 'copy' : 'logos'}
              className={altStyles.worksMarqueeSet}
              aria-hidden={copy ? 'true' : undefined}
            >
              {WORKS_WITH.map((logo) => (
                <li key={logo.name}>
                  <WorksWithItem logo={logo} />
                </li>
              ))}
            </ul>
          ))}
        </div>
      </div>
    </LandingCell>
  );
}
