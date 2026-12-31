import type { JSX } from 'react';
import {
  WELCOME_APP_WINDOW_DARK_DATA_URI,
  WELCOME_APP_WINDOW_LIGHT_DATA_URI,
} from '../../assets/welcome-app-window';

export const WELCOME_APP_WINDOW_PICTURES: readonly string[] = [
  WELCOME_APP_WINDOW_DARK_DATA_URI,
  WELCOME_APP_WINDOW_LIGHT_DATA_URI,
];

export default function OnboardingWelcomeAppWindow(): JSX.Element {
  const frame =
    'absolute left-8 top-12 w-172 max-w-none rounded-md shadow-xl ring-[length:var(--border-hairline)] ring-line-secondary';
  return (
    <>
      <img
        alt=""
        draggable={false}
        src={WELCOME_APP_WINDOW_LIGHT_DATA_URI}
        className={`${frame} [.dark_&]:hidden`}
      />
      <img
        alt=""
        draggable={false}
        src={WELCOME_APP_WINDOW_DARK_DATA_URI}
        className={`${frame} hidden [.dark_&]:block`}
      />
    </>
  );
}
