import type { JSX } from 'react';
import {
  PlusMediumIcon,
  MapIcon,
  MicIcon,
  ClaudeIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import styles from './unstoppable-home-app-window.module.css';
interface GlyphProps {
  size: number;
}
const TOOLBAR_ICON_SIZES = {
  default: { icon: 13, plus: 13 },
  large: { icon: 16, plus: 19 },
} as const;

export function ComposerToolbar({
  send,
  scale = 'default',
  spinner = true,
  voice = true,
}: {
  send: JSX.Element;
  scale?: keyof typeof TOOLBAR_ICON_SIZES;
  spinner?: boolean;
  voice?: boolean;
}): JSX.Element {
  const { icon, plus } = TOOLBAR_ICON_SIZES[scale];
  return (
    <div className={styles.toolbar}>
      <span className={`${styles.roundButton} ${styles.roundButtonRaised}`}>
        <PlusMediumIcon size={plus} />
      </span>
      <div className={styles.toolbarMiddle}>
        <span className={styles.roundButton}>
          <SkillsGlyph size={icon} />
        </span>
        <span className={styles.roundButton}>
          <MapIcon size={icon} />
        </span>
        {spinner && (
          <span className={styles.spinner}>
            <SpinnerGlyph size={20} />
          </span>
        )}
      </div>
      <div className={styles.toolbarRight}>
        <div className={styles.modelChip}>
          <span className={styles.tabIcon}>
            <ClaudeIcon size={icon} />
          </span>
          <span>Opus 5.5</span>
        </div>
        {voice && (
          <span className={styles.roundButton}>
            <MicIcon size={icon} />
          </span>
        )}
        {send}
      </div>
    </div>
  );
}

export function SkillsGlyph({ size }: GlyphProps): JSX.Element {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 13 13"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        d="M6.5 2.16667V3.66024C6.5 4.09121 6.67122 4.50454 6.97596 4.80928L7.44792 5.28125M6.5 10.8333V9.33974C6.5 8.90879 6.32878 8.49545 6.02404 8.1907L5.55208 7.71875M3.13493 2.38534L4.1357 1.75986C4.54672 1.50297 5.05098 1.44297 5.51081 1.59625L5.98612 1.75469C6.31968 1.86588 6.68032 1.86588 7.01388 1.75469L7.48919 1.59625C7.94901 1.44297 8.45325 1.50297 8.86432 1.75986L9.86505 2.38534C10.2615 2.63311 10.5023 3.06762 10.5023 3.5351C10.5023 3.96186 10.7032 4.36372 11.0446 4.61977L11.0741 4.64184C11.434 4.91179 11.6458 5.33544 11.6458 5.78538V6.643C11.6458 7.09291 11.434 7.51655 11.0741 7.78651C10.7142 8.05648 10.5023 8.48012 10.5023 8.93003V9.31585C10.5023 9.8761 10.2137 10.3969 9.73857 10.6939L8.86432 11.2402C8.45325 11.4971 7.94901 11.5572 7.48919 11.4039L7.01388 11.2454C6.68032 11.1342 6.31968 11.1342 5.98612 11.2454L5.51081 11.4039C5.05098 11.5572 4.54672 11.4971 4.1357 11.2402L3.26143 10.6939C2.78632 10.3969 2.49768 9.8761 2.49768 9.31585V8.93003C2.49768 8.48012 2.28586 8.05648 1.92593 7.78651C1.566 7.51655 1.35417 7.09291 1.35417 6.643V5.78538C1.35417 5.33544 1.566 4.91179 1.92593 4.64184L1.95535 4.61977C2.29676 4.36372 2.49768 3.96186 2.49768 3.5351C2.49768 3.06762 2.73851 2.63311 3.13493 2.38534ZM5.6875 7.04167C5.6875 7.4904 5.32373 7.85417 4.875 7.85417C4.42627 7.85417 4.0625 7.4904 4.0625 7.04167C4.0625 6.59293 4.42627 6.22917 4.875 6.22917C5.32373 6.22917 5.6875 6.59293 5.6875 7.04167ZM8.9375 5.95833C8.9375 6.40706 8.57373 6.77083 8.125 6.77083C7.67627 6.77083 7.3125 6.40706 7.3125 5.95833C7.3125 5.5096 7.67627 5.14583 8.125 5.14583C8.57373 5.14583 8.9375 5.5096 8.9375 5.95833Z"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function SpinnerGlyph({ size }: GlyphProps): JSX.Element {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <circle
        cx="12"
        cy="12"
        r="5"
        stroke="currentColor"
        strokeOpacity="0.24"
        strokeWidth="1.5"
      />
      <path
        d="M12 7C12.6566 7 13.3068 7.12933 13.9134 7.3806C14.52 7.63188 15.0712 8.00017 15.5355 8.46447C15.9998 8.92876 16.3681 9.47996 16.6194 10.0866C16.8707 10.6932 17 11.3434 17 12"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

/**
 * Three-dot "more" glyph drawn on a 15px grid, lighter than the Central
 * dot-grid icon so it sits at the same weight as the neighbouring glyphs.
 */
export function DotsGlyph({ size }: { size: number }): JSX.Element {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 15 15"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        d="M2.1875 6.375C2.80881 6.375 3.3125 6.87866 3.3125 7.5C3.3125 8.12134 2.80881 8.625 2.1875 8.625C1.56619 8.625 1.0625 8.12134 1.0625 7.5C1.0625 6.87866 1.56619 6.375 2.1875 6.375ZM7.5 6.375C8.12133 6.375 8.625 6.87867 8.625 7.5C8.625 8.12133 8.12133 8.625 7.5 8.625C6.87867 8.625 6.375 8.12133 6.375 7.5C6.375 6.87867 6.87867 6.375 7.5 6.375ZM12.8125 6.375C13.4338 6.375 13.9375 6.87867 13.9375 7.5C13.9375 8.12133 13.4338 8.625 12.8125 8.625C12.1912 8.625 11.6875 8.12133 11.6875 7.5C11.6875 6.87867 12.1912 6.375 12.8125 6.375Z"
        fill="currentColor"
      />
    </svg>
  );
}
