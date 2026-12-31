export type PacmanChannel = 'stable' | 'rc' | 'internal';

const isDigit = (c: string | undefined): boolean =>
  c !== undefined && c >= '0' && c <= '9';
const isAlpha = (c: string | undefined): boolean =>
  c !== undefined && ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'));
const isAlnum = (c: string | undefined): boolean => isDigit(c) || isAlpha(c);

// Port of scripts/release/arch/vercmp.mjs (libalpm's segment ordering).
function rpmvercmp(a: string, b: string): number {
  if (a === b) return 0;
  let one = 0;
  let two = 0;
  let ptr1 = 0;
  let ptr2 = 0;
  while (one < a.length && two < b.length) {
    while (one < a.length && !isAlnum(a[one])) one++;
    while (two < b.length && !isAlnum(b[two])) two++;
    if (one >= a.length || two >= b.length) break;
    if (one - ptr1 !== two - ptr2) return one - ptr1 < two - ptr2 ? -1 : 1;
    ptr1 = one;
    ptr2 = two;
    const numeric = isDigit(a[ptr1]);
    const same = numeric ? isDigit : isAlpha;
    while (ptr1 < a.length && same(a[ptr1])) ptr1++;
    while (ptr2 < b.length && same(b[ptr2])) ptr2++;
    if (ptr2 === two) return numeric ? 1 : -1;
    let left = a.slice(one, ptr1);
    let right = b.slice(two, ptr2);
    if (numeric) {
      left = left.replace(/^0+/, '');
      right = right.replace(/^0+/, '');
      if (left.length !== right.length)
        return left.length > right.length ? 1 : -1;
    }
    if (left !== right) return left < right ? -1 : 1;
    one = ptr1;
    two = ptr2;
  }
  if (one >= a.length && two >= b.length) return 0;
  return (one >= a.length && !isAlpha(b[two])) || isAlpha(a[one]) ? -1 : 1;
}

function parseEvr(evr: string): {
  epoch: string;
  version: string;
  release: string | null;
} {
  let s = 0;
  while (s < evr.length && isDigit(evr[s])) s++;
  let epoch = '0';
  let rest = evr;
  if (evr[s] === ':') {
    epoch = evr.slice(0, s) || '0';
    rest = evr.slice(s + 1);
  }
  const dash = rest.lastIndexOf('-');
  return dash === -1
    ? { epoch, version: rest, release: null }
    : { epoch, version: rest.slice(0, dash), release: rest.slice(dash + 1) };
}

/** Return -1, 0 or 1, including epoch and pkgrel when present. */
export function pacmanVercmp(a: string, b: string): number {
  if (a === b) return 0;
  const left = parseEvr(a);
  const right = parseEvr(b);
  let result = rpmvercmp(left.epoch, right.epoch);
  if (result === 0) {
    result = rpmvercmp(left.version, right.version);
    if (result === 0 && left.release !== null && right.release !== null)
      result = rpmvercmp(left.release, right.release);
  }
  return result;
}

const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const rc = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)rc([1-9]\d*)$/;
const internal = /^9999\.0\.0internal([1-9]\d*)$/;
const verify = /^0\.0\.0verify([1-9]\d*)$/;

export function channelOfPkgver(pkgver: string): PacmanChannel | null {
  if (stable.test(pkgver)) return 'stable';
  if (rc.test(pkgver)) return 'rc';
  if (internal.test(pkgver) || verify.test(pkgver)) return 'internal';
  return null;
}

/** Map a running app version to the package's pkgver, not its pkgrel. */
export function pkgverFromAppVersion(
  appVersion: string,
  flavor: PacmanChannel,
): string | null {
  const match =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(internal|rc|verify)\.(0|[1-9]\d*))?$/.exec(
      appVersion,
    );
  if (!match) return null;
  const [, major, minor, patch, tag, counter] = match;
  if (flavor === 'stable' && tag !== undefined) return null;
  if (flavor === 'rc' && tag !== 'rc') return null;
  if (flavor === 'internal' && tag !== 'internal' && tag !== 'verify')
    return null;
  return `${major}.${minor}.${patch}${tag === undefined ? '' : `${tag}${counter}`}`;
}
