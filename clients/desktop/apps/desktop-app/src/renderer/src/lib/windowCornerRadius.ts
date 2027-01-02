const WINDOW_CORNER_RADIUS_PROPERTY = '--window-corner-radius';

export interface PlatformVersionInfo {
  readonly platform: string;
  readonly platformVersion: string;
}

export function windowCornerRadiusPoints({
  platform,
  platformVersion,
}: PlatformVersionInfo): number | null {
  const major = Number.parseInt(platformVersion.split('.')[0] ?? '', 10);
  if (!Number.isFinite(major)) return null;
  if (platform === 'macOS') {
    if (major >= 26) return 16;
    if (major >= 11) return 10;
    return null;
  }
  if (platform === 'Windows') {
    return major >= 13 ? 8 : 0;
  }
  return null;
}

interface HighEntropyUserAgentData {
  getHighEntropyValues(
    hints: readonly string[],
  ): Promise<{ platform?: string; platformVersion?: string }>;
}

function readUserAgentData(): HighEntropyUserAgentData | null {
  if (typeof navigator === 'undefined') return null;
  const data: unknown = Reflect.get(navigator, 'userAgentData');
  if (typeof data !== 'object' || data === null) return null;
  const getHighEntropyValues: unknown = Reflect.get(
    data,
    'getHighEntropyValues',
  );
  if (typeof getHighEntropyValues !== 'function') return null;
  return {
    getHighEntropyValues: async (
      hints,
    ): Promise<{ platform?: string; platformVersion?: string }> => {
      const result: unknown = await Reflect.apply(getHighEntropyValues, data, [
        hints,
      ]);
      if (typeof result !== 'object' || result === null) return {};
      const platform: unknown = Reflect.get(result, 'platform');
      const platformVersion: unknown = Reflect.get(result, 'platformVersion');
      return {
        ...(typeof platform === 'string' ? { platform } : {}),
        ...(typeof platformVersion === 'string' ? { platformVersion } : {}),
      };
    },
  };
}

export async function installWindowCornerRadius(): Promise<void> {
  const userAgentData = readUserAgentData();
  if (!userAgentData || typeof document === 'undefined') return;
  try {
    const { platform, platformVersion } =
      await userAgentData.getHighEntropyValues(['platformVersion']);
    const radius = windowCornerRadiusPoints({
      platform: platform ?? '',
      platformVersion: platformVersion ?? '',
    });
    if (radius === null) return;
    document.documentElement.style.setProperty(
      WINDOW_CORNER_RADIUS_PROPERTY,
      `${radius}px`,
    );
  } catch {}
}
