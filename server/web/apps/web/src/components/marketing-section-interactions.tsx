'use client';

import { useState, type JSX, type ReactNode } from 'react';
import styles from './unstoppable-home-sections.module.css';

export function FaqItem({
  question,
  answer,
}: {
  question: string;
  answer: string;
}): JSX.Element {
  const [armed, setArmed] = useState(false);
  return (
    <details
      className={styles.faqItem}
      data-armed={armed ? 'true' : undefined}
      onToggle={() => setArmed(true)}
    >
      <summary className={styles.faqQuestion}>
        <span>{question}</span>
        {/* Two bars: the plus twists to 45° while the upright bar folds onto
            the flat one, then the merged line settles back to a minus. */}
        <span aria-hidden="true" className={styles.faqIcon}>
          <span className={styles.faqBar} />
          <span className={`${styles.faqBar} ${styles.faqBarUpright}`} />
        </span>
      </summary>
      <p className={styles.faqAnswer}>{answer}</p>
    </details>
  );
}

export function ComparisonScroller({
  children,
  className,
}: {
  children: ReactNode;
  className: string;
}): JSX.Element {
  return (
    <div
      className={className}
      data-testid="home-compare-scroll"
      role="region"
      aria-labelledby="home-compare-heading"
      tabIndex={0}
      onKeyDown={(event) => {
        if (
          event.target !== event.currentTarget ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey ||
          (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') ||
          event.currentTarget.scrollWidth <= event.currentTarget.clientWidth
        )
          return;
        event.preventDefault();
        event.currentTarget.scrollBy({
          left: event.key === 'ArrowLeft' ? -80 : 80,
        });
      }}
    >
      {children}
    </div>
  );
}
