/**
 * How this browser introduces itself to the relay and to a computer it pairs
 * with (CAN-5985): a display name such as "Chrome on macOS" and one of the
 * relay's platforms. The relay only knows `darwin`, `win32` and `linux`, so
 * Apple systems map to `darwin`, Windows to `win32`, and everything else
 * (Linux, ChromeOS, Android, unknown) to `linux`. Display only: the host never
 * derives authority from either value; the relay-authenticated kind is
 * `browser`.
 */
import type { DevicePlatform } from '@canopy/protocol/device-relay';

export interface BrowserDevice {
  name: string;
  platform: DevicePlatform;
}

interface NavigatorFacts {
  userAgent: string;
  platform: string;
  uaPlatform: string;
  brands: string[];
}

function readNavigator(navigator: object | undefined): NavigatorFacts {
  const text = (value: unknown): string =>
    typeof value === 'string' ? value : '';
  if (!navigator)
    return { userAgent: '', platform: '', uaPlatform: '', brands: [] };
  const uaData: unknown = Reflect.get(navigator, 'userAgentData');
  const brands: string[] = [];
  let uaPlatform = '';
  if (typeof uaData === 'object' && uaData !== null) {
    uaPlatform = text(Reflect.get(uaData, 'platform'));
    const list: unknown = Reflect.get(uaData, 'brands');
    if (Array.isArray(list))
      for (const entry of list) {
        if (typeof entry !== 'object' || entry === null) continue;
        const brand = text(Reflect.get(entry, 'brand'));
        if (brand) brands.push(brand);
      }
  }
  return {
    userAgent: text(Reflect.get(navigator, 'userAgent')),
    platform: text(Reflect.get(navigator, 'platform')),
    uaPlatform,
    brands,
  };
}

function operatingSystem(facts: NavigatorFacts): {
  label: string;
  platform: DevicePlatform;
} {
  const hint = `${facts.uaPlatform} ${facts.platform}`.toLowerCase();
  const agent = facts.userAgent;
  if (/iphone|ipad|ipod|ios/.test(hint) || /iPhone|iPad|iPod/.test(agent))
    return { label: 'iOS', platform: 'darwin' };
  if (/mac/.test(hint) || /Macintosh|Mac OS X/.test(agent))
    return { label: 'macOS', platform: 'darwin' };
  if (/win/.test(hint) || /Windows/.test(agent))
    return { label: 'Windows', platform: 'win32' };
  if (/android/.test(hint) || /Android/.test(agent))
    return { label: 'Android', platform: 'linux' };
  if (/chrome ?os|cros/.test(hint) || /CrOS/.test(agent))
    return { label: 'ChromeOS', platform: 'linux' };
  if (/linux/.test(hint) || /Linux/.test(agent))
    return { label: 'Linux', platform: 'linux' };
  return { label: 'Unknown OS', platform: 'linux' };
}

const BRAND_NAMES: ReadonlyArray<[RegExp, string]> = [
  [/edge/i, 'Edge'],
  [/opera/i, 'Opera'],
  [/brave/i, 'Brave'],
  [/vivaldi/i, 'Vivaldi'],
  [/google chrome/i, 'Chrome'],
];

const AGENT_NAMES: ReadonlyArray<[RegExp, string]> = [
  [/Edg(A|iOS)?\//, 'Edge'],
  [/OPR\//, 'Opera'],
  [/(Firefox|FxiOS)\//, 'Firefox'],
  [/(Chrome|CriOS)\//, 'Chrome'],
  [/Safari\//, 'Safari'],
];

function browserName(facts: NavigatorFacts): string {
  for (const [pattern, name] of BRAND_NAMES)
    if (facts.brands.some((brand) => pattern.test(brand))) return name;
  for (const [pattern, name] of AGENT_NAMES)
    if (pattern.test(facts.userAgent)) return name;
  if (facts.brands.some((brand) => /chromium/i.test(brand))) return 'Chromium';
  return 'Browser';
}

/** Describes the browser this code runs in (page or worker). */
export function describeBrowserDevice(
  navigator: object | undefined = globalThis.navigator,
): BrowserDevice {
  const facts = readNavigator(navigator);
  const system = operatingSystem(facts);
  return {
    name: `${browserName(facts)} on ${system.label}`,
    platform: system.platform,
  };
}
