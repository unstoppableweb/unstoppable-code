const ZERO = BigInt(0);

/** Compares two Slack `ts` values numerically. */
export function compareSlackTs(a: string, b: string): number {
  const [aSec = '0', aFrac = ''] = a.split('.');
  const [bSec = '0', bFrac = ''] = b.split('.');
  const secDiff = BigInt(aSec) - BigInt(bSec);
  if (secDiff !== ZERO) return secDiff < ZERO ? -1 : 1;
  const width = Math.max(aFrac.length, bFrac.length);
  const fracDiff =
    BigInt(aFrac.padEnd(width, '0') || '0') -
    BigInt(bFrac.padEnd(width, '0') || '0');
  if (fracDiff === ZERO) return 0;
  return fracDiff < ZERO ? -1 : 1;
}
