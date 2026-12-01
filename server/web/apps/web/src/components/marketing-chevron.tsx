import type { JSX } from 'react';
import styles from './marketing-chevron.module.css';

interface MarketingChevronProps {
  size: number;
  expanded?: boolean;
  className?: string;
}

/**
 * The marketing navbar's disclosure glyph, shared with download menus. Its
 * existing two legs pivot about their own midpoints so the V becomes a caret
 * without spinning or flattening the whole icon.
 */
export function MarketingChevron({
  size,
  expanded,
  className,
}: MarketingChevronProps): JSX.Element {
  return (
    <svg
      aria-hidden="true"
      className={[styles.chevron, className].filter(Boolean).join(' ')}
      data-marketing-chevron="true"
      data-expanded={expanded}
      fill="none"
      height={size}
      stroke="currentColor"
      strokeLinecap="round"
      strokeWidth={2}
      viewBox="0 0 24 24"
      width={size}
    >
      <line
        className={styles.left}
        data-marketing-chevron-leg="left"
        x1={6}
        x2={12}
        y1={9}
        y2={15}
      />
      <line
        className={styles.right}
        data-marketing-chevron-leg="right"
        x1={12}
        x2={18}
        y1={15}
        y2={9}
      />
    </svg>
  );
}
