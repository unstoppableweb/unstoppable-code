interface ParsedBuild {
  readonly core: readonly [bigint, bigint, bigint];
  readonly prerelease: readonly string[];
}

const BUILD_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const NUMERIC = /^\d+$/;

function parseBuild(version: string): ParsedBuild | undefined {
  const match = BUILD_PATTERN.exec(version);
  if (!match) return undefined;
  const [, major = '', minor = '', patch = '', prerelease] = match;
  const core: ParsedBuild['core'] = [
    BigInt(major),
    BigInt(minor),
    BigInt(patch),
  ];
  if (core.every((part) => part === 0n)) return undefined;
  return {
    core,
    prerelease: prerelease === undefined ? [] : prerelease.split('.'),
  };
}

const order = <T extends bigint | number | string>(a: T, b: T): number =>
  a < b ? -1 : a > b ? 1 : 0;

function compareIdentifier(a: string, b: string): number {
  const aNumeric = NUMERIC.test(a);
  const bNumeric = NUMERIC.test(b);
  if (aNumeric && bNumeric) return order(BigInt(a), BigInt(b));
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
  return order(a, b);
}

function compareBuilds(a: ParsedBuild, b: ParsedBuild): number {
  for (let i = 0; i < 3; i += 1) {
    const byCore = order(a.core[i] ?? 0n, b.core[i] ?? 0n);
    if (byCore !== 0) return byCore;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0)
    return order(b.prerelease.length, a.prerelease.length);
  const shared = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < shared; i += 1) {
    const byIdentifier = compareIdentifier(
      a.prerelease[i] ?? '',
      b.prerelease[i] ?? '',
    );
    if (byIdentifier !== 0) return byIdentifier;
  }
  return order(a.prerelease.length, b.prerelease.length);
}

export function isOlderCanopyBuild(
  daemonBuildVersion: string,
  appBuildVersion: string | undefined,
): boolean {
  if (appBuildVersion === undefined) return false;
  const daemon = parseBuild(daemonBuildVersion);
  const host = parseBuild(appBuildVersion);
  return (
    daemon !== undefined &&
    host !== undefined &&
    compareBuilds(daemon, host) < 0
  );
}
