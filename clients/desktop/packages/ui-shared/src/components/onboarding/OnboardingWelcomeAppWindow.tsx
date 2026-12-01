import type { JSX } from 'react';
import {
  WELCOME_APP_WINDOW_DARK_DATA_URI,
  WELCOME_APP_WINDOW_LIGHT_DATA_URI,
} from '../../assets/welcome-app-window';

/** Both pictures, so they can be decoded ahead (`OnboardingWelcomeScene`). */
export const WELCOME_APP_WINDOW_PICTURES: readonly string[] = [
  WELCOME_APP_WINDOW_DARK_DATA_URI,
  WELCOME_APP_WINDOW_LIGHT_DATA_URI,
];

/**
 * The app window in the welcome step's picture, in the other color mode from
 * the dialog's: the dark app on a light dialog, the light app on a dark one,
 * so the window stands apart from the section it sits on. Loaded on its own
 * (`OnboardingWelcomeScene`), since the pictures are large.
 */
export default function OnboardingWelcomeAppWindow(): JSX.Element {
  // Flat, lower right: 32px in from the section's left and 48px down, at
  // 48% of the app's 1440px width, running off the section's right edge.
  const frame = 'absolute left-8 top-12 w-172 max-w-none rounded-md shadow-xl';
  return (
    <>
      <img
        alt=""
        draggable={false}
        src={WELCOME_APP_WINDOW_DARK_DATA_URI}
        className={`${frame} [.dark_&]:hidden`}
      />
      <img
        alt=""
        draggable={false}
        src={WELCOME_APP_WINDOW_LIGHT_DATA_URI}
        className={`${frame} hidden [.dark_&]:block`}
      />
    </>
  );
}
