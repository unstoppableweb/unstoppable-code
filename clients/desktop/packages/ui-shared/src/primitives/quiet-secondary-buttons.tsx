'use client';

import { createContext, useContext, type JSX } from 'react';
import { renderActionButton, type ButtonActionProps } from './Button';

/**
 * True inside a Settings row's control (`SettingsRowsRow`): a `secondary`
 * button there draws as `ghost`, so a page of rows is not a column of filled
 * capsules (design decision, 2026-11-25). Only the look changes: the button
 * keeps its own size, so a `compact` one keeps the 13px/18px label every
 * Settings button and dropdown has (`text-xs`), filled or quiet (Daniil,
 * 2026-11-26). `primary`, `destructive` and the other looks are unchanged,
 * and so are dropdowns (`size="field"`) and buttons under a row, in its
 * forms.
 */
const QuietSecondaryButtonContext = createContext(false);

/** Wraps a Settings row's control; see {@link QuietSecondaryButtonContext}. */
export const QuietSecondaryButtons = QuietSecondaryButtonContext.Provider;

/**
 * The action `Button`, drawn for where it stands. It lives here, apart from
 * `Button`, because reading a context needs a client module, and `Button.tsx`
 * is also imported by server-rendered pages for its link form and its class
 * helpers.
 */
export function QuietAwareActionButton(props: ButtonActionProps): JSX.Element {
  return renderActionButton(props, useContext(QuietSecondaryButtonContext));
}
