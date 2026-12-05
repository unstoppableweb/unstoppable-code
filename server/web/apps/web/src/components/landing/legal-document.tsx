import type { JSX, ReactNode } from 'react';
import {
  LandingCell,
  LandingGrid,
  LandingPage,
  landingTextClass,
  landingTitleClass,
} from '@/components/landing/landing-layout';
import { geistMono } from '@/components/landing/landing-fonts';
import styles from './legal-document.module.css';

export interface LegalDocumentSection {
  readonly heading: string;
  readonly paragraphs: readonly string[];
  /** A control shown under the section's text, such as cookie preferences. */
  readonly after?: ReactNode;
}

/**
 * The Terms and Privacy pages in the landing redesign (Daniil, 2026-12-02:
 * "update terms and privacy too based on the new designs"). There is no lab
 * page for them, so they follow the changelog, the redesign's other long
 * read: the title alone as the hero, the effective date in grey
 * with the intro under it, then one block per section with its heading in a
 * sticky left column and its text on the right, a hairline apart.
 */
export function LegalDocument({
  title,
  effectiveDate,
  intro,
  sections,
}: {
  readonly title: string;
  readonly effectiveDate: string;
  readonly intro: ReactNode;
  readonly sections: readonly LegalDocumentSection[];
}): JSX.Element {
  return (
    <LandingPage className={`${styles.page} ${geistMono.variable}`}>
      <article>
        <LandingGrid className={styles.hero}>
          <LandingCell col={[1, 9]}>
            <h1
              className={landingTitleClass({
                wide: 'display-m',
                medium: 'display-m',
                compact: 'display-s',
              })}
            >
              {title}
            </h1>
          </LandingCell>
        </LandingGrid>
        <LandingGrid className={styles.intro}>
          <LandingCell className={styles.metaCell} col={[1, 5]}>
            <p className={styles.effective}>Effective {effectiveDate}</p>
          </LandingCell>
          <LandingCell className={styles.bodyCell} col={[5, 13]}>
            <p className={`${landingTextClass('text-l')} ${styles.lead}`}>
              {intro}
            </p>
          </LandingCell>
        </LandingGrid>
        {sections.map((section) => (
          <section className={styles.section} key={section.heading}>
            <LandingGrid>
              <LandingCell className={styles.metaCell} col={[1, 5]}>
                <h2 className={styles.heading}>{section.heading}</h2>
              </LandingCell>
              <LandingCell className={styles.bodyCell} col={[5, 13]}>
                <div className={styles.body}>
                  {section.paragraphs.map((paragraph, index) => (
                    <p key={index}>{paragraph}</p>
                  ))}
                  {section.after}
                </div>
              </LandingCell>
            </LandingGrid>
          </section>
        ))}
      </article>
    </LandingPage>
  );
}
