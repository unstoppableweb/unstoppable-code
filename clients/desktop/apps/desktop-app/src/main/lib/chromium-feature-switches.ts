export function mergeEnabledFeatures(
  existing: string,
  feature: string,
): string {
  const features = existing
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  if (!features.includes(feature)) features.push(feature);
  return features.join(',');
}

export interface EnableFeaturesCommandLine {
  getSwitchValue(name: string): string;
  appendSwitch(name: string, value?: string): void;
}

export function pinIsolateSandboxedIframes(
  commandLine: EnableFeaturesCommandLine,
): void {
  commandLine.appendSwitch(
    'enable-features',
    mergeEnabledFeatures(
      commandLine.getSwitchValue('enable-features'),
      'IsolateSandboxedIframes',
    ),
  );
}
