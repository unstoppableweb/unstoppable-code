const STARTUP_NAMES: readonly string[] = [
  'GCONV_PATH',
  'GLIBC_TUNABLES',
  'BASH_ENV',
  'ENV',
  'SHELLOPTS',
  'BASHOPTS',
  'PS4',
];

function isMalformedEnvironmentName(name: string): boolean {
  return name === '' || name.includes('=') || name.includes('\0');
}

export function isStepStartupInjectionName(name: string): boolean {
  if (isMalformedEnvironmentName(name)) return true;
  const upper = name.toUpperCase();
  return (
    upper.startsWith('LD_') ||
    upper.startsWith('DYLD_') ||
    upper.startsWith('BASH_FUNC_') ||
    STARTUP_NAMES.includes(upper)
  );
}

export function stepEnvironmentNameLabel(name: string): string {
  if (!isMalformedEnvironmentName(name)) return name.toUpperCase();
  const read = name.split(/[=\0]/, 1)[0] ?? '';
  return read ? `${read.toUpperCase()}=…` : '(empty name)';
}

export function stepStartupInjectionNames(
  environment: Readonly<Record<string, string>> | undefined,
): string[] {
  return Array.from(
    new Set(
      Object.keys(environment ?? {})
        .filter(isStepStartupInjectionName)
        .map(stepEnvironmentNameLabel),
    ),
  ).sort();
}

export function withoutStepStartupInjection(
  environment: Readonly<Record<string, string>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).filter(
      ([name]) => !isStepStartupInjectionName(name),
    ),
  );
}
