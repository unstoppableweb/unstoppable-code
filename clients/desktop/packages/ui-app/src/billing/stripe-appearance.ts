import type { Appearance } from '@stripe/stripe-js';

function readThemeToken(styles: CSSStyleDeclaration, name: string): string {
  return styles.getPropertyValue(name).trim();
}

export function buildStripeAppearance(): Appearance {
  if (typeof window === 'undefined') {
    return { theme: 'night' };
  }
  const styles = getComputedStyle(document.documentElement);
  const isDark = document.documentElement.classList.contains('dark');
  const border = readThemeToken(styles, '--line-base');
  const ring = readThemeToken(styles, '--line-focus');
  return {
    theme: isDark ? 'night' : 'stripe',
    variables: {
      colorPrimary: readThemeToken(styles, '--fg-accent'),
      colorBackground: readThemeToken(styles, '--bg-base'),
      colorText: readThemeToken(styles, '--fg-primary'),
      colorTextSecondary: readThemeToken(styles, '--fg-secondary'),
      colorDanger: readThemeToken(styles, '--fg-destructive'),
      borderRadius: '8px',
      fontSizeBase: '14px',
      spacingUnit: '4px',
    },
    rules: {
      '.Tab, .Input, .Block, .PickerItem': {
        border: `0.5px solid ${border}`,
        boxShadow: 'none',
      },
      '.Tab:hover': {
        border: `0.5px solid ${ring}`,
      },
      '.Tab--selected, .Tab--selected:focus, .Input:focus': {
        border: `0.5px solid ${ring}`,
      },
    },
  };
}
