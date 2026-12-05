import localFont from 'next/font/local';

/**
 * Geist Mono, the redesigned pages' label face (Daniil, 2026-12-01 and
 * 2026-12-02): the download page's version badge and "Your device", and the
 * changelog's version numbers. Only pages that render it load it: put
 * `geistMono.variable` on the page wrapper and name the face as
 * `var(--font-geist-mono), var(--font-mono)`.
 *
 * Bundled, so no request leaves for Google Fonts: the Latin subset (weights
 * 400 to 600) that Next ships for its own dev overlay, vendored under
 * `packages/ui-shared/src/assets/fonts/geist-mono/` with its OFL license.
 * The labels are ASCII; anything outside Latin falls back to the product's
 * mono.
 */
export const geistMono = localFont({
  src: '../../../../../packages/ui-shared/src/assets/fonts/geist-mono/GeistMono-Latin.woff2',
  weight: '400 600',
  style: 'normal',
  display: 'swap',
  variable: '--font-geist-mono',
  fallback: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
});
