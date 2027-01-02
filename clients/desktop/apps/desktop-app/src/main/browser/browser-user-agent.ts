import { app, session, type Session } from 'electron';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';

export function withoutElectronUserAgentToken(userAgent: string): string {
  return userAgent
    .split(/\s+/)
    .filter((product) => !/^Electron\/[^\s]+$/.test(product))
    .join(' ');
}

let fallbackStripped = false;

function stripUserAgentFallback(): void {
  if (fallbackStripped) return;
  fallbackStripped = true;
  const appSession = session.defaultSession;
  appSession.setUserAgent(appSession.getUserAgent());
  app.userAgentFallback = withoutElectronUserAgentToken(app.userAgentFallback);
}

const GREASE_CHARACTERS = [
  ' ',
  '(',
  ':',
  '-',
  '.',
  '/',
  ')',
  ';',
  '=',
  '?',
  '_',
];
const GREASE_VERSIONS = ['8', '99', '24'];

export function chromiumBrandList(major: number): string {
  const n = GREASE_CHARACTERS.length;
  const grease = `Not${GREASE_CHARACTERS[major % n]}A${GREASE_CHARACTERS[(major + 1) % n]}Brand`;
  const brands = [
    `"${grease}";v="${GREASE_VERSIONS[major % GREASE_VERSIONS.length]}"`,
    `"Chromium";v="${major}"`,
  ];
  return major % 2 === 0
    ? brands.join(', ')
    : [brands[1], brands[0]].join(', ');
}

export function clientHintPlatform(platform: PlatformOperatingSystem): string {
  if (platform === 'darwin') return '"macOS"';
  if (platform === 'win32') return '"Windows"';
  return '"Linux"';
}

function useBrowserClientHints(tabSession: Session): void {
  const brands = chromiumBrandList(
    Number.parseInt(process.versions.chrome, 10),
  );
  const platform = clientHintPlatform(hostPlatformOperatingSystem());
  tabSession.webRequest.onBeforeSendHeaders(
    { urls: ['https://*/*'], types: ['mainFrame'] },
    (details, callback) => {
      const headers = details.requestHeaders;
      const present = Object.keys(headers).some(
        (name) => name.toLowerCase() === 'sec-ch-ua',
      );
      if (present) {
        callback({});
        return;
      }
      callback({
        requestHeaders: {
          ...headers,
          'Sec-CH-UA': brands,
          'Sec-CH-UA-Mobile': '?0',
          'Sec-CH-UA-Platform': platform,
        },
      });
    },
  );
}

export function useBrowserUserAgent(tabSession: Session): void {
  stripUserAgentFallback();
  tabSession.setUserAgent(
    withoutElectronUserAgentToken(tabSession.getUserAgent()),
  );
  useBrowserClientHints(tabSession);
}
