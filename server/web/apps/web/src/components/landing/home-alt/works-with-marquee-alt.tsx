import type { JSX } from 'react';
import { LandingCell } from '@/components/landing/landing-layout';
import { WORKS_WITH, WorksWithItem } from '../home/home-works-with';
import altStyles from './unstoppable-home-alt.module.css';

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
