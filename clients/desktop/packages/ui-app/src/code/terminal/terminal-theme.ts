import type { ITheme } from '@xterm/xterm';

export const TERMINAL_BG_COLOR = '#0b0c10';

export const TERMINAL_THEME: ITheme = {
  background: TERMINAL_BG_COLOR,
  foreground: '#e6e6e6',
  cursor: '#e6e6e6',
  selectionBackground: 'rgba(255, 255, 255, 0.105)',
  selectionInactiveBackground: 'rgba(255, 255, 255, 0.105)',
};
