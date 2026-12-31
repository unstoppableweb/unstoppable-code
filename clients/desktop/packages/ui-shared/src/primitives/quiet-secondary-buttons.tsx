'use client';

import { createContext, useContext, type JSX } from 'react';
import { renderActionButton, type ButtonActionProps } from './Button';

const QuietSecondaryButtonContext = createContext(false);

export const QuietSecondaryButtons = QuietSecondaryButtonContext.Provider;

export function QuietAwareActionButton(props: ButtonActionProps): JSX.Element {
  return renderActionButton(props, useContext(QuietSecondaryButtonContext));
}
