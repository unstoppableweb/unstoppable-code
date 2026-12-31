import localFont from 'next/font/local';

export const geistMono = localFont({
  src: '../../../../../packages/ui-shared/src/assets/fonts/geist-mono/GeistMono-Latin.woff2',
  weight: '400 600',
  style: 'normal',
  display: 'swap',
  variable: '--font-geist-mono',
  fallback: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
});
